// i18n-domain: server (the adapter's label and option descriptions are shown in the panel's provider settings)
// Claude through Claude Code on the logged-in Claude subscription, via the Agent SDK.
//
// No base URL and no API key: Claude Code uses the login of the user the brain runs as
// (`claude auth login`, or CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`). API-key variables
// are removed from the child's environment, and a session that still reports an API-key source is
// refused before it sends anything, so this adapter never bills an API key. For API keys use the
// anthropic-messages adapter.
//
// A Claude Code session lasts while the brain's conversation goes on from where the session is:
// - the brain's tools are served by an in-process MCP server, so the model calls them natively; the server never
//   runs them. When the model's message ends in tool calls, generate() hands them to the brain and the session
//   waits. The brain runs the tools and calls generate() again with their results; if that request is the same
//   conversation plus those results, they are given to the waiting session, which goes on from there with the
//   model's own thinking and Claude Code's own prompt caching.
// - when the model's message ends the turn and the request said its conversation lasts, the session rests. A
//   request that is the same conversation plus one new user message is given to it as its next message.
// - any other request starts a fresh session. Claude Code takes only user messages as input, so the conversation
//   so far is replayed as a transcript in one message: one content block for each finished turn and one for each
//   message of the turn under way, so the prompt cache matches the unchanged prefix from one session to the next.
// - thinking blocks cannot be handed back to Claude Code in a replay and are dropped there.
//
// Tools found by search. The request's tools are the brain's loaded tools with find_tools and use_tool
// (tools/roster.ts), and exactly those are served: a tool the model finds is run through use_tool, so the tool
// server's list, the session's key and the cached prefix never change, and no call names a tool the server does not
// have (which would cost the session). deferredTools are not used here. Claude Code has a tool search of its own
// for MCP tools, which does apply to an in-process server (code.claude.com/docs/en/agent-sdk/tool-search, read
// 2026-12-23): it would take ENABLE_TOOL_SEARCH=true, `tools: ['ToolSearch']` in place of `tools: []`, and
// `anthropic/alwaysLoad` on the loaded tools only. It is left off because none of what this adapter would then
// depend on can be tested against a fake: that Claude Code runs its ToolSearch calls itself inside the stream this
// adapter reads message by message, what it answers to a call of a tool it has not loaded yet (the brain would run
// the tool while the session went ahead without the result, and start over), and that a session replayed as a
// transcript has loaded nothing. With it off, every served tool is marked alwaysLoad.
//
// Options (ProviderConfig.options):
//   effort  'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' — how hard the model thinks.
// Unsupported and ignored: temperature, extraBody, extraHeaders (Claude Code makes the request).
// Environment: AIPLAYER_CLAUDE_CODE_PATH picks the Claude Code executable; by default the one bundled
// with the Agent SDK.

import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sdkQuery } from './agent-sdk.ts'
import type { EffortLevel, Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { CONTEXT_LENGTH_RE, LlmError } from './errors.ts'
import type { LlmErrorKind } from './errors.ts'
import { parseInputTransformations, requestTimeoutMs } from './http.ts'
import { normalizeMessages } from './messages.ts'
import type {
  Adapter,
  AdapterDeps,
  AssistantPart,
  GenerateRequest,
  GenerateResult,
  ImageAttachment,
  InputTransformation,
  LlmClient,
  Message,
  ProviderConfig,
  RemoteModel,
  StopReason,
  ToolCallPart,
  ToolSpec,
  Usage,
  UserMessage,
} from './types.ts'
import { errorText } from '../util.ts'
import { N_ } from '../i18n/index.ts'

export const CLAUDE_CODE_KIND = 'claude-code'
/** MCP server name; Claude Code shows the brain's tools to the model as mcp__brain__<name>. */
export const TOOL_SERVER = 'brain'
const TOOL_PREFIX = `mcp__${TOOL_SERVER}__`
/** Login sources that draw on the subscription. Anything else is an API key. */
const SUBSCRIPTION_SOURCES = new Set(['none', 'oauth'])
/** Variables that would make Claude Code bill an API key or a cloud account instead of the subscription. */
const BILLING_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_BASE_URL']
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const satisfies readonly EffortLevel[]
const LIST_MODELS_TIMEOUT_MS = 30_000
/** How long a session waits for the brain to bring its tools' results before it is given up. */
const WAITING_MS = 10 * 60_000
/** How long a session rests between turns before it is given up: a little less than the prompt cache keeps what it sent. */
const RESTING_MS = 55 * 60_000
/** Sessions that may wait or rest at once; the helpers share one client. */
const WAITING_MAX = 4
/** Claude Code names the model's tool call to the tool server here. */
const TOOL_USE_ID_META = 'claudecode/toolUseId'
/** The API looks this far back from a cache mark for something stored (20 blocks; some room is left). */
const CACHE_REACH_BLOCKS = 16
const USER_HEAD = '[user]'
const ASSISTANT_HEAD = '[assistant]'

/** Told to the model in the system prompt whenever it has tools. */
export const REPLAY_NOTE = [
  'How this conversation reaches you: once it has earlier turns, they arrive together in one message,',
  `each turn headed ${USER_HEAD} or ${ASSISTANT_HEAD}. Your own earlier tool calls appear there as <tool_call>`,
  'elements and their results as <tool_result> elements. Treat that exactly as the conversation so far:',
  'carry on from its end as the assistant, without remarking on its form. Act by calling your tools;',
  `tool calls written out as text do nothing. When a tool's result ends with a part headed ${USER_HEAD}, that part`,
  'is not from the tool: it is what reached you next in the conversation.',
].join(' ')

/** A line holding only the head of a user turn. */
const USER_TURN = /(?:^|\n)[ \t]*\[user\][ \t]*(?:\n|$)/

/**
 * The model's own words: its text up to a user turn it wrote itself. Earlier turns reach it as text under these heads,
 * and now and then it carries on in that form past its own turn, making up what reaches it next.
 */
export function ownWords(text: string): string {
  const made = USER_TURN.exec(text)
  return made ? text.slice(0, made.index).trimEnd() : text
}

export type QueryFn = (params: { prompt: string | AsyncIterable<SDKUserMessage>; options?: Options }) => Query

type Block = Record<string, unknown>

function effortOf(config: ProviderConfig): EffortLevel | undefined {
  const e = config.options?.effort
  return EFFORTS.find((x) => x === e)
}

function imageBlock(image: ImageAttachment): Block {
  return { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } }
}

