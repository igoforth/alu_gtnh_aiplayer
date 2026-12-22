// i18n-domain: server (the adapter's label and option descriptions are shown in the panel's provider settings)
// Claude through Claude Code on the logged-in Claude subscription, via the Agent SDK.
//
// No base URL and no API key: Claude Code uses the login of the user the brain runs as
// (`claude auth login`, or CLAUDE_CODE_OAUTH_TOKEN from `claude setup-token`). API-key variables
// are removed from the child's environment, and a session that still reports an API-key source is
// refused before it sends anything, so this adapter never bills an API key. For API keys use the
// anthropic-messages adapter.
//
// Every generate() is one fresh Claude Code session that makes one model call:
// - the brain's tools are served by an in-process MCP server, so the model calls them natively;
//   the server never runs them. As soon as the model's message ends we stop the session and hand
//   the tool calls back to the brain, which runs them itself, as with the HTTP adapters.
// - Claude Code takes only user messages as input, so earlier turns (the model's own text, tool calls
//   and their results) are replayed as a transcript: one content block per message, so the prompt
//   cache can match the unchanged prefix from one call to the next.
// - thinking blocks cannot be handed back to Claude Code and are dropped.
//
// Options (ProviderConfig.options):
//   effort  'default' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' — how hard the model thinks.
// Unsupported and ignored: temperature, extraBody, extraHeaders (Claude Code makes the request).
// Environment: AIPLAYER_CLAUDE_CODE_PATH picks the Claude Code executable; by default the one bundled
// with the Agent SDK.

import { mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk'
import type { EffortLevel, Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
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
  ToolSpec,
  Usage,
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

/** Told to the model in the system prompt whenever it has tools. */
export const REPLAY_NOTE = [
  'How this conversation reaches you: once it has earlier turns, they arrive together in one message,',
  'one block per turn headed [user] or [assistant]. Your own earlier tool calls appear there as <tool_call>',
  'elements and their results as <tool_result> elements. Treat that exactly as the conversation so far:',
  'carry on from the last block as the assistant, without remarking on its form. Act by calling your tools;',
  'tool calls written out as text do nothing.',
].join(' ')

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

/**
 * The content of the one user message Claude Code receives. A conversation that is a single user
 * message goes as it is; a longer one is replayed as a transcript, one block per message (pictures
 * follow the block they belong to).
 */
export function promptContent(messages: readonly Message[]): { content: Block[]; replayed: boolean } {
  const normalized = normalizeMessages(messages, { keepOpaque: () => false })
  if (normalized.length === 0) return { content: [{ type: 'text', text: '(continue)' }], replayed: false }
  const only = normalized[0]!
  if (normalized.length === 1 && only.role === 'user' && only.content.every((p) => p.type !== 'tool_result')) {
    const content: Block[] = only.content.map((p) => (p.type === 'text' ? { type: 'text', text: p.text } : imageBlock((p as { image: ImageAttachment }).image)))
    return { content, replayed: false }
  }

  const names = new Map<string, string>()
  const content: Block[] = []
  /** Where each message to the model ends: the last block of a call was the last one here at that time. */
  const ends: number[] = []
  for (const m of normalized) {
    if (m.role === 'assistant') {
      const lines = ['[assistant]']
      for (const p of m.content) {
        if (p.type === 'text') lines.push(p.text)
        else if (p.type === 'tool_call') {
          names.set(p.id, p.name)
          const input = p.invalid ? p.invalid.raw : JSON.stringify(p.input ?? {})
          lines.push(`<tool_call tool="${attr(TOOL_PREFIX + p.name)}" id="${attr(p.id)}">${input}</tool_call>`)
        }
      }
      content.push({ type: 'text', text: lines.join('\n') })
      continue
    }
    const lines = ['[user]']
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
    content.push({ type: 'text', text: lines.join('\n') }, ...images.map(imageBlock))
    ends.push(content.length - 1)
  }
  // Claude Code marks only the very end for the prompt cache, and Claude 5.6 does not look back inside a message for
  // where an earlier call's mark was: without a mark of our own there, every call pays for the whole history again.
  const before = ends.at(-2)
  if (before !== undefined) content[before] = { ...content[before], cache_control: { type: 'ephemeral', ttl: '1h' } }
  return { content, replayed: true }
}

/** An MCP server that lists the brain's tools with their own JSON Schemas and never runs them. */
export function toolServer(tools: readonly ToolSpec[], closed: AbortSignal): McpServer {
  const server = new McpServer({ name: TOOL_SERVER, version: '1.0.0' }, { capabilities: { tools: {} } })
  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema as { type: 'object' },
      // Keep every tool in the prompt rather than behind Claude Code's tool search.
      _meta: { 'anthropic/alwaysLoad': true },
    })),
  }))
  // The brain runs the tools. A call waits here until the session is stopped, which happens as soon as
  // the model's message is complete.
  server.server.setRequestHandler(
    CallToolRequestSchema,
    () =>
      new Promise((resolve) => {
        const done = () => resolve({ content: [{ type: 'text', text: 'stopped' }], isError: true })
        if (closed.aborted) done()
        else closed.addEventListener('abort', done, { once: true })
      }),
  )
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
        if (block.text.length > 0) content.push({ type: 'text', text: block.text })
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

