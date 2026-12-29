// i18n-domain: server (the adapter's label and hint are shown in the panel's provider settings)
// The models of a Google AI plan through Google's Antigravity CLI (`agy`), on the plan it is signed in with.
//
// No base URL and no API key: the CLI uses the login of the user the brain runs as (`agy login`). API-key and cloud
// project variables are removed from the child's environment, so this adapter draws on the plan. For API keys use the
// openai-chat adapter on Gemini's OpenAI-compatible address.
//
// A session is one `agy` process in headless mode, reading user messages on stdin and writing its steps on stdout
// (antigravity.google/docs/cli/headless, read 2026-12-26, CLI 1.6.1):
// - it runs in a directory of its own that holds a custom agent whose body is the brain's system prompt and that
//   leaves out Antigravity's own prompt sections and tools, and an MCP config that names this process's tool server;
// - the brain's tools are served by that tool server, over HTTP on this machine, and never run there. Antigravity
//   passes the model's tool calls on one at a time and waits for each result, so every call reaches the brain as a
//   message of its own: generate() hands it to the brain and the session waits. The brain runs the tool and calls
//   generate() again with the result; if that request is the same conversation plus that result, it is given to the
//   waiting session, which goes on to the model's next call or to the end of its turn;
// - when the turn ends and the request said its conversation lasts, the session rests. A request that is the same
//   conversation plus one new user message is written to it as its next message;
// - any other request starts a fresh session with the conversation so far replayed as a transcript in one message.
//
// Headless input is text only, so a picture reaches the model as the line that names it.
// Unsupported and ignored: temperature, the output limit, extraBody, extraHeaders (Antigravity makes the request).
// Environment: AIPLAYER_ANTIGRAVITY_PATH picks the `agy` executable; by default the system user's own, and where
// there is none a copy the brain fetches (antigravity-addon.ts).