function attr(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;')
}

function opensTurn(m: Message): m is UserMessage {
  return m.role === 'user' && m.content.every((p) => p.type !== 'tool_result')
}

/** One message as transcript text, and the pictures that belong to it. */
function transcript(m: Message, names: Map<string, string>): { text: string; images: ImageAttachment[] } {
  if (m.role === 'assistant') {
    const lines = [ASSISTANT_HEAD]
    for (const p of m.content) {
      if (p.type === 'text') lines.push(p.text)
      else if (p.type === 'tool_call') {
        names.set(p.id, p.name)
        const input = p.invalid ? p.invalid.raw : JSON.stringify(p.input ?? {})
        lines.push(`<tool_call tool="${attr(TOOL_PREFIX + p.name)}" id="${attr(p.id)}">${input}</tool_call>`)
      }
    }
    return { text: lines.join('\n'), images: [] }
  }
  const lines = [USER_HEAD]
  const images: ImageAttachment[] = []
  for (const p of m.content) {
    if (p.type === 'text') lines.push(p.text)
    else if (p.type === 'image') {
      lines.push(`(picture: ${p.image.label})`)
      images.push(p.image)
    } else {
      const name = names.get(p.toolCallId)
      const tool = name === undefined ? '' : ` tool="${attr(TOOL_PREFIX + name)}"`
      const error = p.isError ? ' error="true"' : ''
      const pictures = (p.images ?? []).map((img) => `(picture: ${img.label})`)
      lines.push(`<tool_result${tool} id="${attr(p.toolCallId)}"${error}>\n${[p.content, ...pictures].filter((t) => t.length > 0).join('\n')}\n</tool_result>`)
      images.push(...(p.images ?? []))
    }
  }
  return { text: lines.join('\n'), images }
}

/** A user message without tool results, as Claude Code takes it. */
function plainContent(m: UserMessage): Block[] {
  const content: Block[] = m.content.flatMap((p) => (p.type === 'text' ? [{ type: 'text', text: p.text }] : p.type === 'image' ? [imageBlock(p.image)] : []))
  return content.length > 0 ? content : [{ type: 'text', text: '(continue)' }]
}

/**
 * The content of the first user message a fresh session receives. A conversation that is a single user message goes
 * as it is; a longer one is replayed as a transcript (pictures follow the block they belong to).
 *
 * The blocks are cut where sessions end, so that what an earlier session was sent is a whole number of this one's
 * blocks: a session starts when a turn does, with the user message that opens it, so everything up to each such
 * message is one block. After the last of them (a session started in the middle of a turn) each message is a block.
 */