async function* once(content: Block[]): AsyncGenerator<SDKUserMessage> {
  yield { type: 'user', message: { role: 'user', content: content as never }, parent_tool_use_id: null, session_id: '' }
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

function createClaudeCodeClient(config: ProviderConfig, deps: AdapterDeps): LlmClient {
  const query = deps.claudeQuery ?? sdkQuery
  return {
    async generate(req: GenerateRequest): Promise<GenerateResult> {
      const abort = new AbortController()
      const timeoutMs = requestTimeoutMs(config.timeoutMs, req.minTimeoutMs)
      let timedOut = false
      const timer = setTimeout(() => {
        timedOut = true
        abort.abort()
      }, timeoutMs)
      const onAbort = () => abort.abort()
      req.signal?.addEventListener('abort', onAbort, { once: true })

      const maxTokens = Math.max(req.minOutputTokens ?? 0, req.maxOutputTokens ?? config.maxOutputTokens ?? 0)
      const stderr: string[] = []
      const options = baseOptions(config, abort, maxTokens > 0 ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens) } : {}, stderr)
      const { content } = promptContent(req.messages)
      // The note goes in whenever there are tools, replay or not, so the system prompt stays the same
      // from the first step of a turn to the last and the prompt cache keeps matching.
      options.systemPrompt = req.tools.length > 0 ? [req.system, REPLAY_NOTE].filter((s) => s.trim().length > 0).join('\n\n') : req.system
      options.includePartialMessages = true
      options.maxTurns = 1
      const effort = effortOf(config)
      if (effort) options.effort = effort
      const wantsTools = req.tools.length > 0
      if (wantsTools) {
        options.mcpServers = { [TOOL_SERVER]: { type: 'sdk', name: TOOL_SERVER, instance: toolServer(req.tools, abort.signal) } }
        options.allowedTools = [`mcp__${TOOL_SERVER}`]
      }

      const assembler = new MessageAssembler()
      let q: Query | undefined
      try {
        if (req.signal?.aborted) throw new LlmError('aborted', 'the call was stopped')
        q = query({ prompt: once(content), options })
        for await (const message of q) {
          checkInit(message, wantsTools)
          // Claude Code would sit out the usage window itself, for hours; the brain has its own way to wait.
          if (message.type === 'system' && message.subtype === 'api_retry' && message.usage_limit) {
            throw new LlmError('rate_limit', `Claude Code: usage limit reached, resets ${new Date(message.usage_limit.resets_at * 1000).toISOString()}`, { retryable: false })
          }
          if (message.type === 'stream_event' && message.parent_tool_use_id === null) {
            if (assembler.push(message.event as unknown as Record<string, unknown>)) break
          } else if (message.type === 'result') {
            if (message.is_error || message.subtype !== 'success') {
              const detail = message.subtype === 'success' ? message.result : message.errors.join('; ')
              throw classifyClaudeCodeError(detail || message.subtype)
            }
            break
          }
        }
        if (!assembler.finished) throw new LlmError('server', 'Claude Code ended before the model finished its reply')
        return assembler.result(config.model)
      } catch (e) {
        if (timedOut) throw new LlmError('timeout', `Claude Code did not finish within ${Math.round(timeoutMs / 1000)} s`)
        if (req.signal?.aborted) throw new LlmError('aborted', 'the call was stopped')
        if (e instanceof LlmError) throw e
        throw classifyClaudeCodeError(errorText(e), stderr.slice(-3).join('\n'))
      } finally {
        clearTimeout(timer)
        req.signal?.removeEventListener('abort', onAbort)
        abort.abort()
        q?.close()
      }
    },
  }
}

/** The models this login can use, as Claude Code lists them. Starts a session that sends nothing. */
async function listClaudeCodeModels(config: ProviderConfig, deps: AdapterDeps & { signal?: AbortSignal }): Promise<RemoteModel[]> {
  const query = deps.claudeQuery ?? sdkQuery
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
  local: true,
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
