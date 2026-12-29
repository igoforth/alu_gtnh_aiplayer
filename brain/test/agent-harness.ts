// The setup for agent tests: a fake bridge (answering by method name in memory), a fake model that answers by script,
// real stores and tools.
// Only two outside boundaries are cut off here: the game (Requester) and the model (LlmClient).
//
// One player, two lines (docs/TALK_WORK.md): h.agent is the entry to both lines together, and events are divided by
// the real rules: what players say goes to the talk line,
// tasks, routines and the body's events to the work line. Each line has a fake model of its own: h.llm is the work
// line's (most tests are about how it operates the body),
// h.talk the talk line's. A fake model whose script is used up answers with empty text, so without a script the talk
// line stays silent and hands over nothing, whatever it hears.
// Tests that only want the work line to do something use told(...): a job handed over by the talk line (with the
// owner's original words attached).

import path from 'node:path'
import type { AgentSettings, AgentTiming, PersistedAgentState } from '../src/agent/agent.ts'
import type { AgentEvent, SaidEvent } from '../src/agent/events.ts'
import { Lines } from '../src/agent/lines.ts'
import { parseLinkState } from '../src/agent/lines.ts'
import type { LinkState } from '../src/agent/lines.ts'
import type { RoutineLimits } from '../src/agent/routine.ts'
import { RunLogStore } from '../src/agent/run-log.ts'
import type { DesignWorkspace } from '../src/design/index.ts'
import type { PlannerWorkspace } from '../src/planner/workspace.ts'
import type { FirstPersonRenderer } from '../src/vision/renderer.ts'
import type { PackData } from '../src/packdata/index.ts'
import { BridgeApi } from '../src/bridge/api.ts'
import type { Requester } from '../src/bridge/api.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import type { BridgeErrorCode } from '../src/bridge/protocol.ts'
import { LlmError } from '../src/llm/index.ts'
import type { AssistantPart, GenerateRequest, GenerateResult, LlmClient, Message } from '../src/llm/index.ts'
import type { SquadStore } from '../src/store/squad.ts'
import { ActivityLog } from '../src/store/activity-log.ts'
import type { ActivityEntry } from '../src/store/activity-log.ts'
import { ChatLog } from '../src/store/chat-log.ts'
import type { FeedbackStore } from '../src/store/feedback.ts'
import { HelperStore } from '../src/store/helpers.ts'
import { HistoryStore, TurnIds } from '../src/store/history.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { MethodStore } from '../src/store/methods.ts'
import { TodoStore } from '../src/store/todo.ts'
import type { LineName } from '../src/tools/index.ts'
import { sleep, testEnd, tmpDir, waitFor } from './helpers.ts'

type Json = Record<string, unknown>

/** The default manuals shipped with the code (brain/manuals). */
export const DEFAULT_MANUALS_DIR = path.resolve(import.meta.dirname, '../manuals')

/** The fake game side: records the requests it receives and returns fixed answers by method name. */
export class FakeGame implements Requester {
  readonly calls: { method: string; params: Json }[] = []
  connected = true
  online = true
  private nextTask = 1
  readonly handlers: Record<string, (params: Json) => unknown> = {
    'bot.status': () =>
      this.online
        ? {
            name: 'Alu',
            online: true,
            dim: 0,
            pos: { x: 10.5, y: 64, z: -3.5 },
            block: { x: 10, y: 64, z: -4 },
            health: 20,
            maxHealth: 20,
            food: 20,
            inventory: [{ slot: 0, id: 'minecraft:dirt', meta: 0, count: 64, name: 'Dirt' }],
            freeSlots: 35,
            task: null,
            queue: [],
          }
        : { name: 'Alu', online: false },
    'server.info': () => ({ dayTime: 1000, isDay: true, raining: false, players: [{ name: 'Steve', dim: 0, pos: { x: 12, y: 64, z: 3 } }] }),
    'bot.chat': () => ({}),
    'bot.command': () => ({ output: [] }),
    // As with the real mod: the task in the response is always queued, and params include type
    'task.start': (p) => {
      const spec = p.task as Json
      return { task: { id: `t${this.nextTask++}`, type: spec.type, state: 'queued', params: spec }, replaced: [] }
    },
    'task.cancel': () => ({ canceled: 0, ids: [] }),
    'task.list': () => ({ active: null, queue: [], recent: [] }),
  }