import { spawn } from 'node:child_process'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { IncomingMessage, Server, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { antigravityTarget, ensureAntigravity, installedAntigravity } from './antigravity-addon.ts'
import { REPLAY_NOTE, TOOL_SERVER, ownWords, pictureLine, promptContent, toolAnswer } from './claude-code.ts'
import { CONTEXT_LENGTH_RE, LlmError } from './errors.ts'
import type { LlmErrorKind } from './errors.ts'
import { asNumber, asText, requestTimeoutMs } from './http.ts'
import { normalizeMessages, toolCall } from './messages.ts'
import type { Adapter, AdapterDeps, AssistantMessage, AssistantPart, GenerateRequest, GenerateResult, LlmClient, Message, ProviderConfig, RemoteModel, ToolSpec, Usage, UserMessage } from './types.ts'
import { errorText } from '../util.ts'
import { N_ } from '../i18n/index.ts'

export const ANTIGRAVITY_KIND = 'antigravity'
/** Antigravity shows a tool of the server to the model as mcp_<server>_<name>. */
const TOOL_PREFIX = `mcp_${TOOL_SERVER}_`
/** The custom agent a session runs as. */
const AGENT = 'aiplayer'
/** Variables that would make Antigravity bill an API key or a cloud project instead of the plan. */
const BILLING_ENV = ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_APPLICATION_CREDENTIALS']
/** What a session may do: call the brain's tools. Its own commands, files and web access are refused. */
const PERMISSIONS = { allow: [`mcp(${TOOL_SERVER}/*)`], deny: ['command(*)', 'write_file(*)', 'read_file(*)', 'read_url(*)', 'execute_url(*)'] }
const LIST_MODELS_TIMEOUT_MS = 30_000
/** How long a session waits for the brain to bring its tool's result before it is given up. */
const WAITING_MS = 10 * 60_000
/** How long a session rests between turns before it is given up; each is a process of about 300 MB. */
const RESTING_MS = 10 * 60_000
/** Sessions that may wait or rest at once; the helpers share one client. */
const WAITING_MAX = 4
/** How long a tool call that has reached the tool server waits for the session's output to show the same call. */
const OUTPUT_LAG_MS = 500

const STOPPED: CallToolResult = { content: [{ type: 'text', text: 'stopped' }], isError: true }

/** A tool call of the model's, as it reached the tool server. */
interface Arrival {
  id: string
  name: string
  json: string
}

/** Where a session's tool calls wait for the results the brain brings. */
class Calls {
  readonly arrived: Arrival[] = []
  private asking = new Map<string, (result: CallToolResult) => void>()
  private closed = false
  private onArrival: () => void
  constructor(onArrival: () => void) {
    this.onArrival = onArrival
  }

  ask(name: string, args: unknown): Promise<CallToolResult> {
    if (this.closed) return Promise.resolve(STOPPED)
    const id = `agy_${randomUUID()}`
    return new Promise((resolve) => {
      this.asking.set(id, resolve)
      this.arrived.push({ id, name, json: JSON.stringify(args ?? {}) })
      this.onArrival()
    })
  }

  bring(id: string, result: CallToolResult): void {
    this.asking.get(id)?.(result)
    this.asking.delete(id)
  }

  close(): void {
    this.closed = true
    for (const resolve of this.asking.values()) resolve(STOPPED)
    this.asking.clear()
  }
}

/** What a session's tool server lists and where its calls go. */
interface Served {
  tools: readonly ToolSpec[]
  calls: Calls
}

/**
 * The tool server of one client: an MCP server over HTTP on this machine. Each session has an address of its own
 * under it, and every request must carry the server's token.
 */
export class ToolHost {
  private server: Server | undefined
  private listening: Promise<number> | undefined
  private sessions = new Map<string, Served>()
  readonly token = randomBytes(24).toString('hex')

  /** The address a session's Antigravity reaches its tools at. */
  async open(id: string, served: Served): Promise<string> {
    this.sessions.set(id, served)
    const port = await this.listen()
    return `http://127.0.0.1:${port}/mcp/${id}`
  }

  close(id: string): void {
    this.sessions.delete(id)
    if (this.sessions.size > 0) return
    this.server?.close()
    this.server = undefined
    this.listening = undefined
  }

  private listen(): Promise<number> {
    this.listening ??= new Promise((resolve, reject) => {
      const server = createServer((req, res) => void this.handle(req, res).catch(() => res.destroy()))
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port))
      server.unref()
      this.server = server
    })
    return this.listening
  }

  private allowed(req: IncomingMessage): boolean {
    const given = Buffer.from(req.headers.authorization ?? '')
    const wanted = Buffer.from(`Bearer ${this.token}`)
    return given.length === wanted.length && timingSafeEqual(given, wanted)
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const served = this.allowed(req) ? this.sessions.get((req.url ?? '').replace(/^\/mcp\//, '')) : undefined
    if (!served) {
      res.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body: unknown = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined
    // Without sessions of its own: every request is answered by a server made for it.
    const mcp = new McpServer({ name: TOOL_SERVER, version: '1.0.0' }, { capabilities: { tools: {} } })
    mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: served.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema as { type: 'object' } })),
    }))
    mcp.server.setRequestHandler(CallToolRequestSchema, (request) => served.calls.ask(request.params.name, request.params.arguments))
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => void transport.close())
    await mcp.connect(transport as Parameters<McpServer['connect']>[0])
    await transport.handleRequest(req, res, body)
  }
}

/** The environment for Antigravity: ours, minus anything that would bill an API key or a cloud project. */
export function childEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env }
  for (const name of BILLING_ENV) delete env[name]
  return env
}

/** The first `agy` in the directories of the PATH. */
function onPath(name: string, env: NodeJS.ProcessEnv): string | undefined {
  for (const dir of (env.PATH ?? '').split(path.delimiter)) {
    if (dir && existsSync(path.join(dir, name))) return path.join(dir, name)
  }
  return undefined
}