export function promptContent(messages: readonly Message[]): { content: Block[]; replayed: boolean } {
  const normalized = normalizeMessages(messages, { keepOpaque: () => false })
  if (normalized.length === 0) return { content: [{ type: 'text', text: '(continue)' }], replayed: false }
  const only = normalized[0]!
  if (normalized.length === 1 && opensTurn(only)) return { content: plainContent(only), replayed: false }

  const names = new Map<string, string>()
  const content: Block[] = []
  /** Where a session's prompt can have ended: the last block of each user message that ends a block. */
  const ends: number[] = []
  const lastOpening = normalized.findLastIndex(opensTurn)
  /** The last block of the message that opens the turn under way. */
  let openingEnd: number | undefined
  let texts: string[] = []
  let pictures: ImageAttachment[] = []
  normalized.forEach((m, index) => {
    const { text, images } = transcript(m, names)
    texts.push(text)
    pictures.push(...images)
    if (index < lastOpening && !opensTurn(m)) return
    content.push({ type: 'text', text: texts.join('\n\n') }, ...pictures.map(imageBlock))
    texts = []
    pictures = []
    if (m.role === 'user') ends.push(content.length - 1)
    if (index === lastOpening) openingEnd = content.length - 1
  })
  // Claude Code marks only the very end for the prompt cache, and that is past a block of its own which follows
  // ours, so what it stores there never matches a later, longer prompt. One mark of our own stores a prefix that does.
  // A session that starts with its turn marks its own end: the session before did the same one block earlier, so
  // this reads up to there and stores up to here. A session that starts in the middle of a turn marks where the call
  // before it ended while that is within the API's reach of the turn's opening, and else the opening itself.
  const previous = ends.at(-2)
  const midTurn = lastOpening < normalized.length - 1
  const mark = !midTurn ? openingEnd : previous !== undefined && (openingEnd === undefined || previous - openingEnd <= CACHE_REACH_BLOCKS) ? previous : openingEnd
  if (mark !== undefined) content[mark] = { ...content[mark], cache_control: { type: 'ephemeral', ttl: '1h' } }
  return { content, replayed: true }
}

const STOPPED: CallToolResult = { content: [{ type: 'text', text: 'stopped' }], isError: true }

/**
 * Where a waiting session's tool calls meet the results the brain brings for them. Claude Code asks for one result
 * at a time, by the id of the model's tool call; the brain brings all of a message's results together.
 */
export class ToolDesk {
  private brought = new Map<string, CallToolResult>()
  private asking = new Map<string, (result: CallToolResult) => void>()
  private closed = false
  /** Claude Code asked without saying for which call, so results cannot be matched to calls. */
  unmatched = false

  /** Claude Code asks for the result of one call and waits for it. */
  ask(id: string | undefined): Promise<CallToolResult> {
    if (id === undefined) this.unmatched = true
    if (this.closed || id === undefined) return Promise.resolve(STOPPED)
    const result = this.brought.get(id)
    if (result) {
      this.brought.delete(id)
      return Promise.resolve(result)
    }
    return new Promise((resolve) => this.asking.set(id, resolve))
  }

  /** The brain brings the result of one call. */
  bring(id: string, result: CallToolResult): void {
    const resolve = this.asking.get(id)
    if (resolve) {
      this.asking.delete(id)
      resolve(result)
    } else this.brought.set(id, result)
  }

  /** Results brought that Claude Code has not asked for. */
  get untaken(): number {
    return this.brought.size
  }

  close(): void {
    this.closed = true
    this.brought.clear()
    for (const resolve of this.asking.values()) resolve(STOPPED)
    this.asking.clear()
  }
}

/** An MCP server that lists the brain's tools with their own JSON Schemas and never runs them: it asks at the desk. */
export function toolServer(tools: readonly ToolSpec[], desk: ToolDesk): McpServer {
  const server = new McpServer({ name: TOOL_SERVER, version: '1.0.0' }, { capabilities: { tools: {} } })
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as { type: 'object' },
      // Every served tool is one the model must see: which tools are held back is the brain's roster, not Claude Code's
      // tool search (see the top of this file).
      _meta: { 'anthropic/alwaysLoad': true },
    })),
  }))
  server.server.setRequestHandler(CallToolRequestSchema, (request) => {
    const id = request.params._meta?.[TOOL_USE_ID_META]
    return desk.ask(typeof id === 'string' ? id : undefined)
  })
  return server
}

/**
 * The environment for Claude Code: ours, minus anything that would bill an API key. Its cache marks are held to one
 * hour because the one promptContent sets is, and the API refuses a longer mark after a shorter one; left to itself
 * Claude Code drops to five minutes once the subscription is past its usage limits.
 */
