// One player, two lines (docs/TALK_WORK.md): the talk line (talk) and the work line (work) are two Agents in one
// process, each with its own model, history, event queue and step limit, neither waiting for the other. This file
// does the following:
//   1. Distributes events: people speaking, panel commands and reminders → talk line; tasks, routines and the body's
//      affairs → work line; both are told about deaths, logins and logouts (the work line handles them, the talk line
//      gets a brief).
//   2. Connects the two lines: the talk line hands over jobs and messages (with what people said at the time attached
//      verbatim), sees what the work line is doing, and stops everything; the work line reports, asks, and leaves
//      words at the end of a turn. Each exchange is one entry of kind: relay in the activity log.
//   3. Looks like a single agent from outside (main, the panel): receiving bridge events, reconciling after a
//      handshake, status, stopping.
//   4. To-do list (store/todo.ts): when the work line has stopped (no task on the body, no routine, no answer it is
//      waiting for) and the list still has open items, it is called to go on with them; without progress this slows
//      down, but open items are never treated as paused by default.
//   5. Helpers the talk line sent off (agent/helpers.ts): what they hand back when they finish goes to the talk line;
//      the talk line's state lists those still thinking; while any is thinking there is no automatic logout.
//   6. A real person joining wakes the talk line once (whether to say hello is up to it): the same person joining
//      again within 10 minutes, another bot joining, or someone leaving is background only; when the body went
//      offline automatically and is being called back up, the join is handed to the talk line once it is online (so
//      that it can speak).
// There is only one of each shared thing: the body (bridge), memory, manuals, the feedback book, the design
// workspace, and the daily token limit (both lines together).

import type { BridgeApi } from '../bridge/api.ts'
import { worldLabel } from '../store/world.ts'
import type { WorldChange } from '../store/world.ts'
import { BridgeError } from '../bridge/protocol.ts'
import type { BridgeEvent, TaskList } from '../bridge/protocol.ts'
import type { DesignWorkspace } from '../design/index.ts'
import type { LlmClient } from '../llm/index.ts'
import type { PackData } from '../packdata/index.ts'
import type { PlannerWorkspace } from '../planner/workspace.ts'
import type { FirstPersonRenderer } from '../vision/renderer.ts'
import type { MemoryLine } from '../store/memory.ts'
import type { Doing, SquadStore } from '../store/squad.ts'
import type { ActivityLog } from '../store/activity-log.ts'
import type { ChatLog } from '../store/chat-log.ts'
import type { FeedbackStore } from '../store/feedback.ts'
import type { MethodAccess } from '../tools/methods.ts'
import type { TodoAccess } from '../tools/todo.ts'
import type { HistoryStore } from '../store/history.ts'
import type { HelperRecord, HelperStore } from '../store/helpers.ts'
import { N_, _, t } from '../i18n/agent.ts'
import { DEFAULT_LIMITS } from '../store/config.ts'
import { clip, formatTask } from '../tools/format.ts'
import { LINE_TOOLS, QuestProgressCache, SurroundingsCache, squadTools } from '../tools/index.ts'
import type { LineName, ManualAccess, MemoryAccess, ReminderAccess, WatcherAccess } from '../tools/index.ts'
import { Agent, DEFAULT_TIMING, newLineShared } from './agent.ts'
import type { AgentSettings, AgentState, AgentStatus, AgentTiming, CompactNowResult, LinePeek, LineShared, PersistedAgentState, TurnAt } from './agent.ts'
import type { ActiveWatcherSummary, PendingReminder } from './context.ts'
import { clauses, describeEvent, fromBridgeEvent, sentences, stepsText } from './events.ts'
import { Helpers } from './helpers.ts'
import type { HelperOverview } from './helpers.ts'
import type { AgentEvent, ReportsHeard, SaidEvent, WorkerNote } from './events.ts'
import { describeRoutine } from './routine.ts'
import type { RoutineLimits } from './routine.ts'
import type { RunLogStore } from './run-log.ts'
import { Squad } from './squad.ts'
import { errorText, firstLine, isRecord } from '../util.ts'

/** The model a line uses. */
export interface LineModel {
  /** The current model client; undefined when not configured. */
  llm(): LlmClient | undefined
  /** A name for people to read ("Official API / gpt-x"), recorded in every turn's log. */
  name?(): string | undefined
  /** Whether this model can see images. */
  canSee?(): boolean
  /** How many tokens this model's context holds and its output limit, when its settings say (agent/window.ts). */
  window?(): { contextWindow?: number | undefined; maxOutputTokens?: number | undefined }
}

/**
 * What is pending between the two lines: the answer the work line is waiting for, and the last message it sent. Saved
 * to disk, so it is still in the talk line's state after a restart.
 */
export interface LinkState {
  waiting?: { text: string; since: number }
  lastReport?: { type: WorkerNote; text: string; time: number }
  /**
   * When the work line was halted: from then on the to-do list doesn't wake it until it has finished a turn for
   * something that came after the halt. Saved, so it survives a restart.
   */
  haltedAt?: number
  /**
   * The talk line asked, with tell_worker, to be woken by every report of the job in hand ('all'). Absent: only
   * questions wake it. It lasts until the work line has stopped or is halted, or until a tell_worker says otherwise.
   * Saved, since the job carries on after a restart.
   */
  reports?: 'all'
}

/** The state between the lines as it was saved; whatever in it isn't usable is left out. */
export function parseLinkState(raw: unknown): LinkState {
  if (!isRecord(raw)) return {}
  const out: LinkState = {}
  if (isRecord(raw.waiting) && typeof raw.waiting.text === 'string' && typeof raw.waiting.since === 'number') out.waiting = { text: raw.waiting.text, since: raw.waiting.since }
  const r = raw.lastReport
  if (isRecord(r) && typeof r.text === 'string' && typeof r.time === 'number' && (r.type === 'report' || r.type === 'question' || r.type === 'result' || r.type === 'progress' || r.type === 'trouble')) {
    out.lastReport = { type: r.type, text: r.text, time: r.time }
  }
  if (typeof raw.haltedAt === 'number') out.haltedAt = raw.haltedAt
  if (raw.reports === 'all') out.reports = 'all'
  return out
}

export interface LinesDeps {
  /**
   * Settings for each line: things like the name and owners are the same, while the step limit and the compaction
   * threshold are separate.
   */
  settings(line: LineName): AgentSettings
  /**
   * The model of each line; helper is one the owner chose for helpers. When it is absent, or its llm() is undefined
   * (not chosen), helpers use the talk line's.
   */
  models: Record<LineName, LineModel> & { helper?: LineModel }
  /** How many steps each helper may take at most (helperMaxSteps in the settings). The default is used when absent. */
  helperSteps?(): number
  /** How long the talk line's ask waits for its helper; the default is ASK_WAIT_MS (agent/helpers.ts). */
  askWaitMs?(): number
  /** Storage for helpers (thinking and finished); without it they are only in memory. */
  helperStore?: HelperStore
  /**
   * Whether the body is offline automatically right now (bot.awayIdle, presence.ts): if so, when a real person joins,
   * the talk line is woken once the body is online. Absent means no.
   */
  awayIdle?(): boolean
  /** How long to wait at most for the body to come online (JOIN_SPAWN_WAIT_MS when absent; tests make it smaller). */
  joinSpawnWaitMs?: number
  /** Keeps a copy of images from tool results for the panel's conversation log; nothing is saved when absent. */
  pictures?: { save(bytes: Buffer, blocks?: unknown, mediaType?: 'image/png' | 'image/jpeg'): string }
  bridge: BridgeApi
  memory: MemoryAccess & { lines(): MemoryLine[] }
  manuals: ManualAccess
  packdata?: PackData
  design?: DesignWorkspace
  planner?: PlannerWorkspace
  firstPerson?: Pick<FirstPersonRenderer, 'render'>
  routineLimits?: Partial<RoutineLimits>
  runLogs?: RunLogStore
  feedback?: FeedbackStore
  /** "Base methods": both lines use the same one. */
  methods?: MethodAccess
  /**
   * The to-do list (TodoStore in store/todo.ts): both lines use the same one; this file has to know whenever the list
   * changes, whoever changed it.
   */
  todo?: TodoAccess & { revision(): number; onChange(fn: () => void): void }
  /** What the bot shares with its squad (docs/SQUAD.md); not given for a bot in no squad. squadPollMs: tests make it shorter. */
  squad?: SquadStore
  squadPollMs?: number
  versions?(): { brain: string; mod?: string }
  reminders: ReminderAccess & { list(): PendingReminder[] }
  watchers?: WatcherAccess & { listActive?(line: LineName): ActiveWatcherSummary[] }
  histories: Record<LineName, HistoryStore>
  log: ActivityLog
  /** Recent chat (with position and pointing); nothing is kept when absent, and recent_chat doesn't work. */
  chatLog?: ChatLog
  /** Tokens used so far today (input + output), both lines together. */
  todayTokens(): number
  persist?: Partial<Record<LineName, { load(): PersistedAgentState | undefined; save(state: PersistedAgentState): void }>> & {
    links?: { load(): LinkState | undefined; save(state: LinkState): void }
  }
  timing?: Partial<AgentTiming>
  now?(): number
  /**
   * This start upgraded old data that had only one line: the old history went to the work line, which is told once
   * where that history came from.
   */
  migrated?: boolean
  /**
   * The last session was in another world than this one: each line named in it is told once, at the start of its
   * next turn, and worldChangeTold is called when it has been (the caller keeps what is still to tell across
   * restarts).
   */
  worldChange?: WorldChange
  worldChangeTold?(line: LineName): void
}