/**
 * The `agy` executable to run: the one AIPLAYER_ANTIGRAVITY_PATH names, else the system user's own (~/.local/bin/agy,
 * where Google's installer puts it, or on the PATH), else the brain's own copy among its add-ons. With `install`, a
 * machine that has none gets the brain's copy first (antigravity-addon.ts); without, undefined when there is none.
 */
export async function antigravityExecutable(opts: { install?: boolean; env?: NodeJS.ProcessEnv; log?: (line: string) => void } = {}): Promise<string | undefined> {
  const env = opts.env ?? process.env
  if (env.AIPLAYER_ANTIGRAVITY_PATH) return env.AIPLAYER_ANTIGRAVITY_PATH
  const name = process.platform === 'win32' ? 'agy.exe' : 'agy'
  const own = path.join(homedir(), '.local', 'bin', name)
  if (existsSync(own)) return own
  const found = onPath(name, env)
  if (found) return found
  const target = antigravityTarget(env)
  return installedAntigravity(target) ?? (opts.install ? ensureAntigravity({ ...target, ...(opts.log ? { log: opts.log } : {}) }) : undefined)
}

/** The executable for a session or a command that needs one: installed first when the machine has none. */
async function neededExecutable(deps: AdapterDeps): Promise<string> {
  // A stand-in for the CLI (tests) is started whatever it is called
  if (deps.antigravitySpawn) return 'agy'
  try {
    return (await antigravityExecutable({ install: true }))!
  } catch (e) {
    throw new LlmError('bad_request', `the Antigravity CLI could not be installed, so the Antigravity model kind cannot be used: ${errorText(e)}`, { cause: e })
  }
}

/**
 * The directory a session runs in: a custom agent that is the brain's system prompt and nothing of Antigravity's
 * own, and the address of the tool server with every tool shown to the model from the start.
 */
export function writeWorkspace(system: string, tools: readonly ToolSpec[], server: { url: string; token: string } | undefined): string {
  const root = path.join(tmpdir(), 'aiplayer-antigravity')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(path.join(root, 's-'))
  const agents = path.join(dir, '.agents')
  mkdirSync(path.join(agents, 'agents'), { recursive: true })
  const head = ['---', `name: ${AGENT}`, 'description: A player in the game.', 'tools: []', 'excludeDefaultComponents: true', 'mainAgent: true', 'subagent: false', '---']
  writeFileSync(path.join(agents, 'agents', `${AGENT}.md`), `${head.join('\n')}\n${system}\n`, { mode: 0o600 })
  if (server) {
    const config = {
      mcpServers: {
        [TOOL_SERVER]: {
          serverUrl: server.url,
          headers: { Authorization: `Bearer ${server.token}` },
          // A tool of the brain's may run for a long time.
          timeoutSeconds: -1,
          tools: Object.fromEntries(tools.map((t) => [t.name, { eager: true }])),
        },
      },
    }
    writeFileSync(path.join(agents, 'mcp_config.json'), JSON.stringify(config), { mode: 0o600 })
  }
  return dir
}

export function sessionArgs(model: string, dir: string): string[] {
  return [
    '--agent', AGENT,
    '--model', model,
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    // The prompt is game text: a message that starts with / is not one of Antigravity's commands.
    '--disable-slash-commands',
    '--settings', JSON.stringify({ trustedWorkspaces: [dir], permissions: PERMISSIONS }),
  ]
}

/** The plan's quota is used up, in the wordings Antigravity has for it. */
const QUOTA_RE = /quota|usage limit|resource.?exhausted|out of (?:credits|usage)/i

/** What its words mean, the first that fits. */
const FAILURES: readonly (readonly [RegExp, LlmErrorKind])[] = [
  [QUOTA_RE, 'rate_limit'],
  [/rate.?limit|\b429\b/i, 'rate_limit'],
  [/overloaded|unavailable|\b503\b|\b529\b/i, 'overloaded'],
  [CONTEXT_LENGTH_RE, 'context_length'],
  [/authentication required|sign in|log ?in|not logged|oauth|unauthori[sz]ed|unauthenticated|\b401\b|\b403\b/i, 'auth'],
  [/ENOENT|EACCES|not recognized as a known model|invalid model/i, 'bad_request'],
]