export function childEnv(extra: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  for (const name of BILLING_ENV) delete env[name]
  return {
    ...env,
    ENABLE_TOOL_SEARCH: 'false',
    ENABLE_PROMPT_CACHING_1H: '1',
    CLAUDE_CODE_PROMPT_CACHE_TTL: '1h',
    // Tool results are the brain's, already cut to its own limit; and a tool of the brain's may run for a long time.
    MAX_MCP_OUTPUT_TOKENS: '100000000',
    MCP_TOOL_TIMEOUT: String(24 * 3_600_000),
    // A reply that does not come as a stream never reaches the assembler, and a tool call in it would wait on the
    // tool server until the timeout. Let the stream's failure come back as an error the brain retries.
    CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: '1',
    // The brain compacts its own history; a prompt that is too long has to come back as that error.
    DISABLE_AUTO_COMPACT: '1',
    ...extra,
  }
}

/** An empty directory for the session, so no project instructions or memory from elsewhere load into it. */
function sessionDir(): string {
  const dir = path.join(tmpdir(), 'aiplayer-claude-code')
  mkdirSync(dir, { recursive: true })
  return dir
}

function baseOptions(config: ProviderConfig, abort: AbortController, extraEnv: Record<string, string>, stderr: string[]): Options {
  const options: Options = {
    model: config.model,
    cwd: sessionDir(),
    settingSources: [],
    strictMcpConfig: true,
    persistSession: false,
    // Without a title Claude Code sends the whole conversation to a second model, uncached, to name the session.
    title: 'aiplayer',
    // The prompt is game text. Without this Claude Code reads any file a player names as @/path into the model's
    // context, and takes a message that starts with / as one of its own commands.
    verbatimPrompts: true,
    permissionMode: 'dontAsk',
    tools: [],
    abortController: abort,
    env: childEnv(extraEnv),
    stderr: (line) => {
      stderr.push(line)
      if (stderr.length > 20) stderr.shift()
    },
  }
  const cli = process.env.AIPLAYER_CLAUDE_CODE_PATH
  if (cli) options.pathToClaudeCodeExecutable = cli
  return options
}

/** The subscription's usage window is used up, in the wordings Claude Code has for it. */
const USAGE_LIMIT_RE = /usage limit|hit your (?:\w+ ){0,3}limit|out of (?:extra )?usage|credit balance/i

/**
 * Sorts a failure Claude Code reported in words into the brain's error kinds. `detail` (its last stderr lines) is
 * shown with the error and takes no part in the sorting.
 */
export function classifyClaudeCodeError(message: string, detail = ''): LlmError {
  const text = message.trim() || 'Claude Code failed without saying why'
  const kind: LlmErrorKind = USAGE_LIMIT_RE.test(text) || /rate.?limit|\b429\b/i.test(text)
    ? 'rate_limit'
    : /overloaded|\b529\b/i.test(text)
      ? 'overloaded'
      : CONTEXT_LENGTH_RE.test(text)
        ? 'context_length'
        : /\/login|log ?in|not logged|oauth|authenticat|unauthori[sz]ed|invalid api key|\b401\b|\b403\b/i.test(text)
          ? 'auth'
          : /ENOENT|EACCES|executable/i.test(text)
            ? 'bad_request'
            : 'server'
  // The subscription's usage window: trying again within minutes does nothing.
  const retryable = USAGE_LIMIT_RE.test(text) ? false : undefined
  const shown = [text, detail.trim()].filter((t) => t.length > 0).join('\n')
  return new LlmError(kind, `Claude Code: ${shown}`, retryable === undefined ? {} : { retryable })
}