  async request(method: string, params: Json = {}): Promise<unknown> {
    if (!this.connected) throw new BridgeError('disconnected', 'bridge is not connected to the game server')
    this.calls.push({ method, params })
    const handler = this.handlers[method]
    if (!handler) throw new BridgeError('unknown_method', `fake game has no ${method}`)
    return handler(params)
  }

  callsOf(method: string): Json[] {
    return this.calls.filter((c) => c.method === method).map((c) => c.params)
  }

  /** Has the body refuse a method with this error. */
  refuse(method: string, code: BridgeErrorCode, message: string): void {
    this.handlers[method] = () => {
      throw new BridgeError(code, message)
    }
  }

  /** The tasks given to the body, without how they were queued. */
  get tasks(): Json[] {
    return this.callsOf('task.start').map((p) => p.task as Json)
  }

  /** Has task.list tell of these ended tasks only, newest first. */
  ended(...recent: Json[]): void {
    this.handlers['task.list'] = () => ({ active: null, queue: [], recent })
  }

  /** What the bot has said in public chat. */
  get said(): string[] {
    return this.callsOf('bot.chat').map((p) => String(p.message))
  }
}

export type Scripted = GenerateResult | Error | ((req: GenerateRequest) => GenerateResult | Error | Promise<GenerateResult>)

let callSeq = 1

export function reply(text: string, calls: { name: string; input?: unknown; id?: string }[] = [], extra: Partial<GenerateResult> = {}): GenerateResult {
  const content: AssistantPart[] = []
  if (text.length > 0) content.push({ type: 'text', text })
  for (const c of calls) content.push({ type: 'tool_call', id: c.id ?? `call_${callSeq++}`, name: c.name, input: c.input ?? {} })
  return {
    message: { role: 'assistant', content },
    stopReason: calls.length > 0 ? 'tool_use' : 'end',
    usage: { inputTokens: 1000, outputTokens: 50 },
    model: 'scripted',
    ...extra,
  }
}

/**
 * The talk line says something in public chat (say), possibly calling other tools in the same step. Text it writes
 * without calling a tool doesn't reach the game.
 */
export function says(text: string, calls: { name: string; input?: unknown; id?: string }[] = [], extra: Partial<GenerateResult> = {}): GenerateResult {
  return reply('', [{ name: 'say', input: { text } }, ...calls], extra)
}

/**
 * A fake model that answers by script. Once the script is used up it always answers with empty text (ending the
 * turn); when auto is given, that answers instead by the content of the request
 * (for scenarios where the lines go back and forth in an order that can't be fixed: look at what it saw in this step
 * and decide what to answer).
 */
export class ScriptedLlm implements LlmClient {
  readonly requests: GenerateRequest[] = []
  readonly script: Scripted[] = []
  /** Stands for a model API that loads deferred tool definitions itself: requests then carry deferredTools. */
  loadsFoundTools = false
  /** Stands for an adapter (Antigravity) that delivers parallel tool calls one at a time via `sameStep: true`. */
  mayContinueStep = false
  /**
   * How to answer once the script is used up. seen is all text newly seen in this step (the text and tool results in
   * the last user message).
   */
  auto: ((seen: string, req: GenerateRequest) => GenerateResult | undefined) | undefined
  /** The largest number of generate calls in flight at the same time. */
  maxConcurrent = 0
  private inFlight = 0

  enqueue(...items: Scripted[]): this {
    this.script.push(...items)
    return this
  }

  async generate(req: GenerateRequest): Promise<GenerateResult> {
    // Keep a snapshot: the agent goes on appending messages to the same array
    this.requests.push({ ...req, messages: structuredClone(req.messages) })
    this.inFlight++
    this.maxConcurrent = Math.max(this.maxConcurrent, this.inFlight)
    try {
      const next = this.script.shift()
      const out = typeof next === 'function' ? await next(req) : next
      if (out instanceof Error) throw out
      return out ?? this.auto?.(this.lastUserText(this.requests.length - 1), req) ?? reply('')
    } finally {
      this.inFlight--
    }
  }