/** The result of a full stop. */
export interface StopResult {
  /** It interrupted a running turn (and which step that turn was on). */
  turn?: { id: number; step: number }
  /** The routine that was stopped. */
  routine?: string
  /** The body tasks that were canceled. */
  tasks: string[]
  /** How many events the work line hadn't handled yet were dropped. */
  dropped: number
  /** Helpers stopped along with it (only the full stop on the panel stops them; the talk line's stop_work doesn't). */
  helpers: string[]
  /** The original words when the body's tasks couldn't be canceled (not connected, offline). */
  error?: string
}

/**
 * A tool was running on the work line when it was halted: wait at most this long for it to return, then cancel tasks
 * once more.
 */
const HALT_SETTLE_MS = 3000
/**
 * The two lines waking each other: the talk line's message wakes the work line, and the words the work line leaves
 * wake the talk line. Two models being polite ("got it", "you're welcome", …) become a loop with nobody in it that
 * keeps spending tokens. So the exchanges are counted: once the conversation has gone back and forth this many times
 * with nothing from outside in between (someone speaking, a panel command, a reminder, a task or routine ending, a
 * death), further messages are still delivered, but only as background without waking the other side, and the sender
 * is told so. Anything from outside starts the count over.
 */
export const VOLLEY_MAX = 12
const SPINNING = `The two lines have now woken each other ${VOLLEY_MAX} times in a row with no one speaking and nothing happening in the game (no task or routine ending), so the program has stopped waking them for each other. This message is there as background when something else wakes the other line; a player speaking, or a task ending, puts things back to normal.`
/**
 * A real person joining wakes the talk line once; the same person joining again within this long is background only
 * (the owner often leaves and rejoins within a minute or two). Counted from the last time it was woken for them, kept
 * in memory, and cleared by a brain restart.
 */
export const JOIN_WAKE_GAP_MS = 10 * 60_000
/**
 * When the body is offline automatically and presence.ts is calling it up because someone joined: wait until it is
 * online (spawned) before handing this to the talk line, so that it can speak once it wakes.
 * If it still isn't up after this long (the login failed), hand it over and wake the talk line anyway, as when the
 * owner took it offline by hand; the state says it is offline.
 */
export const JOIN_SPAWN_WAIT_MS = 30_000
const NOTE_WORD: Record<WorkerNote, string> = {
  report: N_('report'),
  question: N_('question'),
  result: N_('stopped, and left this'),
  progress: N_('still working, left this on the way'),
  trouble: N_('something went wrong'),
}
/**
 * The work line carries on by itself: both the result of handing over a job and the state say this fact, so the talk
 * line needn't come back to urge it.
 */
const SELF_WAKE = 'When a task or routine it started ends, the worker is woken by itself and carries on; nothing has to remind it.'
const MIGRATION_NOTE = N_(
  'The brain has been upgraded: "talking to people" and "operating the body" are now two separate lines, and you are the work line. The history before this point was left from before the upgrade, when there was only one line, so it has records of you speaking to players directly with say and whisper. Now the talk line is the one that speaks to players: what you want people to know, send with report, or leave in the text at the end of a turn.',
)

/**
 * What a line is told when the server has loaded another world than the one its last session was in. The same for both
 * lines.
 */
export function worldChangeNote(change: WorldChange): string {
  const vars = { world: worldLabel(change.world), from: worldLabel(change.from) }
  const body = _("Your body is this world's: check where it is and what it carries before acting. Manuals hold in every world; coordinates in an older manual are from the world it was written in.")
  const head = _('The game server has loaded a different world: you are now in "{{world}}", and your last session was in "{{from}}".', vars)
  const rest = change.beenHere
    ? _('You have been in "{{world}}" before. These are back as you left them: your memory, to-do list, reminders and conversations, the base methods with their locations and setups, and the owner\'s rules for this world. Places and machines you know from "{{from}}" are not here.', vars)
    : _('You have not been in "{{world}}" before. These start empty here: your memory, to-do list, reminders and conversations, and the base methods with their locations and setups; the owner\'s rules for this world are theirs to write. Places and machines you know from "{{from}}" are not here, and what you kept for "{{from}}" is there again when that world is loaded.', vars)
  return `${head} ${rest} ${body}`
}

/**
 * Which line this event goes to. both: major events of the body that both lines need to know. The work line handles
 * them, and the talk line gets a brief.
 */
export function lineOf(ev: AgentEvent): LineName | 'both' {
  switch (ev.type) {
    // A reminder wakes the line that set it
    case 'reminder':
      return ev.line ?? 'talk'
    case 'watcher':
      return ev.line
    case 'chat':
    case 'whisper':
    case 'panel_command':
    case 'player_join':
    case 'player_leave':
    case 'worker':
      return 'talk'
    // A helper hands back to the line that sent it
    case 'helper':
      return ev.line ?? 'talk'
    case 'death':
    case 'spawned':
    case 'despawned':
    case 'server_stopping':
      return 'both'
    case 'task_started':
    case 'task_ended':
    case 'machine_circuit':
    case 'hurt':
    case 'bot_message':
    case 'told':
    case 'halted':
    case 'notice':
    case 'todo':
      return 'work'
  }
}

function ago(now: number, then: number): string {
  const s = Math.max(0, Math.round((now - then) / 1000))
  return s < 90 ? _('{{seconds}} s ago', { seconds: s }) : _('{{minutes}} min ago', { minutes: Math.round(s / 60) })
}

function agoEn(now: number, then: number): string {
  const s = Math.max(0, Math.round((now - then) / 1000))
  return s < 90 ? `${s} s ago` : `${Math.round(s / 60)} min ago`
}

/** When a text is too long, give only its beginning and state the full length. */
function shown(text: string, max: number): string {
  return text.length > max ? _('{{start}}… ({{length}} characters in all; this is only the start)', { start: text.slice(0, max), length: text.length }) : text
}

/** Who stopped the work line: the talk line, or the owner on the panel. */
type Halter = Extract<AgentEvent, { type: 'halted' }>['by']

export class Lines {
  readonly talk: Agent
  readonly work: Agent
  /** Helpers the talk line sent off. */
  readonly helpers: Helpers
  private readonly deps: LinesDeps
  private readonly shared: LineShared
  private links: LinkState = {}
  /**
   * How many times in a row the conversation has changed sides between the two lines (with nothing from outside in
   * between), and who sent the last message.
   */
  private volley = 0
  private lastFrom: LineName | undefined
  // ── The to-do list waking the work line ──
  private todoTimer: NodeJS.Timeout | undefined
  /** Keeps a task.list sent earlier that returns late from waking it once more for a list that has since changed. */
  private todoCheckId = 0
  /**
   * A queued to-do reminder is temporary: it is regenerated when the list or the body's state changes while waiting
   * for the model call.
   */
  private todoWake?: Extract<AgentEvent, { type: 'todo' }> | undefined
  /**
   * How many turns in a row, after a wake by the list, dealt with none of the items named and left no task or
   * question. Only used to slow the pace.
   */
  private todoStalls = 0
  private closed = false
  /** This bot's place in its squad. */
  private readonly squad: Squad | undefined
  // ── People joining ──
  /** Whom the talk line was woken for on joining, and the time of that join (lower-case names; in memory only). */
  private joinWoke = new Map<string, number>()
  /**
   * Who left the server when, since this start (lower-case names). Used for "how long since they last left" in the
   * join event.
   */
  private lastLeft = new Map<string, number>()
  /** Joins held until the body is online before being handed to the talk line. */
  private heldJoins: AgentEvent[] = []
  private heldTimer: NodeJS.Timeout | undefined