function mapStopReason(reason: unknown): StopReason {
  if (reason === 'end_turn' || reason === 'stop_sequence') return 'end'
  if (reason === 'tool_use') return 'tool_use'
  if (reason === 'max_tokens') return 'max_tokens'
  return 'other'
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

type Pending = { kind: 'text'; text: string } | { kind: 'tool'; id: string; name: string; json: string } | { kind: 'other' }

/** Builds one model message from Claude Code's stream events. */
export class MessageAssembler {
  private blocks: Pending[] = []
  private stopReason: unknown = null
  private usage: Record<string, unknown> = {}
  private outputTokens = 0
  private inputTransformations: InputTransformation[] = []
  model = ''
  started = false
  finished = false

  /** Feeds one raw stream event; returns true once the message is complete. */
  push(event: Record<string, unknown>): boolean {
    switch (event.type) {
      case 'message_start': {
        const message = (event.message ?? {}) as Record<string, unknown>
        this.blocks = []
        this.stopReason = null
        this.started = true
        this.model = typeof message.model === 'string' ? message.model : ''
        this.usage = (message.usage ?? {}) as Record<string, unknown>
        this.outputTokens = num(this.usage.output_tokens)
        this.inputTransformations = parseInputTransformations(message.input_transformations)
        break
      }
      case 'content_block_start': {
        const block = (event.content_block ?? {}) as Record<string, unknown>
        const index = num(event.index)
        if (block.type === 'text') this.blocks[index] = { kind: 'text', text: typeof block.text === 'string' ? block.text : '' }
        else if (block.type === 'tool_use') {
          const input = block.input !== undefined && JSON.stringify(block.input) !== '{}' ? JSON.stringify(block.input) : ''
          this.blocks[index] = { kind: 'tool', id: String(block.id ?? ''), name: String(block.name ?? ''), json: input }
        } else this.blocks[index] = { kind: 'other' }
        break
      }
      case 'content_block_delta': {
        const delta = (event.delta ?? {}) as Record<string, unknown>
        const block = this.blocks[num(event.index)]
        if (block?.kind === 'text' && delta.type === 'text_delta' && typeof delta.text === 'string') block.text += delta.text
        if (block?.kind === 'tool' && delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') block.json += delta.partial_json
        break
      }
      case 'message_delta': {
        const delta = (event.delta ?? {}) as Record<string, unknown>
        if (delta.stop_reason !== undefined) this.stopReason = delta.stop_reason
        const usage = (event.usage ?? {}) as Record<string, unknown>
        if (typeof usage.output_tokens === 'number') this.outputTokens = usage.output_tokens
        break
      }
      case 'message_stop':
        this.finished = this.started
        break
    }
    return this.finished
  }

  result(fallbackModel: string): GenerateResult {
    const content: AssistantPart[] = []
    for (const block of this.blocks) {
      if (!block || block.kind === 'other') continue
      if (block.kind === 'text') {
        const text = ownWords(block.text)
        if (text.length < block.text.length) console.error(`[claude-code] left out a user turn the model wrote itself (${block.text.length - text.length} characters)`)
        if (text.length > 0) content.push({ type: 'text', text })
        continue
      }
      const name = block.name.startsWith(TOOL_PREFIX) ? block.name.slice(TOOL_PREFIX.length) : block.name
      const raw = block.json.trim() === '' ? '{}' : block.json
      try {
        content.push({ type: 'tool_call', id: block.id, name, input: JSON.parse(raw) })
      } catch (e) {
        content.push({ type: 'tool_call', id: block.id, name, input: {}, invalid: { reason: errorText(e), raw } })
      }
    }
    const cacheRead = num(this.usage.cache_read_input_tokens)
    const cacheWrite = num(this.usage.cache_creation_input_tokens)
    const usage: Usage = { inputTokens: num(this.usage.input_tokens) + cacheRead + cacheWrite, outputTokens: this.outputTokens }
    if (typeof this.usage.cache_read_input_tokens === 'number') usage.cacheReadTokens = cacheRead
    if (typeof this.usage.cache_creation_input_tokens === 'number') usage.cacheWriteTokens = cacheWrite
    return {
      message: { role: 'assistant', content },
      stopReason: mapStopReason(this.stopReason),
      usage,
      model: this.model || fallbackModel,
      ...(this.inputTransformations.length > 0 ? { inputTransformations: this.inputTransformations } : {}),
    }
  }
}

/** The user messages a session is given, one at a time, for as long as it lasts. */
export class Inbox implements AsyncIterable<SDKUserMessage> {
  private queued: SDKUserMessage[] = []
  private reader: ((next: IteratorResult<SDKUserMessage>) => void) | undefined
  private ended = false

  give(content: Block[]): void {
    const message: SDKUserMessage = { type: 'user', message: { role: 'user', content: content as never }, parent_tool_use_id: null, session_id: '' }
    if (this.reader) {
      const reader = this.reader
      this.reader = undefined
      reader({ value: message, done: false })
    } else this.queued.push(message)
  }

  end(): void {
    this.ended = true
    this.reader?.({ value: undefined, done: true })
    this.reader = undefined
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const message = this.queued.shift()
        if (message) return Promise.resolve({ value: message, done: false })
        if (this.ended) return Promise.resolve({ value: undefined, done: true })
        return new Promise((resolve) => (this.reader = resolve))
      },
    }
  }
}

/** Refuses a session that would bill an API key, and one whose tool server did not come up. */
function checkInit(message: SDKMessage, wantsTools: boolean): void {
  if (message.type !== 'system' || message.subtype !== 'init') return
  if (!SUBSCRIPTION_SOURCES.has(message.apiKeySource)) {
    throw new LlmError('auth', `Claude Code would use an API key (${message.apiKeySource}) instead of the Claude subscription; remove it, or use the Anthropic adapter for API keys`)
  }
  if (wantsTools) {
    const server = message.mcp_servers.find((s) => s.name === TOOL_SERVER)
    if (server?.status !== 'connected') throw new LlmError('server', `Claude Code could not load the brain's tools (${server?.status ?? 'missing'})`)
  }
}