  /** Waits until the model was called this many times (or more: a later event may already have woken it again). */
  asked(times: number, timeoutMs?: number): Promise<unknown> {
    return waitFor(`model call ${times}`, () => this.requests.length >= times, timeoutMs)
  }

  /** Nothing asks the model again: after a moment it still was called exactly this many times. */
  async staysAt(times: number, afterMs = 30, why = ''): Promise<void> {
    await sleep(afterMs)
    if (this.requests.length !== times) throw new Error(`the model was called ${this.requests.length} times instead of ${times}${why && `: ${why}`}`)
  }

  /** All text of the last user message in the n-th request (counted from 0). */
  lastUserText(n: number): string {
    const messages = this.requests[n]?.messages ?? []
    const last = messages[messages.length - 1]
    if (!last || last.role !== 'user') return ''
    return last.content.map((p) => (p.type === 'text' ? p.text : p.type === 'image' ? `[image: ${p.image.label}]` : p.content)).join('\n')
  }

  /** The result of a tool call as the n-th request ends with it (without callId, the first one there). */
  toolResult(n: number, callId?: string): { content: string; isError: boolean } {
    return toolResultIn(this.requests[n]?.messages ?? [], callId)
  }
}

/** The result of a tool call in the last of these messages (without callId, the first one there). */
export function toolResultIn(messages: readonly Message[], callId?: string): { content: string; isError: boolean } {
  const part = messages.at(-1)?.content.find((p) => p.type === 'tool_result' && (callId === undefined || p.toolCallId === callId))
  if (part?.type !== 'tool_result') throw new Error(`no result for ${callId ?? 'any tool call'}`)
  return { content: part.content, isError: part.isError === true }
}

/**
 * A model call that is "thinking": it doesn't return before the test lets it go (answer), and it fails with aborted
 * when it is interrupted, like the real model client. asked resolves once the model was asked. Without its own result
 * answer gives then.
 */
export function held(then: GenerateResult = reply('')): { script: (req: GenerateRequest) => Promise<GenerateResult>; asked: Promise<void>; started(): boolean; aborted(): boolean; answer(r?: GenerateResult): void } {
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<GenerateResult>()
  let state: 'waiting' | 'started' | 'aborted' = 'waiting'
  return {
    script: (req) => {
      state = 'started'
      asked.resolve()
      const abort = (): void => {
        state = 'aborted'
        answer.reject(new LlmError('aborted', 'stopped'))
      }
      if (req.signal?.aborted) abort()
      req.signal?.addEventListener('abort', abort, { once: true })
      return answer.promise
    },
    asked: asked.promise,
    started: () => state !== 'waiting',
    aborted: () => state === 'aborted',
    answer: (r = then) => answer.resolve(r),
  }
}

export function llmDown(kind: 'server' | 'auth' | 'context_length' = 'server'): LlmError {
  return new LlmError(kind, `scripted ${kind} failure`, { status: kind === 'auth' ? 401 : kind === 'server' ? 500 : 400 })
}

export const BASE_SETTINGS: AgentSettings = {
  botName: 'Alu',
  aliases: ['Aru'],
  owners: [],
  persona: '',
  wakeMode: 'mention',
  conversationWindowSec: 60,
  maxSteps: 16,
  dailyTokenLimit: 0,
  historyTokenThreshold: 24_000,
  toolResultMaxChars: 6000,
}