/**
 * Sorts a failure Antigravity reported in words into the brain's error kinds. `detail` (its last stderr lines) is
 * shown with the error and takes no part in the sorting.
 */
export function classifyAntigravityError(message: string, detail = ''): LlmError {
  const text = message.trim() || 'Antigravity failed without saying why'
  const kind = FAILURES.find(([words]) => words.test(text))?.[1] ?? 'server'
  const shown = [text, detail.trim()].filter((t) => t.length > 0).join('\n')
  if (/ENOENT/.test(text)) {
    return new LlmError('bad_request', `Antigravity: the agy executable was not found. Install the Antigravity CLI for the user the brain runs as and sign in with agy login, or name it in AIPLAYER_ANTIGRAVITY_PATH (${shown})`)
  }
  // The plan's quota: trying again within minutes does nothing.
  return new LlmError(kind, `Antigravity: ${shown}`, QUOTA_RE.test(text) ? { retryable: false } : {})
}

type Child = ChildProcessWithoutNullStreams
export type SpawnFn = (command: string, args: string[], options: { cwd: string; env: Record<string, string | undefined> }) => Child

/** An Antigravity session: running, waiting for a tool's result, or resting between turns. */
interface Session {
  /** What must be the same for a later request to go on in this session: model, system prompt, tools. */
  key: string
  id: string
  dir: string
  child: Child
  calls: Calls
  stderr: string[]
  /** The model's words since the last reply. */
  text: string
  /** Cumulative tokens seen across the session's stream events, and how much of that was already reported. */
  seen: Usage
  reported: Usage
  /** Input tokens reported by the current reply's `agent_response` step alone, for context-size calibration. */
  stepInputTokens?: number
  /** Calls of the brain's tools the session's output has shown, and how many of them were handed to the brain. */
  shown: number
  taken: number
  /** Tool calls handed to the brain since the latest user_input or agent_response step. */
  callsInStep: number
  /** The ends of turns the session has reported and that were not read yet. */
  results: Record<string, unknown>[]
  /** Why the process is gone, once it is. */
  gone?: string
  closed: boolean
  close: () => void
  /** Wakes whoever reads the session. */
  changed: () => void
  /** The conversation as the session has it, through the model's last message: one JSON text per message. */
  sent: string[]
  /** State for callers that fold `sameStep` tool calls into a single assistant + user message pair. */
  folded?: { prefix: readonly string[]; assistant: AssistantMessage; seenIds: Set<string>; afterSent: number }
  /** The id of the tool call the session waits on; none when it rests. */
  waitsOn: string[]
  idle?: ReturnType<typeof setTimeout>
  /** Takes back what was set up for the wait. */
  release?: () => void
}

/** Every session that has a process, so that none outlives the brain. */
const live = new Set<() => void>()
process.once('exit', () => {
  for (const close of [...live]) close()
})

const noUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 })

function readUsage(raw: unknown): Usage | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const u = raw as Record<string, unknown>
  if (typeof u.input_tokens !== 'number' && typeof u.output_tokens !== 'number' && typeof u.cache_read_tokens !== 'number') return undefined
  const read = asNumber(u.cache_read_tokens)
  // Antigravity counts what was read from the cache apart from input_tokens in both step_update and result.
  return {
    inputTokens: asNumber(u.input_tokens) + read,
    outputTokens: asNumber(u.output_tokens),
    cacheReadTokens: read,
  }
}