/** A Claude Code session: running, waiting for tool results, or resting between turns. */
interface Session {
  /** What must be the same for a later request to go on in this session: model, effort, system prompt, tools, output limit. */
  key: string
  query: Query
  messages: AsyncIterator<SDKMessage>
  abort: AbortController
  inbox: Inbox
  desk: ToolDesk
  stderr: string[]
  wantsTools: boolean
  /** The conversation as the session has it, through the model's last message: one JSON text per message. */
  sent: string[]
  /** The ids of the tool calls in the model's last message; none when the session rests. */
  calls: string[]
  idle?: ReturnType<typeof setTimeout>
  /** Takes back what was set up for the wait. */
  release?: () => void
}

/** Claude Code went on without the results the brain brought; what it produced next is not an answer to them. */
class WentAhead extends Error {}

function closeSession(session: Session): void {
  clearTimeout(session.idle)
  session.release?.()
  session.desk.close()
  session.inbox.end()
  session.abort.abort()
  session.query.close()
}

/** A tool result as the MCP server answers with it; `after` is what the brain put after the results in the same message. */
export function toolAnswer(part: Extract<UserMessage['content'][number], { type: 'tool_result' }>, after: UserMessage['content']): CallToolResult {
  const images = [...(part.images ?? [])]
  const result = [part.content, ...images.map((img) => `(picture: ${img.label})`)].filter((t) => t.length > 0).join('\n')
  const lines: string[] = []
  for (const p of after) {
    if (p.type === 'text') lines.push(p.text)
    else if (p.type === 'image') {
      lines.push(`(picture: ${p.image.label})`)
      images.push(p.image)
    }
  }
  const then = lines.length > 0 ? [USER_HEAD, ...lines].join('\n') : ''
  // Of a failed call Claude Code may pass on only the first text, so everything is in it.
  if (part.isError) return { content: [{ type: 'text', text: [result, then].filter((t) => t.length > 0).join('\n\n') }], isError: true }
  const content: CallToolResult['content'] = [{ type: 'text', text: result }]
  if (then.length > 0) content.push({ type: 'text', text: then })
  content.push(...images.map((img) => ({ type: 'image' as const, data: img.data, mimeType: img.mediaType })))
  return { content }
}

/** Reads the session up to the end of the model's next message. */
async function readReply(session: Session): Promise<MessageAssembler> {
  const assembler = new MessageAssembler()
  for (;;) {
    const next = await session.messages.next()
    if (next.done) break
    const message = next.value
    checkInit(message, session.wantsTools)
    // Claude Code would sit out the usage window itself, for hours; the brain has its own way to wait.
    if (message.type === 'system' && message.subtype === 'api_retry' && message.usage_limit) {
      throw new LlmError('rate_limit', `Claude Code: usage limit reached, resets ${new Date(message.usage_limit.resets_at * 1000).toISOString()}`, { retryable: false })
    }
    if (message.type === 'stream_event' && message.parent_tool_use_id === null) {
      const event = message.event as unknown as Record<string, unknown>
      if (event.type === 'message_start' && session.desk.untaken > 0) throw new WentAhead()
      if (assembler.push(event)) return assembler
    } else if (message.type === 'result') {
      if (message.is_error || message.subtype !== 'success') {
        const detail = message.subtype === 'success' ? message.result : message.errors.join('; ')
        throw classifyClaudeCodeError(detail || message.subtype)
      }
      break
    }
  }
  throw new LlmError('server', 'Claude Code ended before the model finished its reply')
}

/**
 * After a message that ends the turn, reads on until Claude Code reports the turn done, so the session is ready for
 * its next message. False when it did anything else.
 */
async function turnDone(session: Session): Promise<boolean> {
  try {
    for (;;) {
      const next = await session.messages.next()
      if (next.done) return false
      const message = next.value
      if (message.type === 'result') return !message.is_error && message.subtype === 'success'
      if (message.type === 'stream_event' && message.parent_tool_use_id === null && (message.event as { type?: string }).type === 'message_start') return false
    }
  } catch {
    return false
  }
}