export interface AgentHarness {
  /**
   * The entry to both lines together: events go in here and are divided between the talk line and the work line by
   * the real rules.
   */
  agent: Lines
  game: FakeGame
  /** The work line's fake model. */
  llm: ScriptedLlm
  /** The talk line's fake model. */
  talk: ScriptedLlm
  /** The helpers' own fake model (only with helperModel: true; without it helpers use the talk line's talk). */
  helper: ScriptedLlm | undefined
  /** What helpers keep on disk (helpers-state.json and helpers/ in the temporary directory). */
  helperStore: HelperStore
  /** How many steps each helper has at most (a change applies from the next one sent off). */
  helperSteps: { value: number }
  /**
   * Whether the body is offline automatically right now (presence's awayIdle): if so, when a real person joins, the
   * talk line is woken only once it is online.
   */
  away: { value: boolean }
  /** The work line's history. */
  history: HistoryStore
  /** The talk line's history. */
  talkHistory: HistoryStore
  memory: MemoryStore
  /** The base methods (methods.json in the temporary directory). */
  methods: MethodStore
  /** The todo list (todo.json in the temporary directory). */
  todo: TodoStore
  /** The default manuals are those shipped with the code; the owner's go into this test's temporary directory. */
  manuals: ManualStore
  log: ActivityLog
  /** Recent chat (with where people stood and what they pointed at). */
  chatLog: ChatLog
  /** The full record of each run of a program it wrote (logs/runs/ in the temporary directory). */
  runLogs: RunLogStore
  /** The work line's settings (name, owners and the like are the same for both lines). */
  settings: AgentSettings
  /** The talk line's settings. */
  talkSettings: AgentSettings
  reminders: { dueAt: number; note: string; line?: 'talk' | 'work' }[]
  /** The work line's state on disk. */
  persisted: { state: PersistedAgentState | undefined }
  /** The talk line's state on disk, and what is pending between the two lines. */
  talkPersisted: { state: PersistedAgentState | undefined }
  links: { state: LinkState | undefined }
  usedTokens: { value: number }
  dir: string
  /** Hands over these events and waits until both lines are idle again. */
  settle(...events: AgentEvent[]): Promise<void>
  /** settle, and then everything the work line's model was shown last. */
  workSees(...events: AgentEvent[]): Promise<string>
  /**
   * What happens while the model's own get_status of the next turn runs (the first bot.status of a turn is the state
   * snapshot it starts with). Asked for once.
   */
  whileCheckingStatus(act: () => unknown): void
  /**
   * Builds another agent from the same data on disk, the same fake game and the same fake models (simulating a
   * process restart).
   */
  restart(overrides?: MakeAgentOptions): AgentHarness
}

export interface MakeAgentOptions {
  /** Settings for both lines. */
  settings?: Partial<AgentSettings>
  /** Settings for the talk line only (its own step limit and compaction threshold). */
  talkSettings?: Partial<AgentSettings>
  timing?: Partial<AgentTiming>
  /**
   * How large the record of a program run may grow before only the beginning of results is kept (20 MiB by default).
   */
  runLogFullTextBytes?: number
  /** Neither line has a model, or just one of them has none. */
  noModel?: boolean | LineName
  dir?: string
  persisted?: { state: PersistedAgentState | undefined }
  talkPersisted?: { state: PersistedAgentState | undefined }
  links?: { state: LinkState | undefined }
  game?: FakeGame
  llm?: ScriptedLlm
  talk?: ScriptedLlm
  /** Gives helpers a fake model of their own (true makes a new one); without it helpers use the talk line's. */
  helper?: ScriptedLlm | true
  /** How many steps each helper has at most (the settings' default when absent). */
  helperSteps?: number
  /** How long the talk line's ask waits for what its helper hands back (ASK_WAIT_MS when absent). */
  askWaitMs?: number
  /**
   * When a real person joins while the body is offline automatically, how long to wait for it to come online
   * (JOIN_SPAWN_WAIT_MS when absent).
   */
  joinSpawnWaitMs?: number
  /**
   * The feedback book. When given, the model can use report_problem, and the versions reported are brain-under-test /
   * mod-under-test.
   */
  feedback?: FeedbackStore
  /** Whether the current model can see images (the switch on the model). It can't by default. */
  vision?: boolean
  /** Where images from tool results are saved (the panel's conversation log fetches them from here). */
  pictures?: { save(png: Buffer): string }
  /** The sandbox that runs programs, and drafts (run_program, routines and the like exist only when given). */
  design?: DesignWorkspace
  planner?: PlannerWorkspace
  firstPerson?: Pick<FirstPersonRenderer, 'render'>
  /** Limits of routines (made smaller in tests). */
  routineLimits?: Partial<RoutineLimits>
  /** Local packdata (item table, recipe book, …). */
  packdata?: PackData
  /** This start is an upgrade from old data with a single line. */
  migrated?: boolean
  /** The last session was in another world (both lines are told once). */
  worldChange?: import('../src/store/world.ts').WorldChange | undefined
  worldChangeTold?: ((line: LineName) => void) | undefined
  /** The brain's clock (the real one when absent). */
  now?: () => number
  /** The squad the bot is in (store/squad.ts). */
  squad?: SquadStore
  /** What the helpers' model settings say about its context window (agent/window.ts). */
  helperWindow?: { contextWindow?: number; maxOutputTokens?: number }
}