function takeUsage(session: Session, endedTurn: boolean): Usage {
  const inputTokens = Math.max(0, session.seen.inputTokens - session.reported.inputTokens)
  const outputTokens = Math.max(0, session.seen.outputTokens - session.reported.outputTokens)
  const cacheReadTokens = Math.max(0, (session.seen.cacheReadTokens ?? 0) - (session.reported.cacheReadTokens ?? 0))
  session.reported = { ...session.seen }
  const stepInput = session.stepInputTokens
  delete session.stepInputTokens
  // Reconciled result.usage at turn end can include silent tool steps from earlier in the turn: keep single-request
  // context calibration tied to this step's own agent_response usage when the two differ.
  const contextInputTokens =
    stepInput !== undefined && stepInput !== inputTokens ? stepInput : endedTurn && stepInput === undefined && inputTokens > 0 ? 0 : undefined
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    ...(contextInputTokens !== undefined ? { contextInputTokens } : {}),
  }
}

/** One line of a session's output. */
function take(session: Session, event: Record<string, unknown>): void {
  if (event.event === 'result') {
    const res = (event.result ?? {}) as Record<string, unknown>
    const total = readUsage(res.usage)
    if (total) {
      session.seen.inputTokens = Math.max(session.seen.inputTokens, total.inputTokens)
      session.seen.outputTokens = Math.max(session.seen.outputTokens, total.outputTokens)
      session.seen.cacheReadTokens = Math.max(session.seen.cacheReadTokens ?? 0, total.cacheReadTokens ?? 0)
    }
    session.results.push(res)
    return
  }
  if (event.event !== 'step_update') return
  const step = (event.step_update ?? {}) as Record<string, unknown>
  if (step.step_type === 'user_input' || step.step_type === 'agent_response') session.callsInStep = 0
  if (step.step_type === 'agent_response') session.text += asText(step.text_delta)
  if (step.step_type === 'tool' && step.state === 'ACTIVE' && asText(step.tool_name).startsWith(TOOL_PREFIX)) session.shown++
  if (step.state === 'DONE') {
    const u = readUsage(step.usage)
    if (u) {
      session.seen.inputTokens += u.inputTokens
      session.seen.outputTokens += u.outputTokens
      session.seen.cacheReadTokens = (session.seen.cacheReadTokens ?? 0) + (u.cacheReadTokens ?? 0)
      if (step.step_type === 'agent_response' && u.inputTokens > 0) session.stepInputTokens = u.inputTokens
    }
  }
}

/** Waits until the session changes, or for `ms` at most. */
function change(session: Session, ms?: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = ms === undefined ? undefined : setTimeout(resolve, ms)
    const before = session.changed
    session.changed = () => {
      clearTimeout(timer)
      session.changed = before
      before()
      resolve()
    }
  })
}

type Reply = { call: Arrival } | { end: true }

/** Reads the session up to the model's next tool call or the end of its turn. */
async function readReply(session: Session): Promise<Reply> {
  for (;;) {
    const call = session.calls.arrived[0]
    if (call) {
      // The call came over HTTP and the model's words before it come on stdout: let the output reach the call.
      const until = Date.now() + OUTPUT_LAG_MS
      while (session.shown <= session.taken && !session.gone && Date.now() < until) await change(session, until - Date.now())
      session.calls.arrived.shift()
      session.taken++
      session.shown = Math.max(session.shown, session.taken)
      return { call }
    }
    const result = session.results.shift()
    if (result) {
      if (result.status !== 'SUCCESS') throw classifyAntigravityError(asText(result.error) || `the turn ended as ${asText(result.status) || 'unknown'}`, session.stderr.slice(-3).join('\n'))
      if (session.text.trim().length === 0) session.text = asText(result.response)
      return { end: true }
    }
    if (session.gone !== undefined) throw classifyAntigravityError(session.gone, session.stderr.slice(-3).join('\n'))
    await change(session)
  }
}

/** A user message as the text a session is given. */
function plainText(m: UserMessage): string {
  const lines = m.content.flatMap((p) => (p.type === 'text' ? [p.text] : p.type === 'image' ? [pictureLine(p.image)] : []))
  return lines.length > 0 ? lines.join('\n') : '(continue)'
}

/** The first message of a fresh session: the conversation so far, as text. */
export function promptText(messages: readonly Message[]): string {
  return promptContent(messages, TOOL_PREFIX)
    .content.flatMap((block) => (block.type === 'text' ? [asText(block.text)] : []))
    .join('\n\n')
}