function createClaudeCodeClient(config: ProviderConfig, deps: AdapterDeps): LlmClient {
  const loadQuery = async (): Promise<QueryFn> => deps.claudeQuery ?? sdkQuery()
  // A packaged brain downloads the SDK once: start now, so the first call waits less. A failure is reported by that call.
  if (!deps.claudeQuery) void sdkQuery().catch(() => {})
  /** Sessions waiting for the brain to bring tool results. */
  const waiting: Session[] = []

  const start = (query: QueryFn, req: GenerateRequest, key: string, maxTokens: number): Session => {
    const abort = new AbortController()
    const desk = new ToolDesk()
    const stderr: string[] = []
    const options = baseOptions(config, abort, maxTokens > 0 ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens) } : {}, stderr)
    const wantsTools = req.tools.length > 0
    // The note goes in whenever there are tools, replay or not, so the system prompt stays the same
    // from the first step of a turn to the last and the prompt cache keeps matching.
    options.systemPrompt = wantsTools ? [req.system, REPLAY_NOTE].filter((s) => s.trim().length > 0).join('\n\n') : req.system
    options.includePartialMessages = true
    const effort = effortOf(config)
    if (effort) options.effort = effort
    if (wantsTools) {
      options.mcpServers = { [TOOL_SERVER]: { type: 'sdk', name: TOOL_SERVER, instance: toolServer(req.tools, desk) } }
      options.allowedTools = [`mcp__${TOOL_SERVER}`]
    }
    const inbox = new Inbox()
    inbox.give(promptContent(req.messages).content)
    const q = query({ prompt: inbox, options })
    return { key, query: q, messages: q[Symbol.asyncIterator](), abort, inbox, desk, stderr, wantsTools, sent: [], calls: [] }
  }

  /**
   * The session this request goes on from: a waiting one, if the request is its conversation plus the results it
   * waits for, or a resting one, if the request is its conversation plus one user message without tool results.
   */
  const resume = (key: string, wire: readonly string[], last: Message | undefined): Session | undefined => {
    if (last?.role !== 'user') return undefined
    const results = new Set(last.content.flatMap((p) => (p.type === 'tool_result' ? [p.toolCallId] : [])))
    const at = waiting.findIndex(
      (s) => s.key === key && s.sent.length === wire.length - 1 && s.calls.length === results.size && s.calls.every((id) => results.has(id)) && s.sent.every((text, n) => text === wire[n]),
    )
    if (at < 0) return undefined
    const [session] = waiting.splice(at, 1)
    clearTimeout(session!.idle)
    session!.release?.()
    return session
  }

  /**
   * Keeps the session until the brain comes back to it or it has been kept too long. One that waits for tool results
   * (`turn` given) is also given up when its turn is stopped.
   */
  const wait = (session: Session, turn: AbortSignal | undefined): void => {
    const drop = () => {
      const at = waiting.indexOf(session)
      if (at >= 0) waiting.splice(at, 1)
      closeSession(session)
    }
    session.idle = setTimeout(drop, session.calls.length > 0 ? WAITING_MS : RESTING_MS)
    session.idle.unref?.()
    turn?.addEventListener('abort', drop, { once: true })
    session.release = () => {
      turn?.removeEventListener('abort', drop)
      delete session.release
    }
    waiting.push(session)
    while (waiting.length > WAITING_MAX) closeSession(waiting.shift()!)
  }

  return {
    async generate(req: GenerateRequest): Promise<GenerateResult> {
      const timeoutMs = requestTimeoutMs(config.timeoutMs, req.minTimeoutMs)
      const maxTokens = Math.max(req.minOutputTokens ?? 0, req.maxOutputTokens ?? config.maxOutputTokens ?? 0)
      const normalized = normalizeMessages(req.messages, { keepOpaque: () => false })
      const wire = normalized.map((m) => JSON.stringify(m))
      const key = JSON.stringify([config.model, effortOf(config) ?? '', maxTokens, req.system, req.tools])
      const names = new Set(req.tools.map((t) => t.name))

      let session = resume(key, wire, normalized.at(-1))
      // Any other session that began as this conversation did has been left behind by it. So has one that rests
      // for a lasting conversation with the same prompt and tools: that is this one, before the brain rewrote its start.
      for (let n = waiting.length - 1; n >= 0; n--) {
        const other = waiting[n]!
        if (other.key === key && (other.sent[0] === wire[0] || (req.lasting === true && other.calls.length === 0))) closeSession(waiting.splice(n, 1)[0]!)
      }

      let timedOut = false
      const stop = () => session?.abort.abort()
      const timer = setTimeout(() => {
        timedOut = true
        stop()
      }, timeoutMs)
      req.signal?.addEventListener('abort', stop, { once: true })
      let kept = false
      try {
        if (req.signal?.aborted) throw new LlmError('aborted', 'the call was stopped')
        let assembler: MessageAssembler | undefined
        if (session) {
          const last = normalized.at(-1) as UserMessage
          const after = last.content.filter((p) => p.type !== 'tool_result')
          const lastCall = session.calls.at(-1)
          if (lastCall === undefined) session.inbox.give(plainContent(last))
          for (const p of last.content) if (p.type === 'tool_result') session.desk.bring(p.toolCallId, toolAnswer(p, p.toolCallId === lastCall ? after : []))
          try {
            assembler = await readReply(session)
          } catch (e) {
            if (!(e instanceof WentAhead)) throw e
            closeSession(session)
            session = undefined
          }
        }
        if (!session || !assembler) {
          session = start(await loadQuery(), req, key, maxTokens)
          if (timedOut || req.signal?.aborted) stop()
          assembler = await readReply(session)
        }
        const result = assembler.result(config.model)
        const calls = result.message.content.filter((p): p is ToolCallPart => p.type === 'tool_call')
        const ids = new Set(calls.map((c) => c.id))
        // The session waits for the results only when Claude Code will ask for every one of them: the reply ended
        // in tool calls, each a call it can pass on to the tool server.
        const live = () => !timedOut && !session!.abort.signal.aborted && !req.signal?.aborted
        const reply = normalizeMessages([result.message], { keepOpaque: () => false })[0]
        if (reply && live() && result.stopReason === 'tool_use' && calls.length > 0 && ids.size === calls.length && !session.desk.unmatched && calls.every((c) => !c.invalid && c.id.length > 0 && names.has(c.name))) {
          session.sent = [...wire, JSON.stringify(reply)]
          session.calls = [...ids]
          wait(session, req.signal)
          kept = true
        } else if (reply && req.lasting && live() && result.stopReason === 'end' && calls.length === 0 && (await turnDone(session)) && live()) {
          // The turn is over; the session rests until the conversation's next message.
          session.sent = [...wire, JSON.stringify(reply)]
          session.calls = []
          wait(session, undefined)
          kept = true
        }
        return result
      } catch (e) {
        if (timedOut) throw new LlmError('timeout', `Claude Code did not finish within ${Math.round(timeoutMs / 1000)} s`)
        if (req.signal?.aborted) throw new LlmError('aborted', 'the call was stopped')
        if (e instanceof LlmError) throw e
        throw classifyClaudeCodeError(errorText(e), (session?.stderr ?? []).slice(-3).join('\n'))
      } finally {
        clearTimeout(timer)
        req.signal?.removeEventListener('abort', stop)
        if (session && !kept) closeSession(session)
      }
    },
  }
}