export function makeAgent(opts: MakeAgentOptions = {}): AgentHarness {
  const tmp = opts.dir ? { dir: opts.dir } : tmpDir()
  const settings: AgentSettings = { ...BASE_SETTINGS, ...(opts.settings ?? {}) }
  const talkSettings: AgentSettings = { ...settings, ...(opts.talkSettings ?? {}) }
  const game = opts.game ?? new FakeGame()
  const llm = opts.llm ?? new ScriptedLlm()
  const talk = opts.talk ?? new ScriptedLlm()
  const helper = opts.helper === true ? new ScriptedLlm() : opts.helper
  const helperStore = new HelperStore(tmp.dir)
  const helperSteps = { value: opts.helperSteps ?? 40 }
  const away = { value: false }
  // As in main.ts: the work line keeps the original file name, the talk line has its own; both share the counter for
  // turn numbers
  const turnIds = new TurnIds()
  const history = new HistoryStore(tmp.dir, { ids: turnIds })
  const talkHistory = new HistoryStore(tmp.dir, { file: 'talk-history.json', ids: turnIds })
  const memory = new MemoryStore(tmp.dir, () => 4000)
  const methods = new MethodStore(tmp.dir)
  const todo = new TodoStore(tmp.dir)
  const manuals = new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals'))
  const log = new ActivityLog()
  const chatLog = new ChatLog(tmp.dir)
  const runLogs = new RunLogStore(tmp.dir, opts.runLogFullTextBytes !== undefined ? { fullTextBytes: opts.runLogFullTextBytes } : {})
  const reminders: { dueAt: number; note: string; line?: 'talk' | 'work' }[] = []
  const persisted = opts.persisted ?? { state: undefined }
  const talkPersisted = opts.talkPersisted ?? { state: undefined }
  const links = opts.links ?? { state: undefined }
  const usedTokens = { value: 0 }
  const timing: Partial<AgentTiming> = {
    debounceMs: 0,
    retryDelaysMs: [30],
    nonRetryableDelayMs: 30,
    humanRetryGapMs: 0,
    announceIntervalMs: 60_000,
    afterDeathDelayMs: 0,
    todoNudgeMs: 20,
    ...(opts.timing ?? {}),
  }
  const has = (line: LineName): boolean => opts.noModel !== true && opts.noModel !== line
  const agent = new Lines({
    settings: (line) => (line === 'talk' ? talkSettings : settings),
    models: {
      talk: { llm: () => (has('talk') ? talk : undefined), canSee: () => opts.vision === true },
      work: { llm: () => (has('work') ? llm : undefined), canSee: () => opts.vision === true },
      ...(helper ? { helper: { llm: () => helper, name: () => "the helpers' model", canSee: () => opts.vision === true, window: () => opts.helperWindow ?? {} } } : {}),
    },
    helperSteps: () => helperSteps.value,
    ...(opts.askWaitMs !== undefined ? { askWaitMs: () => opts.askWaitMs! } : {}),
    helperStore,
    awayIdle: () => away.value,
    ...(opts.joinSpawnWaitMs !== undefined ? { joinSpawnWaitMs: opts.joinSpawnWaitMs } : {}),
    bridge: new BridgeApi(game),
    memory,
    methods,
    todo,
    manuals,
    reminders: {
      add: (dueAt, note, line) => {
        reminders.push({ dueAt, note, ...(line !== undefined ? { line } : {}) })
        return { id: `r${reminders.length}`, dueAt }
      },
      list: () => reminders,
    },
    histories: { talk: talkHistory, work: history },
    log,
    chatLog,
    runLogs,
    todayTokens: () => usedTokens.value,
    persist: {
      work: { load: () => persisted.state, save: (s) => (persisted.state = structuredClone(s)) },
      talk: { load: () => talkPersisted.state, save: (s) => (talkPersisted.state = structuredClone(s)) },
      // Read back the way a start of the brain reads the file
      links: { load: () => parseLinkState(links.state), save: (s) => (links.state = structuredClone(s)) },
    },
    timing,
    ...(opts.feedback ? { feedback: opts.feedback, versions: () => ({ brain: 'brain-under-test', mod: 'mod-under-test' }) } : {}),
    ...(opts.pictures ? { pictures: opts.pictures } : {}),
    ...(opts.design ? { design: opts.design } : {}),
    ...(opts.planner ? { planner: opts.planner } : {}),
    ...(opts.firstPerson ? { firstPerson: opts.firstPerson } : {}),
    ...(opts.routineLimits ? { routineLimits: opts.routineLimits } : {}),
    ...(opts.packdata ? { packdata: opts.packdata } : {}),
    ...(opts.migrated ? { migrated: true } : {}),
    ...(opts.worldChange ? { worldChange: opts.worldChange, ...(opts.worldChangeTold ? { worldChangeTold: opts.worldChangeTold } : {}) } : {}),
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.squad ? { squad: opts.squad, squadPollMs: 10 } : {}),
  })
  agent.start()
  testEnd.register(() => agent.stop())
  const harness: AgentHarness = {
    agent,
    game,
    llm,
    talk,
    helper,
    helperStore,
    helperSteps,
    away,
    history,
    talkHistory,
    memory,
    methods,
    todo,
    manuals,
    log,
    chatLog,
    runLogs,
    settings,
    talkSettings,
    reminders,
    persisted,
    talkPersisted,
    links,
    usedTokens,
    dir: tmp.dir,
    settle: (...events) => {
      for (const event of events) agent.handleEvent(event)
      return agent.whenIdle()
    },
    workSees: async (...events) => {
      await harness.settle(...events)
      return llm.lastUserText(llm.requests.length - 1)
    },
    whileCheckingStatus: (act) => {
      const status = game.handlers['bot.status']!
      let asked = 0
      game.handlers['bot.status'] = async (p) => {
        if (++asked === 2) await act()
        return status(p)
      }
    },
    restart: (overrides = {}) => makeAgent({ ...opts, migrated: false, worldChange: undefined, ...overrides, dir: tmp.dir, persisted, talkPersisted, links, game, llm, talk, ...(helper ? { helper } : {}) }),
  }
  return harness
}