  constructor(deps: LinesDeps) {
    this.deps = deps
    this.shared = newLineShared(deps.runLogs?.next('p'))
    this.links = { ...(deps.persist?.links?.load() ?? {}) }
    if (deps.squad) {
      this.squad = new Squad({
        store: deps.squad,
        botName: () => deps.settings('work').botName,
        doing: () => this.doing(),
        log: (text, detail) => deps.log.add({ kind: 'info', text, ...(detail !== undefined && detail !== text ? { detail } : {}) }),
        now: () => this.now(),
        ...(deps.squadPollMs !== undefined ? { pollMs: deps.squadPollMs } : {}),
      })
    }
    const squad = this.squad
    // A squad's whisper stands in for the line's own
    const tools = (line: LineName) => {
      if (!squad) return LINE_TOOLS[line]
      const own = squadTools(squad.store.role, line)
      return [...LINE_TOOLS[line].filter((t) => !own.some((o) => o.name === t.name)), ...own]
    }
    const squadLink = () => (squad ? { squad: { role: squad.store.role, access: squad.access(), stateText: () => squad.stateText() } } : {})
    const caches = { questProgress: new QuestProgressCache(deps.bridge, () => this.now()), surroundings: new SurroundingsCache(() => this.now()) }
    const common = {
      shared: this.shared,
      caches,
      bridge: deps.bridge,
      memory: deps.memory,
      manuals: deps.manuals,
      reminders: deps.reminders,
      ...(deps.watchers ? { watchers: deps.watchers } : {}),
      log: deps.log,
      todayTokens: deps.todayTokens,
      ...(deps.pictures ? { pictures: deps.pictures } : {}),
      ...(deps.packdata ? { packdata: deps.packdata } : {}),
      ...(deps.design ? { design: deps.design } : {}),
      ...(deps.planner ? { planner: deps.planner } : {}),
      ...(deps.firstPerson ? { firstPerson: deps.firstPerson } : {}),
      ...(deps.routineLimits ? { routineLimits: deps.routineLimits } : {}),
      ...(deps.runLogs ? { runLogs: deps.runLogs } : {}),
      ...(deps.feedback ? { feedback: deps.feedback } : {}),
      ...(deps.methods ? { methods: deps.methods } : {}),
      ...(deps.todo ? { todo: deps.todo } : {}),
      ...(deps.versions ? { versions: deps.versions } : {}),
      ...(deps.chatLog ? { chatLog: deps.chatLog } : {}),
      ...(deps.timing ? { timing: deps.timing } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    }
    const model = (line: LineName) => {
      const m = deps.models[line]
      return { llm: () => m.llm(), modelName: () => m.name?.(), canSeeImages: () => m.canSee?.() === true }
    }
    const persist = (line: LineName) => (deps.persist?.[line] ? { persist: deps.persist[line]! } : {})
    // The helpers' model: the one the owner chose for them, or else the talk line's (asked every time: after a switch
    // on the panel, the next one sent off uses the new model)
    const own = (): LineModel | undefined => (deps.models.helper?.llm() !== undefined ? deps.models.helper : undefined)
    this.helpers = new Helpers({
      settings: () => deps.settings('talk'),
      maxSteps: () => deps.helperSteps?.() ?? DEFAULT_LIMITS.helperMaxSteps,
      ...(deps.askWaitMs ? { askWaitMs: deps.askWaitMs } : {}),
      model: {
        llm: () => (own() ?? deps.models.talk).llm(),
        name: () => (own() ?? deps.models.talk).name?.(),
        canSee: () => (own() ?? deps.models.talk).canSee?.() === true,
        window: () => (own() ?? deps.models.talk).window?.() ?? {},
      },
      bridge: deps.bridge,
      memory: deps.memory,
      manuals: deps.manuals,
      reminders: deps.reminders,
      ...(deps.watchers ? { watchers: deps.watchers } : {}),
      log: deps.log,
      caches,
      todayTokens: deps.todayTokens,
      workerStatus: (detail) => this.workerStatus(detail),
      nextProgramId: () => `p${this.shared.programSeq++}`,
      // The helper side has already logged what was handed back (relay), so the line it goes to doesn't log it again
      deliver: (ev) => (ev.line === 'work' ? this.work : this.talk).handleEvent(ev, { logged: true }),
      defaultPlayer: () => deps.settings('talk').owners[0] ?? this.shared.lastSpeaker,
      ...(deps.helperStore ? { store: deps.helperStore } : {}),
      ...(deps.pictures ? { pictures: deps.pictures } : {}),
      ...(deps.packdata ? { packdata: deps.packdata } : {}),
      ...(deps.design ? { design: deps.design } : {}),
      ...(deps.planner ? { planner: deps.planner } : {}),
      ...(deps.firstPerson ? { firstPerson: deps.firstPerson } : {}),
      ...(deps.runLogs ? { runLogs: deps.runLogs } : {}),
      ...(deps.feedback ? { feedback: deps.feedback } : {}),
      ...(deps.methods ? { methods: deps.methods } : {}),
      ...(deps.versions ? { versions: deps.versions } : {}),
      ...(deps.chatLog ? { chatLog: deps.chatLog } : {}),
      ...(deps.now ? { now: deps.now } : {}),
    })
    const untold = new Set<LineName>(deps.worldChange?.lines ?? [])
    const takeWorldNote = (line: LineName) => (): string | undefined => {
      if (!deps.worldChange || !untold.delete(line)) return undefined
      deps.worldChangeTold?.(line)
      return worldChangeNote(deps.worldChange)
    }
    this.work = new Agent({
      ...common,
      takeWorldNote: takeWorldNote('work'),
      ...model('work'),
      ...persist('work'),
      line: 'work',
      settings: () => deps.settings('work'),
      tools: tools('work'),
      history: deps.histories.work,
      links: {
        ...squadLink(),
        toTalk: (kind, text, at, waiting) => this.toTalk(kind, text, at, waiting), outside: () => this.outside(), ended: (turn) => this.workEnded(turn.triggers),
        todoCurrent: (ev) => ev === this.todoWake && !this.closed && !this.todoHalted && !this.links.waiting && this.talk.idle(),
        helpers: this.helpers.access('work'),
        helperLines: (now) => this.helpers.stateLines(now, 'work'),
      },
    })
    this.talk = new Agent({
      ...common,
      takeWorldNote: takeWorldNote('talk'),
      ...model('talk'),
      ...persist('talk'),
      line: 'talk',
      settings: () => deps.settings('talk'),
      tools: tools('talk'),
      history: deps.histories.talk,
      links: {
        ...squadLink(),
        tell: (text, said, saidBefore, at, reports) => this.tell(text, said, saidBefore, at, reports),
        workerStatus: (detail) => this.workerStatus(detail),
        stopWork: async (reason, said, at) => this.stopText(await this.stopWork(reason, 'talk', said, at)),
        workerLine: (now) => this.workerLine(now),
        helpers: this.helpers.access('talk'),
      },
    })
    // Old data: with only one line, "someone spoke" and "reminder due" were in that one queue too. They belong to the
    // talk line now.
    this.talk.adoptPending(this.work.takePending((ev) => lineOf(ev) === 'talk'))
    if (deps.migrated) this.work.handleEvent({ type: 'notice', time: this.now(), wake: false, text: t(MIGRATION_NOTE) }, { logged: true })
    deps.todo?.onChange(() => {
      this.todoWake = undefined
      this.armTodo()
    })
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  // ── Public interface ──

  /** Starts working. Each line picks up what it hadn't handled before the restart. */
  start(): void {
    this.talk.start()
    this.work.start()
    // Helpers that hadn't finished before the restart: tell the talk line (waking it once for all of them)
    this.helpers.start()
    this.squad?.start()
    // The list already had open items before the restart, and the work line has nothing else to go on with
    this.armTodo()
  }

  /**
   * Stops: each line interrupts its turn in progress and wraps up; unhandled events are already on disk and each line
   * continues with its own after the next start. Helpers still thinking are stopped, and the talk line is told after
   * the next start.
   */
  async stop(): Promise<void> {
    this.closed = true
    this.squad?.stop()
    this.todoWake = undefined
    this.clearTodoTimer()
    // Joins still waiting for the body to come online: not handed over any more (if those people are still there
    // after the restart, the talk line sees in its state who is online)
    if (this.heldTimer) clearTimeout(this.heldTimer)
    this.heldTimer = undefined
    this.heldJoins = []
    await Promise.all([this.helpers.close(), this.talk.stop(), this.work.stop()])
  }

  /** An event pushed by the bridge. Those that have nothing to do with this bot are ignored. */
  handleBridgeEvent(e: BridgeEvent): void {
    const ev = fromBridgeEvent(e, this.deps.settings('work').botName, this.now())
    if (ev) this.handleEvent(ev)
  }

  /**
   * The entry point for every event: keeps a copy of what others say in the chat record, then passes it to the line
   * that should receive it.
   */
  handleEvent(ev: AgentEvent): void {
    if (ev.type === 'chat') this.deps.chatLog?.add({ time: ev.time, kind: 'chat', who: ev.player, text: ev.message, ...(ev.speaker ? { speaker: ev.speaker } : {}) })
    else if (ev.type === 'whisper') this.deps.chatLog?.add({ time: ev.time, kind: 'whisper', who: ev.from, text: ev.message, ...(ev.speaker ? { speaker: ev.speaker } : {}) })
    else if (ev.type === 'panel_command') this.deps.chatLog?.add({ time: ev.time, kind: 'panel', who: 'owner (panel)', text: ev.text })
    // Something from outside: someone spoke, a reminder came due, a task ended, it died. The count of consecutive
    // exchanges between the two lines starts over
    // What another bot says doesn't count: two bots chatting back and forth should not keep resetting the count that
    // prevents idle loops
    const fromBot = (ev.type === 'chat' || ev.type === 'whisper') && ev.isBot === true
    if (!fromBot && (ev.type === 'chat' || ev.type === 'whisper' || ev.type === 'panel_command' || ev.type === 'reminder' || ev.type === 'task_ended' || ev.type === 'death')) this.outside()
    // A whisper from a bot of the squad is heard as a player's is, and may wake the talk line: only so often an hour
    if (ev.type === 'whisper' && ev.isBot === true && ev.mate === undefined && this.squad?.mate(ev.from) !== undefined) ev = { ...ev, mate: true, wake: this.squad.wakes(ev.from) }
    const to = lineOf(ev)
    // Just came online: whatever was added to the list while offline was looked at once and put aside (waking it
    // while offline is no use), so look again now
    if (ev.type === 'spawned') queueMicrotask(() => this.armTodo())
    if (ev.type === 'despawned') this.todoWake = undefined
    if (ev.type === 'player_leave') this.lastLeft.set(ev.player.toLowerCase(), ev.time)
    if (ev.type === 'player_join') this.playerJoined(ev)
    else if (to === 'talk') this.talk.handleEvent(ev)
    else if (to === 'work') this.work.handleEvent(ev)
    else {
      // The work line logs and handles it; the talk line is only told (a death wakes it, logins and logouts are
      // background)
      this.work.handleEvent(ev)
      this.talk.handleEvent(ev, { logged: true })
    }
    // The body is online: hand the joins that were waiting for it to the talk line (it can speak once it wakes)
    if (ev.type === 'spawned') this.releaseJoins()
  }

  /**
   * Someone joined. A real person for whom it wasn't woken within the last 10 minutes is handed to the talk line with
   * wake (waking it once); others are handed over too, as background only.
   * When the body is offline automatically (presence.ts is calling it up right now because of this person): hand it
   * over once the body is online. When the owner took it offline by hand, it is still handed over immediately.
   * The event carries facts it can use to decide: when it last saw them leave since this start, and when they last
   * spoke according to the chat record.
   */
  private playerJoined(ev: Extract<AgentEvent, { type: 'player_join' }>): void {
    const key = ev.player.toLowerCase()
    const left = this.lastLeft.get(key)
    const said = this.deps.chatLog?.recent({ player: ev.player, limit: 1 }).lines[0]?.time
    const last = this.joinWoke.get(key)
    const wake = ev.isBot !== true && (last === undefined || ev.time - last >= JOIN_WAKE_GAP_MS)
    const joined: AgentEvent = { ...ev, ...(left !== undefined ? { lastLeft: left } : {}), ...(said !== undefined ? { lastSaid: said } : {}), ...(wake ? { wake: true as const } : {}) }
    if (!wake) {
      this.talk.handleEvent(joined)
      return
    }
    this.joinWoke.set(key, ev.time)
    // A real person arriving is something from outside: the count of consecutive exchanges between the two lines
    // starts over
    this.outside()
    if (this.shared.online !== true && this.deps.awayIdle?.() === true) {
      this.heldJoins.push(joined)
      if (!this.heldTimer) {
        this.heldTimer = setTimeout(() => this.releaseJoins(), this.deps.joinSpawnWaitMs ?? JOIN_SPAWN_WAIT_MS)
        this.heldTimer.unref?.()
      }
      return
    }
    this.talk.handleEvent(joined)
  }

  private releaseJoins(): void {
    if (this.heldTimer) clearTimeout(this.heldTimer)
    this.heldTimer = undefined
    if (this.closed) return
    for (const ev of this.heldJoins.splice(0)) this.talk.handleEvent(ev)
  }

  /**
   * Called after every successful bridge handshake: confirms whether the bot is online and checks for tasks that
   * ended while disconnected.
   */
  async onBridgeReady(info: { epochChanged: boolean; firstContact?: boolean }): Promise<void> {
    try {
      const status = await this.deps.bridge.botStatus(this.deps.settings('work').botName)
      this.shared.online = status.online === true
    } catch (e) {
      if (e instanceof BridgeError && (e.code === 'not_found' || e.code === 'offline')) this.shared.online = false
      else {
        this.armTodo(this.todoStalls)
        return
      }
    }
    await this.work.reconcileTasks(info)
    this.armTodo()
  }

  onBridgeDisconnected(): void {
    this.shared.online = undefined
    this.todoWake = undefined
    this.clearTodoTimer() // replies to task.list from the old connection are void too; it is checked again after reconnecting
  }

  /**
   * Runs a request that makes the body cancel tasks (a cancel clicked on the panel): the matching "task canceled"
   * doesn't wake the work line.
   */
  ownCancel<T extends { ids?: string[]; replaced?: string[] }>(fn: () => Promise<T>): Promise<T> {
    return this.work.ownCancel(fn)
  }

  /** The owner clicked "stop the routine" on the panel. Returns false when none is running. */
  stopRoutine(): boolean {
    return this.work.stopRoutine()
  }

  /** The model config changed: both lines reset their API outage backoff and try again right away. */
  notifyConfigChanged(): void {
    this.talk.notifyConfigChanged()
    this.work.notifyConfigChanged()
    this.armTodo()
  }

  /** The work line's status (the routine and the tracked tasks are there). */
  status(): AgentStatus {
    return this.work.status()
  }

  statusOf(line: LineName): AgentStatus {
    return this[line].status()
  }

  /** What one line's model and turn look like right now. */
  state(line: LineName = 'work'): AgentState {
    return this[line].state()
  }

  /** What is pending between the two lines: the answer the work line is waiting for, and the last message it sent. */
  linkState(): LinkState {
    return { ...this.links }
  }

  /** Helpers: those thinking and those finished recently (the panel's list, without the course). */
  helperOverview(limit?: number): HelperOverview {
    return this.helpers.overview(limit)
  }

  /** The complete record of one helper (up to now, for one still thinking). */
  helperView(id: string): (HelperRecord & { thinkingSince?: number }) | undefined {
    return this.helpers.view(id)
  }

  /** The owner stops one helper on the panel. Returns false when it isn't thinking. */
  stopHelper(id: string): boolean {
    return this.helpers.stop(id, _('Stopped by your owner on the panel'))
  }

  /**
   * Roughly how large a line's context will be at its next model call (tokens): the number compared with its
   * compaction threshold.
   */
  contextTokens(line: LineName): number {
    return this[line].contextTokens()
  }

  /** The compaction threshold a line runs with: the configured one, or less for a model with a small window. */
  historyThreshold(line: LineName): number {
    return this[line].historyThreshold()
  }

  /** Writes a line's history into a handoff note now (dryRun: writes without storing). */
  compactNow(line: LineName, opts: { dryRun?: boolean } = {}): Promise<CompactNowResult> {
    return this[line].compactNow(opts)
  }

  /**
   * Whether the brain has anything going on: a line running a turn or with queued events, the work line tracking a
   * task, a routine running, open items on the to-do list (those waiting for someone don't count), or a helper
   * thinking (it wakes the talk line when it finishes, the same reasoning as for open items). Automatic logout
   * (presence.ts) looks at exactly this.
   */
  busy(): boolean {
    const work = this.work.status()
    return !this.talk.idle() || !this.work.idle() || work.trackedTasks.length > 0 || work.routine?.status === 'running' || this.hasToDo() || this.helpers.busy()
  }

  // ── To-do list ──

  private todoOpen(): { id: number; text: string }[] {
    return (this.deps.todo?.list() ?? []).filter((i) => i.state === 'open').map((i) => ({ id: i.id, text: i.text }))
  }

  private hasToDo(): boolean {
    return this.todoOpen().length > 0
  }

  // ── The squad ──

  /** What this bot is doing, for the rest of the squad. */
  private doing(): Doing {
    if (this.shared.online === false) return { state: 'offline' }
    const peek = this.work.peek()
    const outage = peek.state.model.outage
    if (outage) return { state: 'stuck', detail: firstLine(outage.lastError, 120) }
    const task = peek.trackedTasks[0]
    if (task !== undefined) return { state: 'task', detail: peek.taskTypes[task] ?? task }
    if (peek.routine?.status === 'running') return { state: 'routine', detail: peek.routine.name }
    return { state: peek.state.turn ? 'thinking' : 'idle' }
  }

  /**
   * The work line finished a turn: if that was for something else (not just the to-do reminder), it counts as
   * "something else came up", and a halt is lifted too. A little later it is checked whether to wake it.
   */
  private workEnded(triggers: readonly AgentEvent[]): void {
    const nudge = triggers.find((ev) => ev.type === 'todo')
    const openIds = new Set(this.todoOpen().map((i) => i.id))
    if (nudge && triggers.every((ev) => ev.type === 'todo') && this.workStopped() && nudge.open.every((i) => openIds.has(i.id))) {
      this.todoStalls++
      if (this.todoStalls === 2) this.deps.log.add({ agent: 'work', kind: 'info', text: _('The todo list has had the same open items for two turns in a row, with no task running. Reminders will slow down while it keeps working on them.') })
    } else this.todoStalls = 0
    // The job is over once it has stopped: the talk line's "wake me for every report" was for that job
    if (this.links.reports !== undefined && this.workStopped()) this.saveLinks({ ...this.links, reports: undefined })
    // After a halt: only a finished turn that was for something that came after the halt lifts it (a turn that was
    // wrapping up or writing a handoff note at the time of the halt doesn't count)
    const halted = this.links.haltedAt
    if (halted !== undefined && triggers.some((ev) => ev.type !== 'todo' && ev.type !== 'halted' && ev.time > halted)) this.saveLinks({ ...this.links, haltedAt: undefined })
    this.armTodo(this.todoStalls)
  }

  private get todoHalted(): boolean {
    return this.links.haltedAt !== undefined
  }

  private clearTodoTimer(): void {
    if (this.todoTimer) clearTimeout(this.todoTimer)
    this.todoTimer = undefined
    this.todoCheckId++
  }

  /**
   * With normal progress or edits to the list, the original interval is used; without progress it follows the brain's
   * retry intervals, and still calls again after reaching the last one.
   */
  private armTodo(stalls = 0): void {
    if (!this.deps.todo || this.closed) return
    this.clearTodoTimer()
    const checkId = this.todoCheckId
    if (!this.hasToDo()) {
      this.todoStalls = 0
      return
    }
    if (this.todoHalted) return
    const base = this.deps.timing?.todoNudgeMs ?? DEFAULT_TIMING.todoNudgeMs
    const retries = this.deps.timing?.retryDelaysMs ?? DEFAULT_TIMING.retryDelaysMs
    const delay = stalls > 0 ? Math.max(base, retries[Math.min(stalls, retries.length) - 1] ?? base) : base
    this.todoTimer = setTimeout(() => {
      this.todoTimer = undefined
      void this.checkTodo(checkId)
    }, delay)
    this.todoTimer.unref?.()
  }

  /**
   * Whether the work line has stopped: no running turn, no queued events, no tracked task, no routine running, no
   * answer it is waiting for.
   */
  private workStopped(): boolean {
    const s = this.work.status()
    return this.work.idle() && s.trackedTasks.length === 0 && s.routine?.status !== 'running' && !this.work.awaiting() && this.links.waiting === undefined
  }

  private canCheckTodo(checkId: number): boolean {
    return checkId === this.todoCheckId && !this.closed && !this.todoHalted && this.shared.online !== false && this.hasToDo()
  }

  private async checkTodo(checkId: number): Promise<void> {
    if (!this.canCheckTodo(checkId)) return
    // Halted by hand or offline waits for an explicit event to resume; no model chosen waits for a config change. The
    // daily budget may recover by itself at midnight: only the local budget is checked, and no model request is sent.
    if (!this.deps.models.work.llm()) return
    const limit = this.deps.settings('work').dailyTokenLimit
    if (limit > 0 && this.deps.todayTokens() >= limit) {
      this.armTodo(Infinity)
      return
    }
    // A body task may be canceled from the panel without waking the work line; don't let "not this time" turn into
    // "never look again".
    if (!this.workStopped() || !this.talk.idle()) {
      this.armTodo(this.todoStalls)
      return
    }
    // The brain doesn't necessarily track every task queued on the body: ask once
    let tasks: TaskList
    try {
      tasks = await this.deps.bridge.taskList(this.deps.settings('work').botName)
    } catch (e) {
      // After a disconnect or logout, wait for the reconnect or login event; a single timeout should not lose this
      // reminder for good.
      if (checkId === this.todoCheckId && !(e instanceof BridgeError && ['disconnected', 'offline', 'not_found'].includes(e.code))) this.armTodo(this.todoStalls)
      return
    }
    // While waiting for the body's answer, someone may have changed the list, halted it or handed over something
    // else; go by what holds now.
    if (!this.canCheckTodo(checkId)) return
    if (tasks.active || (tasks.queue ?? []).length > 0 || !this.workStopped() || !this.talk.idle()) {
      this.armTodo(this.todoStalls)
      return
    }
    const open = this.todoOpen()
    // A normal wrap-up resets the timer according to the turn's progress; if the turn exits early (for example given
    // up because the context is too long), one low-frequency recheck remains.
    this.armTodo(Infinity)
    this.todoWake = { type: 'todo', time: this.now(), open }
    this.work.handleEvent(this.todoWake)
  }

  /** Resolves when neither line has a running turn or queued events. For tests. */
  async whenIdle(): Promise<void> {
    for (;;) {
      await Promise.all([this.talk.whenIdle(), this.work.whenIdle()])
      if (this.talk.idle() && this.work.idle()) return
    }
  }

  private outside(): void {
    this.volley = 0
    this.lastFrom = undefined
  }

  /**
   * A line is about to send words to the other: count once each time the conversation changes sides. Returns true
   * when it has gone back and forth too many times, in which case this message is delivered as background only and
   * doesn't wake the other side.
   * Several messages in a row from the same line (the work line reporting three times in one turn) don't count as
   * changing sides.
   */
  private spinning(from: LineName): boolean {
    if (this.lastFrom !== from) {
      this.lastFrom = from
      this.volley++
      if (this.volley === VOLLEY_MAX + 1) {
        this.deps.log.add({
          kind: 'error',
          text: _('The two lines have woken each other {{count}} times in a row with no one speaking and nothing happening in the game (no task or routine ending). To keep them from spinning, what they send each other is still delivered, but only as background, without waking each other; this returns to normal when someone speaks or a task ends.', { count: VOLLEY_MAX }),
        })
      }
    }
    return this.volley > VOLLEY_MAX
  }

  // ── Talk line → work line ──

  /**
   * tell_worker: hands the work line a job, or passes it a message. What people said at the time is attached
   * verbatim.
   */
  private tell(text: string, said: SaidEvent[], saidBefore: boolean, at: TurnAt, reports?: ReportsHeard): string {
    const now = this.now()
    // Which reports wake the talk line: what this message says, or else what is in force (a job in hand keeps its
    // choice; once the work line has stopped that is "questions" again)
    if (reports !== undefined && (reports === 'all') !== (this.links.reports === 'all')) this.saveLinks({ ...this.links, reports: reports === 'all' ? 'all' : undefined })
    const heard = this.reportsHeard()
    const ev: AgentEvent = { type: 'told', time: now, text, said, ...(saidBefore ? { saidBefore: true } : {}), reports: heard }
    const spinning = this.spinning('talk')
    this.deps.log.add({
      kind: 'relay',
      agent: 'talk',
      ...at,
      text: spinning ? _('Talk line → work line (background only, did not wake it): {{text}}', { text: firstLine(text, 120) }) : _('Talk line → work line: {{text}}', { text: firstLine(text, 120) }),
      detail: describeEvent(ev),
      relay: { type: 'tell', from: 'talk', to: 'work', quotes: said.length },
    })
    const before = this.work.state()
    const beforePeek = this.work.peek()
    const waiting = this.links.waiting
    // A message arrived: it is no longer "waiting for an answer" (whether this answers its question is for it to
    // judge)
    if (waiting) this.saveLinks({ ...this.links, waiting: undefined })
    this.work.handleEvent(ev, spinning ? { background: true } : {})
    const listening =
      heard === 'all'
        ? `You are listening to every report on this job${reports === undefined ? ' (as chosen earlier)' : ''}: each report call of the worker wakes you, as do its questions and what it leaves when it has stopped. That lasts until it has stopped, or a tell_worker says reports: "questions".`
        : 'You are listening for questions only: its questions, and what it leaves when it has stopped, wake you; its plain reports reach you as background.'
    if (spinning) return `Delivered, but it does not wake the worker. ${SPINNING} ${listening}`
    const when = before.model.outage
      ? `The worker's model interface is failing (${before.model.outage.lastError}); it takes this up when the interface works again.`
      : before.turn
        ? `The worker is in the middle of turn ${before.turn.id} (${before.turn.steps} step(s) done); it sees this at its next step.`
        : beforePeek.trackedTasks.length > 0 || beforePeek.routine?.status === 'running'
          ? `The worker was not thinking (it is waiting for ${beforePeek.routine?.status === 'running' ? `its routine ${beforePeek.routine.id}` : `its task ${beforePeek.trackedTasks.join(', ')}`} to end) and takes this up now.`
          : 'The worker was idle and starts on it now.'
    const quotes =
      said.length > 0
        ? `Attached as they were said: ${said.length} line(s) from the people who woke you this turn, with where they stood.`
        : saidBefore
          ? 'What was said to you this turn went with your earlier tell_worker; it was not attached again.'
          : 'Nothing was attached: no one spoke to you this turn.'
    return `Handed to the worker. ${when} ${quotes}${waiting ? ' It was waiting for an answer from you; this is what it gets.' : ''} ${SELF_WAKE} ${listening}`
  }

  /**
   * Stops everything (the talk line's stop_work, the full stop on the panel): interrupts the step the work line is
   * thinking through, drops what it hasn't handled, stops the routine and cancels all of the body's tasks.
   * It needs no cooperation from the work line, which afterwards sees "you were stopped" in the background (with the
   * reason and the original words) and doesn't carry on by itself because of it.
   * The full stop on the panel ("stop everything", clicked by the owner) also stops the helpers still thinking: what
   * they have thought of so far is handed back to the talk line, noting that the owner stopped them on the panel.
   * The talk line's stop_work doesn't stop helpers (the talk line sent them itself; helper_status is how it stops
   * them).
   */
  async stopWork(reason: string, by: Halter, said: SaidEvent[] = [], at: TurnAt = {}): Promise<StopResult> {
    const botName = this.deps.settings('work').botName
    const note: Extract<AgentEvent, { type: 'halted' }> = { type: 'halted', time: this.now(), by, reason, said }
    const halt = this.work.halt(note)
    // The job is over: so is listening to its every report
    if (this.links.reports !== undefined) this.saveLinks({ ...this.links, reports: undefined })
    const helpers = by === 'panel' ? this.helpers.stopAll(_('Stopped along with everything else when your owner stopped it all from the panel')) : []
    // Halted: the to-do list doesn't get it going again until something new is handed to it (saved, so it survives a
    // restart)
    this.saveLinks({ ...this.links, haltedAt: this.now() })
    this.todoWake = undefined
    this.clearTodoTimer()
    const tasks: string[] = []
    let error: string | undefined
    const cancelAll = async (): Promise<void> => {
      const res = await this.work.ownCancel(() => this.deps.bridge.taskCancel(botName))
      for (const id of res.ids ?? []) if (!tasks.includes(id)) tasks.push(id)
    }
    try {
      // When the routine stops it cancels the task it was waiting on itself: wait until that cancel has been sent,
      // then cancel all the rest
      await this.work.whenRoutineCanceled()
      await cancelAll()
      if (halt.routineTask !== undefined && !tasks.includes(halt.routineTask)) tasks.unshift(halt.routineTask)
    } catch (e) {
      error = e instanceof BridgeError ? `${e.code}: ${e.message}` : errorText(e)
    }
    // A tool was running at the moment of the halt (say, a "start task" request had already gone out): wait for it to
    // return and cancel once more, so that a task it just started isn't missed
    if (halt.toolRunning && error === undefined) {
      let giveUp: NodeJS.Timeout | undefined
      await Promise.race([halt.settled, new Promise<void>((resolve) => (giveUp = setTimeout(resolve, HALT_SETTLE_MS)))])
      clearTimeout(giveUp)
      await cancelAll().catch(() => {})
    }
    if (this.links.waiting) this.saveLinks({ ...this.links, waiting: undefined })
    const result: StopResult = { ...(halt.turn ? { turn: halt.turn } : {}), ...(halt.routine !== undefined ? { routine: halt.routine } : {}), tasks, dropped: halt.dropped, helpers, ...(error !== undefined ? { error } : {}) }
    const canceled =
      error !== undefined
        ? _("could not cancel the body's tasks ({{error}})", { error })
        : tasks.length === 0
          ? _('the body had no task in progress')
          : tasks.length === 1
            ? _('canceled 1 task of the body')
            : _('canceled {{count}} tasks of the body', { count: tasks.length })
    const what = clauses(
      [
        halt.turn ? _('interrupted turn {{turn}} of the work line (at step {{step}})', { turn: halt.turn.id, step: halt.turn.step }) : _('the work line was idle'),
        halt.routine !== undefined ? _('stopped routine {{routine}}', { routine: halt.routine }) : undefined,
        canceled,
        halt.dropped === 0 ? undefined : halt.dropped === 1 ? _('set aside 1 event it had not handled yet') : _('set aside {{count}} events it had not handled yet', { count: halt.dropped }),
        helpers.length === 0 ? undefined : helpers.length === 1 ? _('also stopped helper {{helpers}}', { helpers: helpers[0]! }) : _('also stopped helpers {{helpers}}', { helpers: helpers.join(_(', ')) }),
      ].filter((part) => part !== undefined),
    )
    const stopLine =
      reason
      ? by === 'panel'
        ? _('Panel → work line: stop ({{reason}}); {{what}}.', { reason: firstLine(reason, 80), what })
        : _('Talk line → work line: stop ({{reason}}); {{what}}.', { reason: firstLine(reason, 80), what })
      : by === 'panel'
        ? _('Panel → work line: stop; {{what}}.', { what })
        : _('Talk line → work line: stop; {{what}}.', { what })
    this.deps.log.add({
      kind: 'relay',
      ...(by === 'talk' ? { agent: 'talk', ...at } : {}),
      text: stopLine,
      detail: describeEvent(note),
      relay: { type: 'stop', from: by, to: 'work', quotes: said.length },
      ...(error !== undefined ? { isError: true } : {}),
    })
    return result
  }

  /** The result of stop_work as the talk line reads it. */
  private stopText(res: StopResult): string {
    const parts = [
      res.turn ? `The worker was interrupted in turn ${res.turn.id} at step ${res.turn.step}; the tool calls it had not yet made were not made.` : 'The worker was idle (no turn was running).',
      res.routine !== undefined ? `Routine ${res.routine} was stopped.` : 'No routine was running.',
      res.error !== undefined
        ? `The body's tasks could NOT be canceled: ${res.error}. They may still be running.`
        : res.tasks.length > 0
          ? `${res.tasks.length} task(s) of the body were canceled (${res.tasks.join(', ')}); what they had already done stays done.`
          : 'The body had no running or queued task.',
      ...(res.dropped > 0 ? [`${res.dropped} event(s) the worker had not handled yet were set aside (it can still see them as background).`] : []),
      'The worker has been told it was stopped, with your reason and what was said to you this turn. It does nothing more until something new reaches it, such as a tell_worker.',
    ]
    return `${res.error !== undefined ? 'Stopped in part.' : 'Stopped.'} ${parts.join(' ')}`
  }

  // ── Work line → talk line ──

  /**
   * The work line's reports, questions, words left at the end of a turn, and trouble: log one exchange and hand it to
   * the talk line.
   * progress (it left words at the end of a turn while a task or routine it started is still running) is background
   * only and doesn't wake the talk line: the work line carries on by itself when those tasks end, and waking the talk
   * line for it would only make it think the work line had stopped halfway and come back to urge it. waiting is what
   * it is still waiting for.
   */
  private toTalk(kind: WorkerNote, text: string, at: TurnAt, waiting?: string): string {
    const now = this.now()
    const line = firstLine(text, 120)
    const progress = kind === 'progress'
    // Ordinary reports, like words left midway, are background only: they wait for no reply, and waking the talk line
    // for one would only get "OK, carry on". Unless the talk line asked for every report of this job: then it acts
    // on each (tells a player, shares a place) while the work line carries on
    const heard = kind === 'report' && this.reportsHeard() === 'all'
    const quiet = progress || (kind === 'report' && !heard)
    // Trouble is reported by the program on its behalf (rate-limited anyway), and background-only messages wake
    // nobody: neither counts as back-and-forth between the two lines
    const spinning = kind !== 'trouble' && !quiet && this.spinning('work')
    this.deps.log.add({
      kind: 'relay',
      agent: 'work',
      ...at,
      text: quiet || spinning ? _('Work line → talk line ({{kind}}, background only, did not wake it): {{text}}', { kind: t(NOTE_WORD[kind]), text: line }) : _('Work line → talk line ({{kind}}): {{text}}', { kind: t(NOTE_WORD[kind]), text: line }),
      ...(line !== text ? { detail: text } : {}),
      relay: { type: kind, from: 'work', to: 'talk', ...(progress && waiting !== undefined ? { waiting } : {}) },
      ...(kind === 'trouble' ? { isError: true } : {}),
    })
    this.saveLinks({ ...this.links, ...(kind === 'question' ? { waiting: { text, since: now } } : {}), lastReport: { type: kind, text, time: now } })
    this.talk.handleEvent({ type: 'worker', time: now, kind, text, ...(progress && waiting !== undefined ? { waiting } : {}), ...(heard ? { heard: true } : {}) }, spinning ? { background: true } : {})
    if (spinning) return `Sent, but it does not wake the talk line. ${SPINNING}`
    if (heard) return 'Sent, and it wakes the talk line now: it is listening to every report on this job, and can act on this while you carry on. Nothing comes back unless it has something to tell you; when you need an answer, send a question.'
    if (kind === 'report') return 'Sent. It does not wake the talk line, which is listening for questions only on this job: it reads this the next time it is woken (someone speaks to it, you ask a question, you stop and leave a note). When you need an answer, or it has to act on this now, send a question.'
    return kind === 'question'
      ? 'Sent to the talk line as a question. The answer comes back as a message from the talk line: at your next step if you are still working, or by waking you if your turn has ended. It can take a while when your owner has to be asked.'
      : 'Sent to the talk line.'
  }

  /** Which of the work line's reports wake the talk line right now. */
  private reportsHeard(): ReportsHeard {
    return this.links.reports === 'all' ? 'all' : 'questions'
  }

  private saveLinks(next: LinkState): void {
    this.links = {
      ...(next.waiting ? { waiting: next.waiting } : {}),
      ...(next.lastReport ? { lastReport: next.lastReport } : {}),
      ...(next.haltedAt !== undefined ? { haltedAt: next.haltedAt } : {}),
      ...(next.reports === 'all' ? { reports: 'all' as const } : {}),
    }
    try {
      this.deps.persist?.links?.save(this.links)
    } catch (e) {
      console.error('[lines] could not save the state between the two lines:', e instanceof Error ? e.message : e)
    }
  }

  // ── What the work line is doing right now ──

  /**
   * What the unfinished tasks the work line started look like now (one per line): running ones with their progress
   * and how long they have run, queued ones marked as not started.
   * This asks the body for its task list once; when that fails there is only the id and type.
   */
  private async ownTasks(peek: LinePeek, now: number): Promise<{ local: string[]; en: string[] }> {
    if (peek.trackedTasks.length === 0) return { local: [], en: [] }
    let list: TaskList | undefined
    try {
      list = await this.deps.bridge.taskList(this.deps.settings('work').botName)
    } catch {
      list = undefined
    }
    const local: string[] = []
    const en: string[] = []
    for (const id of peek.trackedTasks) {
      const known = peek.taskTypes[id]
      const active = list?.active?.id === id ? list.active : undefined
      const queued = (list?.queue ?? []).find((t) => t.id === id)
      const type = active?.type ?? queued?.type ?? known
      const task = type ? _('{{id}} ({{type}})', { id, type }) : id
      const nameEn = `${id}${type ? ` (${type})` : ''}`
      if (!list) {
        local.push(_("Its task {{task}}: not ended yet (the body's task list cannot be read right now).", { task }))
        en.push(`its task ${nameEn}: not ended yet (the body's task list cannot be read right now)`)
      } else if (active) {
        const p = active.progress
        const done = p && typeof p.done === 'number' && typeof p.total === 'number' ? `${p.done}/${p.total}` : undefined
        const seconds = active.startedAt !== undefined ? Math.max(0, Math.round((now - active.startedAt) / 1000)) : undefined
        local.push(
          _('Its task {{task}}: running{{progress}}{{phase}}{{time}}.', {
            task,
            progress: done ? _(', progress {{done}}', { done }) : '',
            phase: p?.phase ? _(' ({{phase}})', { phase: p.phase }) : '',
            time: seconds !== undefined ? _(', running for {{seconds}} s', { seconds }) : '',
          }),
        )
        en.push(`its task ${nameEn}: running${done ? `, ${done}` : ''}${p?.phase ? ` (${p.phase})` : ''}${seconds !== undefined ? `, for ${seconds} s` : ''}`)
      } else if (queued) {
        local.push(_('Its task {{task}}: queued, not started yet.', { task }))
        en.push(`its task ${nameEn}: queued, not started yet`)
      } else {
        local.push(_('Its task {{task}}: its end has not been seen yet, though the body no longer lists it (the end event is probably about to arrive).', { task }))
        en.push(`its task ${nameEn}: its end has not been seen yet, though the body no longer lists it (the event is probably about to arrive)`)
      }
    }
    return { local, en }
  }

  /**
   * The lines about the work line in the talk line's "current state" each turn: it can answer "what are you doing"
   * without calling a tool, and needn't urge it on. It is stated plainly whether the work line is thinking, waiting
   * for a task or routine it started (whose end wakes it to carry on), or really stopped.
   */
  private async workerLine(now: number): Promise<string> {
    const peek = this.work.peek()
    const { state } = peek
    const routine = peek.routine?.status === 'running' ? peek.routine : undefined
    const own = (await this.ownTasks(peek, now)).local
    const lines: string[] = []
    if (state.turn) {
      // The extra step after the step limit: it is writing its closing words, and the turn ends when that is done
      const closing = state.turn.steps >= state.turn.maxSteps ? _(' (it reached the {{max}}-step limit per turn, so this is the wrap-up step: no tools, and the turn ends once it has written)', { max: state.turn.maxSteps }) : ''
      const doing = state.model.state === 'thinking' ? _('thinking about step {{step}}{{closing}}', { step: state.model.step ?? state.turn.steps + 1, closing }) : _('running the tools step {{step}} asked for', { step: state.turn.steps })
      lines.push(_('Work line: busy. Turn {{turn}} (started {{ago}}, because of: {{about}}); {{steps}} thought through, now {{doing}}.', { turn: state.turn.id, ago: ago(now, state.turn.startedAt), about: state.turn.about, steps: stepsText(state.turn.steps), doing }))
    } else if (state.model.outage) {
      const { failures } = state.model.outage
      const failed = failures === 1 ? _('failed once') : _('failed {{count}} times in a row', { count: failures })
      const pending = state.pending === 0 ? '' : state.pending === 1 ? _('1 event is waiting and ') : _('{{count}} events are waiting and ', { count: state.pending })
      lines.push(_('Work line: model interface failing ({{failed}}: {{error}}); {{pending}}it tries again by itself in a while.', { failed, error: firstLine(state.model.outage.lastError, 160), pending }))
    } else if (own.length > 0 || routine) {
      // It isn't thinking, but its business isn't finished: it is waiting for a task or routine it started. As soon
      // as that ends it is woken by itself, a fact written here for the talk line
      const waitingFor =
        own.length > 0
          ? _('Work line: still at work, not thinking right now — waiting for a task it started to end. Once the task ends (done, failed or canceled) it is woken by itself and carries on; no reminder is needed.')
          : _('Work line: still at work, not thinking right now — waiting for a routine it started to end. Once the routine ends (done, failed or canceled) it is woken by itself and carries on; no reminder is needed.')
      const pending = state.pending === 0 ? '' : state.pending === 1 ? _('1 event has just arrived; it starts thinking right away.') : _('{{count}} events have just arrived; it starts thinking right away.', { count: state.pending })
      lines.push(sentences(waitingFor, pending))
    } else {
      const last = peek.lastTurn
      const how = !last
        ? _('it has done nothing since the brain started')
        : last.how === 'halted'
          ? _('its last turn (turn {{turn}}) was stopped {{ago}}', { turn: last.id, ago: ago(now, last.endedAt) })
          : last.how === 'limit'
            ? _('its last turn (turn {{turn}}) was cut off at the step limit {{ago}}', { turn: last.id, ago: ago(now, last.endedAt) })
            : last.how === 'failed'
              ? _('its last turn (turn {{turn}}) broke off on a model interface error {{ago}}', { turn: last.id, ago: ago(now, last.endedAt) })
              : _('its last turn (turn {{turn}}) ended {{ago}}', { turn: last.id, ago: ago(now, last.endedAt) })
      const pending = state.pending === 0 ? '' : state.pending === 1 ? _('1 event has just arrived; it starts right away.') : _('{{count}} events have just arrived; it starts right away.', { count: state.pending })
      lines.push(sentences(_('Work line: idle, not thinking ({{how}}); no task of its own is on the body and no routine is running.', { how }), pending))
    }
    if (state.turn && state.pending > 0) {
      lines.push(`  ${state.pending === 1 ? _('It sees 1 newly arrived event at its next step.') : _('It sees {{count}} newly arrived events at its next step.', { count: state.pending })}`)
    }
    for (const line of own) lines.push(`  ${line}`)
    if (routine) {
      lines.push(`  ${_('Routine {{id}} ({{name}}) is running in the background: tool calls so far: {{calls}}, tasks started: {{tasks}}, started {{ago}}.', { id: routine.id, name: routine.name, calls: routine.calls, tasks: routine.actions, ago: ago(now, routine.startedAt) })}`)
    }
    for (const what of this.work.awaitingWhat()) lines.push(`  ${_('It is waiting for {{what}}, and is woken by itself when that ends.', { what })}`)
    if (this.reportsHeard() === 'all') lines.push(`  ${_('You are listening to every report on this job: each of its report calls wakes you.')}`)
    if (this.links.waiting) lines.push(`  ${_('It is waiting for your answer (asked {{ago}}): {{text}}', { ago: ago(now, this.links.waiting.since), text: shown(this.links.waiting.text, 300) })}`)
    const report = this.links.lastReport
    if (report && !(this.links.waiting && report.type === 'question')) {
      lines.push(`  ${_('The last thing it sent ({{kind}}, {{ago}}): {{text}}', { kind: t(NOTE_WORD[report.type]), ago: ago(now, report.time), text: shown(report.text, 200) })}`)
    }
    // Helpers the talk line sent off: those still thinking (nothing is written when there are none)
    const helpers = this.helpers.stateLines(now, 'talk')
    if (helpers.length > 0) lines.push(helpers)
    return lines.join('\n')
  }

  /**
   * worker_status: what the work line is doing right now, down to the last few steps, the body's tasks and the
   * routine.
   */
  private async workerStatus(detail: boolean): Promise<string> {
    const now = this.now()
    const peek: LinePeek = this.work.peek()
    const { state } = peek
    const out: string[] = []
    if (state.turn) {
      const closing = state.turn.steps >= state.turn.maxSteps ? ' (the step limit is reached: this is its closing step, with no tools, and the turn ends after it)' : ''
      const doing = state.model.state === 'thinking' ? `thinking about step ${state.model.step ?? state.turn.steps + 1}${state.model.since !== undefined ? ` for ${Math.round((now - state.model.since) / 1000)} s` : ''}${closing}` : `running the tools of step ${state.turn.steps}`
      out.push(`Worker: busy. Turn ${state.turn.id}, started ${agoEn(now, state.turn.startedAt)}; ${state.turn.steps} of at most ${state.turn.maxSteps} steps done, now ${doing}.`, `What started the turn: ${state.turn.about}`)
      if (peek.steps.length > 0) {
        out.push(`Its last ${peek.steps.length} tool call(s) this turn${detail ? '' : ' (first line of each result; detail: true gives more)'}:`)
        for (const s of peek.steps) out.push(`- step ${s.step}: ${s.tool} ${s.input} → ${s.isError ? 'FAILED: ' : ''}${detail ? s.result : firstLine(s.result, 160)}`)
      }
    } else {
      const last = peek.lastTurn
      const ended = last ? ` Its last turn (${last.id}) ${last.how === 'halted' ? 'was stopped' : last.how === 'limit' ? 'was cut at the step limit' : last.how === 'failed' ? 'broke off on a model interface error' : 'ended'} ${agoEn(now, last.endedAt)} after ${last.steps} step(s).` : ' It has not done anything since the brain started.'
      const going = peek.trackedTasks.length > 0 || peek.routine?.status === 'running'
      out.push(going ? `Worker: still at work, not thinking right now: it is waiting for ${peek.trackedTasks.length > 0 ? 'the task(s)' : 'the routine'} it started to end.${ended} ${SELF_WAKE}` : `Worker: idle, not thinking; no task of its own is on the body and no routine is running.${ended}`)
    }
    const own = (await this.ownTasks(peek, now)).en
    if (own.length > 0) out.push(`Started by the worker and not ended yet:\n${own.map((line) => `- ${line}`).join('\n')}`)
    if (state.model.outage) out.push(`Its model interface is failing (${state.model.outage.failures} failure(s) in a row, last: ${state.model.outage.lastError}); the next try is in ${Math.max(0, Math.round((state.model.outage.nextRetryAt - now) / 1000))} s.`)
    if (state.pending > 0) out.push(`${state.pending} event(s) are waiting for it${state.turn ? ' (it sees them at its next step)' : ''}.`)
    try {
      const list = await this.deps.bridge.taskList(this.deps.settings('work').botName)
      const queue = list.queue ?? []
      out.push(list.active ? `Body: on task ${formatTask(list.active, { params: detail })}.` : 'Body: no task running.')
      if (queue.length > 0) out.push(`Queued: ${queue.map((t) => `${t.id} ${t.type}`).join(', ')}.`)
    } catch (e) {
      out.push(`Body: the task list could not be read (${e instanceof BridgeError ? `${e.code}: ${e.message}` : errorText(e)}).`)
    }
    const routine = peek.routine
    if (routine) {
      if (detail || routine.status === 'running') out.push(detail ? describeRoutine(routine, now) : (describeRoutine(routine, now).split('\n').slice(0, 2).join('\n')))
      else out.push(`Routine: none running (the last one, ${routine.id} "${routine.name}", ${routine.status === 'done' ? 'finished' : 'stopped'} ${agoEn(now, routine.endedAt ?? routine.startedAt)}).`)
    } else {
      out.push('Routine: none.')
    }
    out.push(this.reportsHeard() === 'all' ? 'Reports: you are listening to every report on this job (each report call wakes you).' : 'Reports: you are listening for questions only (a plain report reaches you as background).')
    if (this.links.waiting) out.push(`It is waiting for your answer (asked ${agoEn(now, this.links.waiting.since)}): ${clip(this.links.waiting.text, detail ? 2000 : 400)}`)
    const report = this.links.lastReport
    if (report) out.push(`The last thing it sent you (${report.type}, ${agoEn(now, report.time)}): ${clip(report.text, detail ? 2000 : 400)}`)
    return out.join('\n')
  }
}