/** The models this login can use, as Claude Code lists them. Starts a session that sends nothing. */
async function listClaudeCodeModels(config: ProviderConfig, deps: AdapterDeps & { signal?: AbortSignal }): Promise<RemoteModel[]> {
  const query = deps.claudeQuery ?? (await sdkQuery())
  const abort = new AbortController()
  const timer = setTimeout(() => abort.abort(), LIST_MODELS_TIMEOUT_MS)
  const onAbort = () => abort.abort()
  deps.signal?.addEventListener('abort', onAbort, { once: true })
  const stderr: string[] = []
  const idle = (async function* (): AsyncGenerator<SDKUserMessage> {
    await new Promise((resolve) => abort.signal.addEventListener('abort', resolve, { once: true }))
  })()
  const q = query({ prompt: idle, options: baseOptions({ ...config, model: config.model || 'default' }, abort, {}, stderr) })
  try {
    const account = await q.accountInfo()
    if (account.apiKeySource !== undefined && !SUBSCRIPTION_SOURCES.has(account.apiKeySource)) {
      throw new LlmError('auth', `Claude Code would use an API key (${account.apiKeySource}) instead of the Claude subscription`)
    }
    const models = await q.supportedModels()
    return models.map((m) => (m.displayName && m.displayName !== m.value ? { id: m.value, label: m.displayName } : { id: m.value }))
  } catch (e) {
    if (e instanceof LlmError) throw e
    if (abort.signal.aborted) throw new LlmError('timeout', 'Claude Code did not list its models in time')
    throw classifyClaudeCodeError(errorText(e), stderr.slice(-3).join('\n'))
  } finally {
    clearTimeout(timer)
    deps.signal?.removeEventListener('abort', onAbort)
    abort.abort()
    q.close()
  }
}

export const claudeCode: Adapter = {
  label: N_('Claude Code (Claude subscription, no API key)'),
  baseUrlExample: '',
  local: {
    name: 'Claude Code',
    signIn: N_('The Claude subscription of Claude Code on this machine'),
    hint: N_(
      'No URL or key needed: the brain calls the model through Claude Code on this machine, using the Claude subscription that the system user running the brain is signed in with (run claude auth login as that user first).',
    ),
  },
  ignoresExtraBody: true,
  options: [
    {
      key: 'effort',
      description: N_("Thinking effort. default is Claude Code's own default"),
      type: 'enum',
      values: ['default', ...EFFORTS],
      default: 'default',
    },
  ],
  create: createClaudeCodeClient,
  listModels: listClaudeCodeModels,
}