/**
 * Has the work line's model call a tool in a turn (the talk line hands it a job → it calls this tool → sees the
 * result → ends the turn), and returns the result it saw.
 * This is the agent's whole path: the tool list is given by the current model, the call goes through runTool, and the
 * result is cut by the "limit for a single tool result".
 */
export async function modelCalls(h: AgentHarness, name: string, input: unknown = {}, said = 'Alu get to work'): Promise<{ content: string; isError: boolean }> {
  return lineCalls(h, 'work', name, input, said)
}

/**
 * As above, with line deciding which line's model makes the call: the talk line is woken by a sentence from Steve,
 * the work line gets that sentence handed over by the talk line.
 */
export async function lineCalls(h: AgentHarness, line: LineName, name: string, input: unknown = {}, said = 'Alu get to work'): Promise<{ content: string; isError: boolean }> {
  const llm = line === 'talk' ? h.talk : h.llm
  const before = llm.requests.length
  llm.enqueue(reply('', [{ id: `c${line}${before}`, name, input }]), reply(''))
  h.agent.handleEvent(line === 'talk' ? chat('Steve', said) : told(said))
  await waitFor(`the ${line} model saw the result of ${name}`, () => llm.requests.length >= before + 2)
  await h.agent.whenIdle()
  return llm.toolResult(before + 1, `c${line}${before}`)
}