function createAntigravityClient(config: ProviderConfig, deps: AdapterDeps): LlmClient {
  const run: SpawnFn = deps.antigravitySpawn ?? ((command, args, options) => spawn(command, args, { ...options, stdio: 'pipe' }))
  const host = new ToolHost()
  /** Sessions waiting for the brain to bring a tool's result, or resting between turns. */
  const waiting: Session[] = []

  const closeSession = (session: Session): void => {
    if (session.closed) return
    session.closed = true
    live.delete(session.close)
    session.gone ??= 'the session was closed'
    clearTimeout(session.idle)
    session.release?.()
    session.calls.close()
    host.close(session.id)
    session.child?.stdin.destroy()
    session.child?.kill()
    if (session.dir) rmSync(session.dir, { recursive: true, force: true })
    session.changed()
  }

  const say = (session: Session, text: string): void => {
    session.callsInStep = 0
    session.child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: text } })}\n`)
  }

  const start = async (req: GenerateRequest, key: string): Promise<Session> => {
    const id = randomUUID()
    const wantsTools = req.tools.length > 0
    const session = { key, id, stderr: [], text: '', seen: noUsage(), reported: noUsage(), shown: 0, taken: 0, callsInStep: 0, results: [], closed: false, changed: () => {}, sent: [], waitsOn: [] } as unknown as Session
    session.calls = new Calls(() => session.changed())
    session.close = () => closeSession(session)
    const url = wantsTools ? await host.open(id, { tools: req.tools, calls: session.calls }) : undefined
    // The note goes in whenever there are tools, replay or not, so the system prompt stays the same through a turn.
    const system = wantsTools ? [req.system, REPLAY_NOTE].filter((s) => s.trim().length > 0).join('\n\n') : req.system
    session.dir = writeWorkspace(system, req.tools, url ? { url, token: host.token } : undefined)
    const child = run(await neededExecutable(deps), sessionArgs(config.model, session.dir), { cwd: session.dir, env: childEnv() })
    session.child = child
    live.add(session.close)
    const leave = (why: string) => {
      session.gone ??= why
      session.changed()
    }
    child.on('error', (e) => leave(errorText(e)))
    child.on('exit', (code, signal) => leave(`agy ended before the model finished its reply (${signal ?? `exit ${code}`})`))
    child.stdin.on('error', () => {})
    createInterface({ input: child.stderr }).on('line', (line) => {
      session.stderr.push(line)
      if (session.stderr.length > 20) session.stderr.shift()
    })
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        take(session, JSON.parse(line) as Record<string, unknown>)
      } catch {
        return
      }
      session.changed()
    })
    say(session, promptText(req.messages))
    return session
  }

  /**
   * The session this request goes on from: a waiting one, if the request is its conversation plus the result it
   * waits for (either unfolded or folded into the current step's assistant/user message pair), or a resting one, if
   * the request is its conversation plus one user message without tool results.
   */
  const resume = (key: string, wire: readonly string[], last: Message | undefined): { session: Session; folded: boolean } | undefined => {
    if (last?.role !== 'user') return undefined
    const results = new Set(last.content.flatMap((p) => (p.type === 'tool_result' ? [p.toolCallId] : [])))
    for (let at = 0; at < waiting.length; at++) {
      const s = waiting[at]!
      if (s.key !== key) continue
      const unfoldedMatch =
        s.sent.length === wire.length - 1 &&
        s.waitsOn.length === results.size &&
        s.waitsOn.every((id) => results.has(id)) &&
        s.sent.every((text, n) => text === wire[n])
      const foldedMatch =
        !unfoldedMatch &&
        s.folded !== undefined &&
        s.waitsOn.length > 0 &&
        wire.length === s.folded.prefix.length + 2 &&
        wire[s.folded.prefix.length] === JSON.stringify(s.folded.assistant) &&
        results.size === s.folded.seenIds.size + s.waitsOn.length &&
        s.waitsOn.every((id) => results.has(id)) &&
        [...s.folded.seenIds].every((id) => results.has(id)) &&
        s.folded.prefix.every((text, n) => text === wire[n])
      if (unfoldedMatch || foldedMatch) {
        waiting.splice(at, 1)
        clearTimeout(s.idle)
        s.release?.()
        return { session: s, folded: foldedMatch }
      }
    }
    return undefined
  }

  /**
   * Keeps the session until the brain comes back to it or it has been kept too long. One that waits for a tool's
   * result (`turn` given) is also given up when its turn is stopped.
   */
  const wait = (session: Session, turn: AbortSignal | undefined): void => {
    const drop = () => {
      const at = waiting.indexOf(session)
      if (at >= 0) waiting.splice(at, 1)
      closeSession(session)
    }
    session.idle = setTimeout(drop, session.waitsOn.length > 0 ? WAITING_MS : RESTING_MS)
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
    mayContinueStep: true,
    async generate(req: GenerateRequest): Promise<GenerateResult> {
      const timeoutMs = requestTimeoutMs(config.timeoutMs, req.minTimeoutMs)
      const normalized = normalizeMessages(req.messages, { keepOpaque: () => false })
      const wire = normalized.map((m) => JSON.stringify(m))
      const key = JSON.stringify([config.model, req.system, req.tools])

      const resumed = resume(key, wire, normalized.at(-1))
      let session = resumed?.session
      // Any other session that began as this conversation did has been left behind by it. So has one that rests
      // for a lasting conversation with the same prompt and tools: that is this one, before the brain rewrote its start.
      for (let n = waiting.length - 1; n >= 0; n--) {
        const other = waiting[n]!
        if (other.key === key && (other.sent[0] === wire[0] || (req.lasting === true && other.waitsOn.length === 0))) closeSession(waiting.splice(n, 1)[0]!)
      }

      let timedOut = false
      let stopped = false
      const stop = () => {
        stopped = true
        if (session) closeSession(session)
      }
      const timer = setTimeout(() => {
        timedOut = true
        stop()
      }, timeoutMs)
      req.signal?.addEventListener('abort', stop, { once: true })
      let kept = false
      try {
        if (req.signal?.aborted) throw new LlmError('aborted', 'the call was stopped')
        if (session) {
          const last = normalized.at(-1) as UserMessage
          const after = last.content.filter((p) => p.type !== 'tool_result')
          const newAfter = resumed?.folded && session.folded ? after.slice(session.folded.afterSent) : after
          if (!resumed?.folded && session.folded && session.folded.seenIds.size > 0) delete session.folded
          session.text = ''
          delete session.stepInputTokens
          if (session.waitsOn.length === 0) say(session, plainText(last))
          const wanted = new Set(session.waitsOn)
          for (const p of last.content) {
            if (p.type === 'tool_result' && wanted.has(p.toolCallId)) session.calls.bring(p.toolCallId, toolAnswer(p, newAfter))
          }
          if (session.folded && wanted.size > 0) {
            for (const id of wanted) session.folded.seenIds.add(id)
            session.folded.afterSent = after.length
          }
        } else {
          session = await start(req, key)
          if (stopped) closeSession(session)
        }
        const reply = await readReply(session)
        const content: AssistantPart[] = []
        const text = ownWords(session.text).trim()
        if (text.length > 0) content.push({ type: 'text', text })
        if ('call' in reply) content.push(toolCall(reply.call.id, reply.call.name, reply.call.json))
        const usage = takeUsage(session, 'end' in reply)
        let sameStep = false
        if ('call' in reply) {
          if (usage.inputTokens > 0 || usage.outputTokens > 0 || text.length > 0) session.callsInStep = 0
          sameStep = ++session.callsInStep > 1
        } else {
          session.callsInStep = 0
        }
        const result: GenerateResult = {
          message: { role: 'assistant', content },
          stopReason: 'call' in reply ? 'tool_use' : 'end',
          usage,
          model: config.model,
          ...(sameStep ? { sameStep: true } : {}),
        }
        const told = normalizeMessages([result.message], { keepOpaque: () => false })[0]
        if (told && !stopped && session.gone === undefined && ('call' in reply || req.lasting)) {
          session.sent = [...wire, JSON.stringify(told)]
          session.waitsOn = 'call' in reply ? [reply.call.id] : []
          if ('call' in reply) {
            if (sameStep && session.folded) {
              const merged = normalizeMessages([session.folded.assistant, told], { keepOpaque: () => false })[0]
              if (merged?.role === 'assistant') session.folded.assistant = merged
            } else {
              session.folded = { prefix: wire, assistant: told as AssistantMessage, seenIds: new Set(), afterSent: 0 }
            }
          } else {
            delete session.folded
          }
          wait(session, 'call' in reply ? req.signal : undefined)
          kept = true
        }
        return result
      } catch (e) {
        if (timedOut) throw new LlmError('timeout', `Antigravity did not finish within ${Math.round(timeoutMs / 1000)} s`)
        if (req.signal?.aborted) throw new LlmError('aborted', 'the call was stopped')
        if (e instanceof LlmError) throw e
        throw classifyAntigravityError(errorText(e), (session?.stderr ?? []).slice(-3).join('\n'))
      } finally {
        clearTimeout(timer)
        req.signal?.removeEventListener('abort', stop)
        if (session && !kept) closeSession(session)
      }
    },
  }
}

/** The models `agy models` prints: a name, a tab, a label. */
export function parseModels(output: string): RemoteModel[] {
  return output.split('\n').flatMap((line) => {
    const [id, label] = line.split('\t').map((part) => part.trim())
    return id && label && !/\s/.test(id) ? [{ id, label }] : []
  })
}

/** The models this login can use, as Antigravity lists them. */
async function listAntigravityModels(_config: ProviderConfig, deps: AdapterDeps & { signal?: AbortSignal }): Promise<RemoteModel[]> {
  const run: SpawnFn = deps.antigravitySpawn ?? ((command, args, options) => spawn(command, args, { ...options, stdio: 'pipe' }))
  const child = run(await neededExecutable(deps), ['models'], { cwd: tmpdir(), env: childEnv() })
  const out: string[] = []
  const err: string[] = []
  child.stdout.on('data', (chunk: Buffer) => out.push(chunk.toString('utf8')))
  child.stderr.on('data', (chunk: Buffer) => err.push(chunk.toString('utf8')))
  child.stdin.end()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    child.kill()
  }, LIST_MODELS_TIMEOUT_MS)
  const onAbort = () => child.kill()
  deps.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('error', reject)
      child.on('close', resolve)
    })
    if (timedOut) throw new LlmError('timeout', 'Antigravity did not list its models in time')
    const models = parseModels(out.join(''))
    if (code !== 0 || models.length === 0) throw classifyAntigravityError(err.join('').trim() || out.join('').trim() || `agy models ended with exit ${code}`)
    return models
  } catch (e) {
    if (e instanceof LlmError) throw e
    throw classifyAntigravityError(errorText(e))
  } finally {
    clearTimeout(timer)
    deps.signal?.removeEventListener('abort', onAbort)
  }
}

export const antigravity: Adapter = {
  label: N_('Antigravity (Google AI plan, no API key)'),
  baseUrlExample: '',
  local: {
    name: 'Antigravity',
    signIn: N_('The Google AI plan of the Antigravity CLI on this machine'),
    hint: N_(
      'No URL or key needed: the brain calls the model through the Antigravity CLI on this machine, using the Google AI plan that the system user running the brain is signed in with (you can sign in below; where the CLI is missing the brain fetches it first). Pictures are not passed to the model.',
    ),
    account: ANTIGRAVITY_KIND,
  },
  ignoresExtraBody: true,
  options: [],
  create: createAntigravityClient,
  listModels: listAntigravityModels,
}