/**
 * Has a helper call a tool: the talk line's model puts a question to ask, the helper's model calls this tool, sees the
 * result and hands back. Returns the result the helper saw. Needs helpers with a model of their own
 * (makeAgent({ helper: true })).
 */
export async function helperCalls(h: AgentHarness, name: string, input: unknown = {}, said = 'Alu look this up'): Promise<{ content: string; isError: boolean }> {
  const llm = h.helper
  if (!llm) throw new Error('helperCalls needs makeAgent({ helper: true })')
  const before = llm.requests.length
  llm.enqueue(reply('', [{ id: `chelper${before}`, name, input }]), reply('Looked up.'))
  await lineCalls(h, 'talk', 'ask', { question: said }, said)
  return llm.toolResult(before + 1, `chelper${before}`)
}

/** Waits until this model was called so many times and both lines are idle; it must not have been called more often. */
export async function askedInAll(h: AgentHarness, llm: ScriptedLlm, times: number): Promise<void> {
  await llm.asked(times)
  await h.agent.whenIdle()
  if (llm.requests.length !== times) throw new Error(`the model was called ${llm.requests.length} times instead of ${times}`)
}

/** Exchanges between the two lines (kind: relay in the activity log), optionally of one type only. */
export function relays(h: AgentHarness, type?: NonNullable<ActivityEntry['relay']>['type']): ActivityEntry[] {
  return h.log.recent(0, 500).filter((e) => e.kind === 'relay' && (type === undefined || e.relay?.type === type))
}

/**
 * What the work line sent to the talk line (reports, questions, what it left at the end of a turn, trouble), in
 * order.
 */
export function sentToTalk(h: AgentHarness): string[] {
  return relays(h)
    .filter((e) => e.relay?.from === 'work')
    .map((e) => e.detail ?? e.text.replace(/^Work line → talk line \([^)]*\): /, ''))
}

/**
 * A job the talk line hands to the work line (the event the work line receives after tell_work_line). By default Steve's
 * original words are attached, which are this very text.
 * An empty array for said means "the talk line's own decision, nobody spoke".
 */
export function told(text: string, said: SaidEvent[] = [chat('Steve', text)], time = Date.now()): Extract<AgentEvent, { type: 'told' }> {
  return { type: 'told', time, text, said }
}

export function chat(player: string, message: string, time = Date.now()) {
  return { type: 'chat' as const, time, player, message, isBot: false }
}

export function taskEnded(id: string, state: 'done' | 'failed' | 'canceled', extra: Json = {}, time = Date.now()) {
  return { type: 'task_ended' as const, time, task: { id, type: 'flatten', state, finishedAt: time, ...extra } }
}

/**
 * Checks that tool calls and results in a list of messages come in pairs:
 * each assistant message with tool calls is directly followed by a user message with exactly the results of those
 * calls, and there are no extra results.
 */
export function assertToolPairs(messages: readonly Message[]): void {
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!
    if (m.role === 'assistant') {
      const ids = m.content.filter((p) => p.type === 'tool_call').map((p) => p.id)
      if (ids.length === 0) continue
      const next = messages[i + 1]
      if (!next || next.role !== 'user') throw new Error(`tool calls ${ids.join(',')} at message ${i} are not followed by a user message`)
      const got = next.content.filter((p) => p.type === 'tool_result').map((p) => p.toolCallId)
      if (JSON.stringify([...got].sort()) !== JSON.stringify([...ids].sort())) {
        throw new Error(`tool calls ${ids.join(',')} at message ${i} got results ${got.join(',')}`)
      }
    } else {
      const results = m.content.filter((p) => p.type === 'tool_result')
      if (results.length === 0) continue
      const prev = messages[i - 1]
      const ids = prev && prev.role === 'assistant' ? prev.content.filter((p) => p.type === 'tool_call').map((p) => p.id) : []
      for (const r of results) {
        if (!ids.includes(r.toolCallId)) throw new Error(`tool result ${r.toolCallId} at message ${i} has no matching call before it`)
      }
    }
  }
}
