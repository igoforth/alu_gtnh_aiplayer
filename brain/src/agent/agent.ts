// The agent loop is event-driven: receive an event → wake policy → one turn of decisions (build the context, call the
// model, run the tools, until the model stops calling tools).
// This layer sends no HTTP itself (it goes through LlmClient) and touches no socket itself (it goes through
// BridgeApi).
//
// A bot has two Agent instances, each running on its own in the same process (docs/TALK_WORK.md). The talk line
// (talk) listens to people, replies and looks things up; it speaks in the game with say and whisper (text it writes
// without calling a tool does not enter the game and is only for the owner to see on the panel), and it has no tool
// that moves the body. The work line (work) operates the body and does not speak to players; the text it leaves at
// the end of a turn goes to the talk line. Each line has its own history, compaction, state, model, event queue and
// step limit; which events go to which line, and how the two lines communicate, is wired up by agent/lines.ts
// (deps.links).

import type { BridgeApi } from '../bridge/api.ts'
import { N_, _, t } from '../i18n/agent.ts'
import { LlmError, keepLatestImages, textOf } from '../llm/index.ts'
import type { GenerateRequest, GenerateResult, InputTransformation, LlmClient, Message, TextPart, ToolResultPart, UserPart } from '../llm/index.ts'
import type { ActivityInput, ActivityLog, ActivityModelCall } from '../store/activity-log.ts'
import type { MethodAccess } from '../tools/methods.ts'
import type { TodoAccess } from '../tools/todo.ts'
import type { FeedbackContext, FeedbackStore, FeedbackTask, FeedbackToolCall } from '../store/feedback.ts'
import type { ChatLog } from '../store/chat-log.ts'
import type { HistoryStore, Turn } from '../store/history.ts'
import type { MemoryLine } from '../store/memory.ts'
import type { SquadRole } from '../store/squad.ts'
import type { SquadAccess } from '../tools/types.ts'
import { speakInChat } from '../tools/chat.ts'
import { clip, compactJson } from '../tools/format.ts'
import type { DesignWorkspace } from '../design/index.ts'
import type { PlannerWorkspace } from '../planner/workspace.ts'
import type { FirstPersonRenderer } from '../vision/renderer.ts'
import type { PackData } from '../packdata/index.ts'
import { LEGACY_TOOLS, QUERY_TOOLS, noSuchToolInProgram, QuestProgressCache, SPEAKING_TOOLS, SurroundingsCache, lineToolSpecs, callAsRun, runTool } from '../tools/index.ts'
import type { HelperAccess, LineName, ManualAccess, MemoryAccess, ProgramToolResult, ReminderAccess, Tool, ToolContext, ToolResult, WatcherAccess } from '../tools/index.ts'
import { HARD_LIMIT_SHARE, compactHistory, contextTokens, estimateTokens, historyMessages, stripThinkingInTurns } from './compaction.ts'
import { requestTokens, windowLimits } from './window.ts'
import type { WindowLimits } from './window.ts'
import type { CompactResult, ContextGauge, TurnRange } from './compaction.ts'
import { buildSnapshot, composeArrivals, composeTurnMessage, manualStatusLine, manualsInContext, savedPlansLine, talkClosing } from './context.ts'
import type { ActiveWatcherSummary, PendingReminder } from './context.ts'
import { agoText, clauses, describeEvent, eventHeadline, eventLine, isHumanInput, modelCallsText, sentences } from './events.ts'
import type { AgentEvent, ReportsHeard, SaidEvent, WorkerNote } from './events.ts'
import { RoutineRunner, describeRoutine } from './routine.ts'
import type { RoutineLimits, RoutineView } from './routine.ts'
import { RunRecorder } from './run-log.ts'
import { Shown } from './shown.ts'
import type { RunLogStore } from './run-log.ts'
import { DEFAULT_WAKE_TUNING, decideWake, isOwner } from './wake.ts'
import type { WakeDecision, WakePolicy } from './wake.ts'
import { errorText, firstLine } from '../util.ts'

export interface AgentSettings {
  botName: string
  aliases: string[]
  owners: string[]
  /** The speaking style the owner wrote (used by the talk line); an empty string means the default. */
  persona: string
  /** What it mainly does in its squad; shown to a member of one. */
  job?: string
  /** Which server this instance is connected to: the name the owner gave it and the rules they wrote for it. */
  environment?: { name: string; rules: string }
  /**
   * How many steps each line may take per turn at most (the talk line's prompt states both numbers). Defaults are
   * used when absent.
   */
  lineSteps?: { talk: number; work: number }
  wakeMode: 'mention' | 'all'
  /**
   * How long the talk line listens for a reply it asked to hear (say and whisper with listen), in seconds; 0: it does
   * not listen. The config key is from when this was a fixed window after every exchange.
   */
  conversationWindowSec: number
  maxSteps: number
  /** 0 means unlimited. */
  dailyTokenLimit: number
  historyTokenThreshold: number
  /**
   * Past the threshold, the handoff note is written in the background (the line goes on taking turns). On when
   * absent; false writes it in place at the end of a turn, and the next turn waits until it is written.
   */
  backgroundCompaction?: boolean
  toolResultMaxChars: number
  /**
   * How many tokens this line's model holds, when its settings say (a locally hosted model). The threshold and the
   * size of a tool result above are the configured ones; what the line runs with is those held to the window
   * (window.ts). Absent: the configured limits as they are.
   */
  contextWindow?: number
  /** The output limit in this line's model settings: the room kept for the reply in a window. */
  maxOutputTokens?: number
  /**
   * How many minutes a routine may run when it doesn't say; also the most it gets when it asks for a duration. The
   * owner sets it in the panel's settings; the default in routine.ts is used when absent.
   */
  routineMinutes?: number
  routineMaxMinutes?: number
}

export interface AgentTiming {
  /** How long to wait after an event arrives before starting a turn, so that events close together are merged. */
  debounceMs: number
  /**
   * How long to wait before the 1st, 2nd, 3rd… retry after the model API fails; once they are used up, the last one
   * repeats.
   */
  retryDelaysMs: number[]
  /**
   * How long to wait before trying again after an error that retrying won't fix (authentication, invalid request); a
   * config change retries at once.
   */
  nonRetryableDelayMs: number
  /**
   * When someone speaks to it during an API outage, the retry is brought forward only if at least this long has
   * passed since the last failure.
   */
  humanRetryGapMs: number
  /** How long before the same kind of "I can't right now" message may be said in chat again. */
  announceIntervalMs: number
  /**
   * How long to wait after a death before deciding anything: the body respawns by itself after about 1.5 seconds, and
   * the state should be read after that.
   */
  afterDeathDelayMs: number
  /**
   * After a work line turn ends, or the to-do list changes, how long to wait before checking whether the list should
   * wake it (so it doesn't collide with an event arriving right behind).
   */
  todoNudgeMs: number
  /**
   * After a handoff note failed to be written in the background, how long before the 1st, 2nd, 3rd… retry in the
   * background; once they are used up, the last one repeats, and one success starts the count over.
   * Once the time is up, the retry happens only when this line's next turn ends (the context is measured only at the
   * end of a turn). A call this expensive (it reads well over a hundred thousand characters) is not retried every
   * turn.
   */
  backgroundRetryMs: number[]
}

export const DEFAULT_TIMING: AgentTiming = {
  debounceMs: 400,
  retryDelaysMs: [5000, 20_000, 60_000, 120_000, 300_000, 600_000],
  nonRetryableDelayMs: 600_000,
  humanRetryGapMs: 15_000,
  announceIntervalMs: 600_000,
  afterDeathDelayMs: 2500,
  todoNudgeMs: 3000,
  backgroundRetryMs: [5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000],
}

export interface PersistedAgentState {
  /** Ids of tasks the bot started and has not yet seen end. */
  tracked: string[]
  /** "Task ended" events already handled, for deduplication. */
  endedSeen: string[]
  /** Events accepted for handling but not finished yet (handling continues after a process restart). */
  queue: AgentEvent[]
  /**
   * Talk line: from this moment (epoch ms) on, the text it writes is no longer spoken in the game (only the owner
   * sees it, on the panel); text in earlier turns was spoken in public chat.
   * Data without this field is from before that moment.
   */
  textNotSaidSince?: number
  /**
   * Talk line: it has been told that "the text you write is no longer spoken in the game" (when the history holds
   * turns from before that, it is told once, in the next turn).
   */
  textNotSaidTold?: boolean
}

/**
 * State about the body and the chat that both lines share: there is only one body, so whether it is online, who spoke
 * just now and what the server answered are the same facts for both lines.
 */
export interface LineShared {
  /** Whether the bot is online; undefined when unknown. */
  online: boolean | undefined
  /**
   * The last player who spoke to it (and woke the talk line). Without an owner list, quest book progress is looked up
   * for this player by default.
   */
  lastSpeaker: string | undefined
  /** Recently received system messages and when they arrived, for tools whose command echo arrives one beat late. */
  botMessages: { at: number; text: string }[]
  /** How many bot.command requests we sent have not returned yet (system messages meanwhile are command echoes). */
  commandsInFlight: number
  /** Number of run_program programs (p1, p2, …), counted across both lines so none repeats. */
  programSeq: number
}

export function newLineShared(programSeq = 1): LineShared {
  return { online: undefined, lastSpeaker: undefined, botMessages: [], commandsInFlight: 0, programSeq }
}

/** The talk line listening for one player's reply without its name. */
interface Listen {
  /** The name as the talk line gave it. */
  player: string
  since: number
  until: number
  /** The turn in which it was set; that turn ending doesn't spend it. */
  turn: number | undefined
}

/** A listen past its time is kept this long, for the panel's "its listen had run out". */
const LISTEN_KEPT_MS = 60 * 60_000

/** Which step of the turn this is (recorded in the log entry for each exchange between the two lines). */
export interface TurnAt {
  turn?: number
  step?: number
}

/**
 * The interface between this line and the other one, wired up by agent/lines.ts. The returned text is ready-made for
 * the model to read.
 * The talk line uses the first four, the work line the last one.
 */
export interface LineLinks {
  /**
   * Hands the work line a job (or passes it a message). said is what people said in this turn, attached verbatim;
   * saidBefore: those words were already attached to an earlier message of this turn.
   */
  tell?(text: string, said: SaidEvent[], saidBefore: boolean, at: TurnAt, reports?: ReportsHeard): string
  workerStatus?(detail: boolean): Promise<string>
  stopWork?(reason: string, said: SaidEvent[], at: TurnAt): Promise<string>
  /**
   * The lines in "current state" describing what the work line is doing (it asks the body for its task list once,
   * hence async).
   */
  workerLine?(now: number): Promise<string>
  /**
   * From the work line to the talk line: a report, a question, the words left at the end of a turn, or trouble.
   * waiting: for progress, what it is still waiting for (one sentence).
   */
  toTalk?(kind: WorkerNote, text: string, at: TurnAt, waiting?: string): string
  /**
   * Something from outside happened on this line (not caused by the other line): a routine reached its outcome. The
   * count of consecutive exchanges between the two lines starts over.
   */
  outside?(): void
  /**
   * A work line turn has finished (not halted, and not put back because the model was unavailable): triggers are the
   * events that woke the turn. Used to decide whether the to-do list should wake it.
   */
  ended?(turn: { id: number; triggers: readonly AgentEvent[] }): void
  /** When the debounce or API backoff ends, a to-do reminder is worth a model call only if it is still valid. */
  todoCurrent?(ev: Extract<AgentEvent, { type: 'todo' }>): boolean
  /**
   * This line's helpers (the talk line's ask, the work line's start_helper, helper_status on both): agent/helpers.ts
   * does the work, this only passes it on to the tools.
   */
  helpers?: HelperAccess
  /** The lines in the work line's "current state" about the helpers it sent out; empty when none is thinking. */
  helperLines?(now: number): string
  /** For a bot in a squad (agent/squad.ts): its role, the tools' side of it, and its lines in "Current state". */
  squad?: { role: SquadRole; access: SquadAccess; stateText(): string }
}

/** Result of "write the handoff note now" (a panel endpoint). */
export type CompactNowResult =
  | { ok: false; reason: 'busy' | 'no_model'; message: string }
  | {
      ok: true
      /** Whether the history was changed (always false for dryRun; also false when there was no turn to replace). */
      applied: boolean
      action: CompactResult['action']
      /**
       * The handoff note that was written (the one stored in the history: the existing note merged with these turns).
       * Empty if it wasn't written.
       */
      summary: string
      /** The draft it wrote before the note (only when it used the tags). */
      analysis?: string
      /** Which turns were replaced by the note; null if none. */
      turns: { from: number; to: number; count: number } | null
      /** How many turns were kept as they were. */
      kept: number
      /**
       * How many model calls were made, how many characters it was shown in total, the tokens the API reported
       * (summed over the successful calls), and the total wait (ms, failed calls included).
       */
      calls: number
      inputChars: number
      usage: { inputTokens: number; outputTokens: number }
      ms: number
      summaryChars: number
      /** Limit on the note's length (characters). */
      capChars?: number
      /** Context size before and after (tokens, the number compared with the threshold). */
      tokensBefore: number
      tokensAfter: number
      /** What the first step tidied up. */
      tidied?: { results: number; states: number; charsBefore: number; charsAfter: number }
      /** Why one segment wasn't written (segments already folded in still count). */
      error?: string
    }

/** Result of halting the work line. */
export interface HaltResult {
  /** It interrupted a running turn (and which step that turn was on). */
  turn?: { id: number; step: number }
  /**
   * A tool was running when the halt came: it may create a task after the cancel, so the caller waits for it to
   * return and cancels once more.
   */
  toolRunning: boolean
  /** How many events it hadn't handled yet were dropped. */
  dropped: number
  /** Id of the routine that was stopped. */
  routine?: string
  /**
   * The task the routine was waiting on when it stopped (the routine cancels it itself; see whenRoutineCanceled for
   * when that has been sent).
   */
  routineTask?: string
  /** The interrupted turn has wrapped up (already resolved when no turn was running). */
  settled: Promise<void>
}

/**
 * What a line is doing right now, down to its last few steps (used by worker_status and by that line in the talk
 * line's state).
 */
export interface LinePeek {
  state: AgentState
  /** The last few tool calls in the running turn. */
  steps: { step: number; tool: string; input: string; result: string; isError?: boolean }[]
  /** When and how the last turn ended. */
  lastTurn?: { id: number; endedAt: number; steps: number; how: 'ended' | 'halted' | 'failed' | 'limit' }
  routine?: RoutineView
  /**
   * Tasks it started directly and hasn't seen end (those a routine started aren't here: the running routine already
   * says so); with their type when known.
   */
  trackedTasks: string[]
  taskTypes: Record<string, string>
}

export interface AgentDeps {
  /** Which line: talk or work. */
  line: LineName
  /**
   * What this line still has to be told about the server having loaded another world (agent/lines.ts). Whatever it
   * returns is shown as background at the start of the turn that asked, and is not returned again.
   */
  takeWorldNote?(): string | undefined
  /** State shared by both lines; without it the line gets its own (when testing one line alone). */
  shared?: LineShared
  /** The interface to the other line; without it the tools for handing over jobs and reporting don't work. */
  links?: LineLinks
  /** Recent chat: what it says itself is recorded here; both lines can read it with recent_chat. */
  chatLog?: ChatLog
  /**
   * Short-lived caches of quest book progress and nearby machines, shared by both lines (same body, same quest book);
   * created here when absent.
   */
  caches?: { questProgress: QuestProgressCache; surroundings: SurroundingsCache }
  settings(): AgentSettings
  /** The current model client; undefined when not configured. */
  llm(): LlmClient | undefined
  /**
   * Which provider and model are in use (for people to read, like "Official API / gpt-x"). Recorded in the log every
   * turn for later comparison.
   */
  modelName?(): string | undefined
  /**
   * Whether the current model can see images (a switch on the model). Absent means no: tools with images give only a
   * text description.
   */
  canSeeImages?(): boolean
  /** Keeps a copy of images from tool results for the panel's conversation log; nothing is saved when absent. */
  pictures?: { save(bytes: Buffer, blocks?: unknown, mediaType?: 'image/png' | 'image/jpeg'): string }
  bridge: BridgeApi
  tools: readonly Tool[]
  memory: MemoryAccess & { lines(): MemoryLine[] }
  /** Manuals: the prompt lists the table of contents, and the model reads them with read_manual. */
  manuals: ManualAccess
  /** Local packdata (quest book, item table). Without it the tools that need it ask the server instead. */
  packdata?: PackData
  /** For making its own designs: the program sandbox, blueprint drafts, and images the owner uploaded. */
  design?: DesignWorkspace
  planner?: PlannerWorkspace
  firstPerson?: Pick<FirstPersonRenderer, 'render'>
  /** Limits for routines; defaults when absent (the two durations come from settings). */
  routineLimits?: Partial<RoutineLimits>
  /**
   * Where the full record of every program run (routines, run_program) is written; nothing is written to disk when
   * absent.
   */
  runLogs?: RunLogStore
  /** Feedback book: feedback the model records with report_problem is kept here. */
  feedback?: FeedbackStore
  /** Base methods (store/methods.ts). Without it those two tools don't work and the prompt has no such section. */
  methods?: MethodAccess
  /**
   * The to-do list (store/todo.ts), the same one for both lines. Without it todo doesn't work and "current state" has
   * no list.
   */
  todo?: TodoAccess
  /** Versions of the brain and the body (mod), attached to every feedback book entry. */
  versions?(): { brain: string; mod?: string }
  reminders: ReminderAccess & { list(): PendingReminder[] }
  watchers?: WatcherAccess & { listActive?(line: LineName): ActiveWatcherSummary[] }
  history: HistoryStore
  log: ActivityLog
  /** Tokens used so far today (input + output). */
  todayTokens(): number
  persist?: { load(): PersistedAgentState | undefined; save(state: PersistedAgentState): void }
  timing?: Partial<AgentTiming>
  now?(): number
}

export interface LastCall {
  time: number
  ok: boolean
  durationMs: number
  model?: string
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  errorKind?: string
  error?: string
}

/** Format server-side input transformations (e.g. dropped thinking blocks) for the activity log. */
export function inputTransformationsText(items: readonly InputTransformation[]): string {
  const summary = items.map((t) => `${t.type}${t.path ? ` at ${t.path}` : ''}${t.reason ? ` (${t.reason})` : ''}`).join(', ')
  return items.length === 1
    ? _('The model endpoint applied 1 input transformation: {{summary}}', { summary })
    : _('The model endpoint applied {{count}} input transformations: {{summary}}', { count: items.length, summary })
}

/** The one-line text of a model_call log entry. */
export function modelCallText(call: ActivityModelCall): string {
  const step = call.step ?? '?'
  const what = call.purpose === 'compact' ? _('Compacting history') : call.final ? _('Step {{step}} (wrap-up)', { step }) : _('Step {{step}}', { step })
  if (call.state === 'thinking') return _('{{what}}: the model is thinking…', { what })
  const seconds = _('{{seconds}} s', { seconds: ((call.ms ?? 0) / 1000).toFixed(1) })
  if (call.state === 'failed') return _('{{what}}: the model call failed ({{kind}}, {{seconds}}): {{error}}', { what, kind: call.errorKind ?? 'unknown', seconds, error: call.error ?? '' })
  if (call.state === 'halted') return _('{{what}}: stopped partway through thinking ({{seconds}})', { what, seconds })
  const cache = call.cacheReadTokens !== undefined && call.cacheReadTokens > 0 ? _(' ({{tokens}} from cache)', { tokens: call.cacheReadTokens }) : ''
  const tools = call.toolCalls ?? 0
  const how =
    call.stop === 'tool_calls'
      ? tools === 1
        ? _('wants to call 1 tool')
        : _('wants to call {{count}} tools', { count: tools })
      : call.stop === 'truncated'
        ? _('cut off by the output limit')
        : call.stop === 'end'
          ? _('done talking')
          : _('ended')
  return _('{{what}}: {{seconds}}, {{input}}{{cache}} in / {{output}} out tokens, {{how}}', { what, seconds, input: call.inputTokens ?? '?', cache, output: call.outputTokens ?? '?', how })
}

/** What the model side is doing right now (used by the panel's header). */
export interface ModelState {
  /**
   * idle: no turn is running; thinking: a model call is in progress; tools: the turn isn't over and the tools it
   * asked for are running; outage: the model API is failing and will be tried again after a while.
   */
  state: 'idle' | 'thinking' | 'tools' | 'outage'
  /** The running turn, and which model call of it this is. */
  turn?: number
  step?: number
  /** While thinking: when this call started. */
  since?: number
  /** While thinking: whether this call is a step of a turn or a history compaction. */
  purpose?: 'turn' | 'compact'
  outage?: { failures: number; since: number; nextRetryAt: number; lastError: string }
  lastCall?: LastCall
}

/** The handoff note being written in the background (compacting in the panel's status). */
export interface BackgroundCompaction {
  /** Which turns are being replaced by the note, from, to, and how many. */
  from: number
  to: number
  turns: number
  /** The last turn in the snapshot: when the note is swapped in, turns after this one follow it unchanged. */
  upTo: number
  /** When writing started (epoch ms). */
  since: number
  /**
   * The context is past the hard limit, and this line is waiting for the note before taking the next turn (no turn is
   * running then, but the line is occupied).
   */
  waiting?: true
}

/**
 * What one agent looks like right now. Helpers it starts later each have their own (their own model, turn and
 * routine).
 */
export interface AgentState {
  /** Which line: talk or work. Matches the agent field of log entries. */
  agent: LineName
  model: ModelState
  /**
   * The running turn; null if none. steps is the number of completed model calls; about is what started the turn (one
   * line).
   */
  turn: { id: number; startedAt: number; steps: number; maxSteps: number; about: string } | null
  /** How many queued events are not handled yet. */
  pending: number
  botOnline: boolean | undefined
  /** Only present while a handoff note is being written in the background. */
  compacting?: BackgroundCompaction
}

export interface AgentStatus {
  busy: boolean
  pending: number
  background: number
  botOnline: boolean | undefined
  trackedTasks: string[]
  lastCall?: LastCall
  /** Only present during a model API outage. */
  outage?: { failures: number; since: number; nextRetryAt: number; lastError: string }
  /** The running routine (or the last one that finished). */
  routine?: RoutineView
}

const BACKGROUND_MAX = 60
/**
 * How many recent tool calls a turn's trace keeps, and how much of each call's arguments and result (the feedback
 * book trims further when saving).
 */
const TRACE_CALLS_KEPT = 8
const TRACE_INPUT_CHARS = 400
const TRACE_RESULT_CHARS = 1500
const BOT_MESSAGES_KEPT = 50
/** "What happened recently" keeps at most this many system messages, so spam doesn't crowd it out. */
const BACKGROUND_BOT_MESSAGES_MAX = 10
/**
 * The server sends a string of welcome messages on login; every system message within this long before the online
 * event is taken as a welcome message and dropped.
 */
const JOIN_SPAM_WINDOW_MS = 5000
const SELF_CANCELED_KEPT = 200
const ENDED_SEEN_MAX = 200
/** How much of a turn's cause is kept in the state (one line). */
const ABOUT_CHARS = 100
/** How many characters the log line of a turn's start gives to what set it off. */
const TURN_LINE_CHARS = 200
/** How many recent tool calls of a turn are kept for worker_status, and how much of each result. */
const PEEK_STEPS_KEPT = 8
const PEEK_RESULT_CHARS = 600
/**
 * Talk line: once the brain is a version where "written text doesn't enter the game, speak with say", the history
 * still holds turns from before that (when written text was what it said in public chat).
 * It is told once, as background, in the next turn.
 */
export const TEXT_NOT_SAID_NOTE = N_(
  '[System] The brain has been upgraded: from now on, the text you write is no longer said in the game chat; only your owner sees it, on the panel. To speak in the game, use say (everyone sees it) or whisper (only that person sees it). In the earlier turns in your history, the text you wrote was what was said in public chat.',
)

// The sentence for not_addressed states whether a listen for that player had run out, so notAddressedNote writes it
const NOT_WOKEN_NOTES: Partial<Record<WakeDecision['reason'], string>> = {
  not_owner: N_('Did not wake the model: the speaker is not on the owner list.'),
  other_bot: N_('Did not wake the model: another bot said this.'),
  stale: N_('Did not wake the model: this is an old message from while the connection was down.'),
  bot_offline: N_('Did not wake the model: it is not online right now.'),
  self_canceled: N_('Did not wake the model: this task was canceled by the bot itself (or by the owner on the panel).'),
  failure_streak: N_('Did not wake the model: tasks have failed too many times in a row; waiting for someone to step in.'),
}

/**
 * The turn has reached the step limit: it gets one more step to wrap up, and the turn ends after that step. This text
 * follows the last tool result.
 * speaking lists the tools that still run in that step (talk line: say and whisper, since its text can't enter the
 * game and people there hear it only through these two; the work line has none: the text it writes in that step goes
 * to the talk line). who is the talk line's "who is speaking to you" sentence (talkClosing), placed last so it is
 * closest to where the model starts writing.
 */
function closingNote(max: number, speaking: readonly string[], who?: string): string {
  const what =
    speaking.length > 0
      ? _('In this step only {{tools}} will run (spoken in the game as usual); the text you write is still only for your owner, on the panel. Any other tool you call will not run.', { tools: speaking.join(_(', ')) })
      : _('No tools can be called in this step (any you call will not run); the text you write goes to the talk line, the same as what you leave at the end of a turn.')
  const note = _('[System] This turn has reached the {{max}}-step limit per turn. You get one more step to wrap up; the turn ends after it, and anything unfinished has to wait until you are woken next time. {{what}}', { max, what })
  return `${note}${who ? `\n${who}` : ''}`
}

/** A range of earlier turns, as the compaction lines in the activity log name it. */
function turnRange(r: { from: number; to: number; turns: number }): string {
  return r.turns === 1 ? _('1 earlier turn (turns {{from}}–{{to}})', { from: r.from, to: r.to }) : _('{{turns}} earlier turns (turns {{from}}–{{to}})', { turns: r.turns, from: r.from, to: r.to })
}

/** A tool called in the wrap-up step that isn't in speaking: it is not run, and the result says so. */
function closingRefusal(speaking: readonly string[]): string {
  return `Not executed: this was the one closing step given at the step limit, and in it ${speaking.length > 0 ? `only ${speaking.join(', ')} run` : 'no tools run'}. The turn ended after that step.`
}
/**
 * At most this many images are attached at once within a turn: when a new one is needed, the oldest is replaced by
 * placeholder text.
 * No image survives the end of the turn (see HistoryStore.appendTurn), so this only governs a single turn.
 */
export const LIVE_IMAGES_MAX = 4
const BUDGET_NOTE = N_("[System] Today's model usage has reached its limit; this turn ends here.")
const RESTART_NOTE = N_('The brain has just restarted. The events below arrived before the restart and may have been partly handled already; look at the current state first, then decide whether they still need doing.')
const HALT_NOTE = N_("[System] This turn was stopped here: the body's tasks and routine have been canceled, and no more tools were run after this point.")
/** A line as the subject of a sentence. */
const LINE_SUBJECT: Record<LineName, string> = { talk: N_('The talk line'), work: N_('The work line') }
const NOT_RUN_SHUTDOWN = 'Not executed: the brain is shutting down.'
const NOT_RUN_HALTED = 'Not executed: you were stopped (stop_work) before this call ran.'

/**
 * A task ends only once, so deduplicating by id is enough.
 * Duplicates come from: resumed streams overlapping the live one, reconciliation after a reconnect, and the body
 * sending failed twice when a task fails right at the start.
 */
function taskEndKey(ev: Extract<AgentEvent, { type: 'task_ended' }>): string {
  return ev.task.id
}

/**
 * A handoff note being written in the background: it is written from a snapshot (the note at that time plus the turns
 * up to upTo), and adoptBackground swaps it in once it returns.
 */
interface BackgroundJob {
  /**
   * Number of the last turn in the snapshot: when swapping in, turns in the history with a larger number follow
   * unchanged.
   */
  upTo: number
  /**
   * The history's generation when the snapshot was taken: checked before swapping in; if it changed, the history was
   * replaced as a whole some other way and this note is not used.
   */
  generation: number
  startedAt: number
  /** How many turns this line had started when the snapshot was taken (for counting the turns run meanwhile). */
  turnsAtStart: number
  abort: AbortController
  /** Resolves when it returns (written, failed or stopped alike); never rejects. */
  done: Promise<void>
  /** The result; undefined until it returns. */
  result?: CompactResult
  /**
   * Present once a model call for writing has started: which turns are being written. Absent when only tidying was
   * needed and nothing had to be written.
   */
  writing?: BackgroundCompaction
  /** This line is waiting for it at the end of a turn (the context is past the hard limit). */
  waited?: boolean
}

/** What the compaction log entries add once a background note has returned. */
interface BackgroundNote {
  /** Not written: how many minutes until the next background try. */
  retryMin?: number
  /**
   * Swapped in: seconds from start to swap, how many turns this line ran meanwhile, which new turns were joined on,
   * and the context size before and after.
   */
  swapped?: { waitedSec: number; ran: number; newer: readonly Turn[]; before: number; after: number }
}

/** Resolves when the signal is aborted (at once if it already is). */
function whenAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve()
  return new Promise((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
}

export class Agent {
  private readonly deps: AgentDeps
  private readonly timing: AgentTiming
  /** Which line. */
  readonly line: LineName
  private readonly shared: LineShared
  /** Activity log; every entry this line writes carries the agent field. */
  private readonly log: Pick<ActivityLog, 'add' | 'update'>

  private pending: AgentEvent[] = []
  private inFlight: AgentEvent[] = []
  private background: AgentEvent[] = []
  private running = false
  private stopped = false
  private timer: NodeJS.Timeout | undefined
  private abort: AbortController | undefined
  private idleWaiters: (() => void)[] = []
  /** Those waiting for the running turn to wrap up (used when halting). */
  private turnWaiters: (() => void)[] = []

  /**
   * Talk line: whose reply it is listening for without its name (lower-case name → the listen). It asks with say or
   * whisper (listen); a listen ends when a turn that player's words woke has ended (one set in that very turn stays),
   * or at until. In memory only: a restart ends them. Ones past their time stay until overwritten, so the panel can
   * say that a listen had run out.
   */
  private listens = new Map<string, Listen>()
  private lastHurtWake = 0
  /** How many of our own requests that cancel tasks have not returned yet. */
  private cancelsInFlight = 0
  /** Task ids the body's response listed as "canceled by this request". */
  private selfCanceled: string[] = []
  private failureStreak = 0
  private tracked = new Set<string>()
  /** Type of each tracked task (for people to read; not remembered across a restart, only the id is). */
  private trackedTypes = new Map<string, string>()
  private endedSeen: string[] = []
  /** It spoke in the game during this turn (say, whisper). */
  /**
   * Talk line: since when written text is no longer spoken in the game, and whether it has been told (the fields of
   * the same names in PersistedAgentState).
   */
  private textNotSaidSince: number | undefined
  private textNotSaidTold = true
  /**
   * What people said in this turn (at the start and picked up midway): attached verbatim for the work line when
   * handing over a job or halting.
   */
  private turnSaid: SaidEvent[] = []
  /** Those already attached to a handover in this turn. */
  private turnSaidSent = new Set<SaidEvent>()
  /** Halted (work line): the running turn stops here, without retrying or sending its result out. */
  private halting = false
  /** This work line turn finished (not halted): the layer above is told once wrap-up is done (links.ended). */
  private turnEnded: { id: number; triggers: readonly AgentEvent[] } | undefined
  /** A tool is running. */
  private toolRunning = false
  /**
   * How many events were already joined to the step being thought through and not yet seen by the model (on a halt
   * they count as "dropped", like the queued ones).
   */
  private unseenArrivals = 0
  /** The routine was stopped by the full stop: its outcome is kept only as background and doesn't wake the model. */
  private quietRoutineEnd = false
  /**
   * What tools left going in the background and this line waits for (a command on a computer), with the phrase that
   * names each. quiet: everything was stopped since, so its outcome is kept as background and doesn't wake the model.
   */
  private readonly awaited = new Map<number, { what: string; quiet: boolean }>()
  private awaitedCount = 0
  /** When and how the last turn ended. */
  private lastTurn: LinePeek['lastTurn']
  /** The last few tool calls in the running turn (used by worker_status). */
  private turnSteps: LinePeek['steps'] = []
  /**
   * Short-lived cache of quest book progress (who finished what): several quest book lookups in one turn ask the
   * server only once.
   */
  private readonly questProgress: QuestProgressCache
  /**
   * Which machines and workstations are nearby, remembered for twenty seconds: looking up how to make several things
   * in a row doesn't ask the body each time.
   */
  private readonly surroundings: SurroundingsCache
  /** Background routine (only when there is a sandbox to run programs in). */
  private readonly routine: RoutineRunner | undefined
  /** The running turn (used by the panel's status). */
  private turnNow: { id: number; startedAt: number; steps: number; maxSteps: number; about: string } | undefined
  /** The model call in progress. */
  private thinking: { turn?: number; step?: number; since: number; purpose: 'turn' | 'compact' } | undefined
  /**
   * Recorder of the run_program program that is running (the tools it calls are logged together: one summary entry,
   * with the full record in the record file).
   */
  private programRun: RunRecorder | undefined
  private programCalls = 0
  /**
   * The trace of the running turn: what woke it, which tools it has called so far, which tasks are involved. Attached
   * when the model writes a feedback book entry.
   */
  private turnTrace: { turn: number; instruction: string; calls: FeedbackToolCall[]; tasks: Map<string, FeedbackTask> } | undefined

  private llmFailures = 0
  private outageSince = 0
  private nextRetryAt = 0
  private lastFailureAt = 0
  private lastFailureText = ''
  private outageAnnounced = false
  private lastAnnounce = new Map<string, number>()
  private lastCall: LastCall | undefined
  /**
   * The most recent model call of a turn: the input tokens the API reported and the character estimate of the same
   * request (used to calibrate the measure of context size). Starts afresh after a restart.
   */
  private gauge: ContextGauge | undefined
  /**
   * The panel is trying out a handoff note (the kind that doesn't change the history): interrupted when the process
   * has to stop.
   */
  private dryRun: AbortController | undefined
  /**
   * The handoff note being written in the background (at most one per line). One that has returned but isn't swapped
   * in yet is here too.
   */
  private bg: BackgroundJob | undefined
  /** What the model has already been shown in this line's conversation. */
  private readonly shown = new Shown()
  /**
   * How many times in a row writing the note in the background failed, and the time before which it isn't tried in
   * the background again (timing.backgroundRetryMs).
   */
  private bgFailures = 0
  private bgRetryAt = 0
  /** How many turns this line has started since it was launched. */
  private turnsStarted = 0

  constructor(deps: AgentDeps) {
    this.deps = deps
    this.line = deps.line
    this.shared = deps.shared ?? newLineShared(deps.runLogs?.next('p'))
    this.log = {
      add: (entry) => deps.log.add({ ...entry, agent: this.line }),
      update: (id, patch, opts) => deps.log.update(id, patch, opts),
    }
    this.timing = { ...DEFAULT_TIMING, ...(deps.timing ?? {}) }
    this.questProgress = deps.caches?.questProgress ?? new QuestProgressCache(deps.bridge, () => this.now())
    this.surroundings = deps.caches?.surroundings ?? new SurroundingsCache(() => this.now())
    // Routines move the body: only the work line has them
    this.routine = deps.design && this.line === 'work'
      ? new RoutineRunner({
          design: deps.design,
          bridge: deps.bridge,
          botName: () => this.deps.settings().botName,
          tools: deps.tools,
          context: (onTaskStarted) => {
            // The same context as when the model calls tools; a started task is additionally reported to the routine
            // so that it can wait for that task to end
            const ctx = this.toolContext(this.deps.settings().botName)
            const tell = ctx.hooks.taskStarted
            ctx.hooks = {
              ...ctx.hooks,
              taskStarted: (task) => {
                tell?.(task)
                onTaskStarted(task)
              },
            }
            return ctx
          },
          log: this.log,
          now: () => this.now(),
          ...(deps.runLogs ? { firstNumber: deps.runLogs.next('r') } : {}),
          ended: (view) => this.routineEnded(view),
          cancelTask: async (id) => {
            await this.ownCancel(() => this.deps.bridge.taskCancel(this.deps.settings().botName, id))
          },
          redeliver: (ev) => this.handleEvent(ev),
          // Asked each time a routine starts: the owner sets the default and maximum duration on the panel
          limits: () => {
            const s = this.deps.settings()
            return {
              ...(deps.routineLimits ?? {}),
              ...(s.routineMinutes !== undefined && deps.routineLimits?.wallMs === undefined ? { wallMs: s.routineMinutes * 60_000 } : {}),
              ...(s.routineMaxMinutes !== undefined && deps.routineLimits?.maxWallMs === undefined ? { maxWallMs: s.routineMaxMinutes * 60_000 } : {}),
            }
          },
          ...(deps.runLogs ? { runs: deps.runLogs } : {}),
          // Asked every time: when the owner changes the size limit for a single tool result on the panel, tool
          // results and program return values inside routines follow
          maxResultChars: () => this.limits().toolResultMaxChars,
        })
      : undefined
    const saved = deps.persist?.load()
    if (this.line === 'talk') {
      this.textNotSaidSince = saved?.textNotSaidSince ?? this.now()
      if (saved?.textNotSaidSince !== undefined) this.textNotSaidTold = saved.textNotSaidTold !== false
      else {
        // Data from before that: if the history has turns from that time (when written text was what it said aloud),
        // tell it once in the next turn
        const h = deps.history.get()
        this.textNotSaidTold = h.turns.length === 0 && h.summary.length === 0
        if (!this.textNotSaidTold) {
          this.log.add({ kind: 'info', text: _('Brain upgrade: from this start on, the text the talk line writes is no longer said in the game chat; it is shown only to the owner, on the panel. To speak in the game it uses say or whisper. It will be told once, in its next turn.') })
        }
      }
    }
    if (saved) {
      this.tracked = new Set(saved.tracked)
      this.endedSeen = saved.endedSeen.slice(-ENDED_SEEN_MAX)
      // Lines regenerates to-do reminders from the list and the body as they are at this start; outdated entries are
      // not replayed.
      // A brain from before the squad's bots whispered may have left a "squad" event: there is no such thing any more
      const queue = saved.queue.filter((ev) => ev.type !== 'todo' && (ev as { type: string }).type !== 'squad')
      if (queue.length > 0) {
        this.pending = [
          { type: 'notice', time: this.now(), wake: true, text: t(RESTART_NOTE) },
          ...queue,
        ]
      }
    }
  }

  // ── Public interface ──

  /** Starts working. Events left unhandled before the restart are continued here. */
  start(): void {
    this.stopped = false
    this.schedule()
  }

  /**
   * Stops: interrupts the turn in progress and waits for it to wrap up. Unhandled events are already on disk and
   * continue at the next start.
   */
  async stop(): Promise<void> {
    this.stopped = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.abort?.abort()
    this.dryRun?.abort()
    // Stop the handoff note being written in the background: it is not swapped in or saved (if a turn ends past the
    // threshold after the next start, it is written again)
    this.bg?.abort.abort()
    this.bg = undefined
    // Stop the running routine: cancel the task it is waiting on (waiting at most two seconds for that cancel to be
    // sent), and queue "where it stopped" for handling at the next start
    if (this.routine?.stop('the brain was shut down or restarted', _('the brain stopped or restarted'))) {
      let giveUp: NodeJS.Timeout | undefined
      await Promise.race([this.routine.whenCanceled(), new Promise<void>((resolve) => (giveUp = setTimeout(resolve, 2000)))])
      clearTimeout(giveUp)
    }
    this.persist()
    if (this.running) await new Promise<void>((resolve) => this.idleWaiters.push(resolve))
  }

  /**
   * This line receives an event: log it → wake policy → queue it or keep it as background. agent/lines.ts decides
   * which event goes to which line.
   * logged: the event is already in the log (body events both lines receive are logged once by the work line;
   * exchanges between the lines were logged when sent).
   */
  handleEvent(ev: AgentEvent, opts: { logged?: boolean; background?: boolean } = {}): void {
    const now = this.now()
    // Background only: it doesn't wake the model, which sees it the next time something happens (messages between the
    // lines are delivered this way when the lines would otherwise keep waking each other for nothing)
    if (opts.background) {
      this.pushBackground(ev)
      return
    }
    // A task a routine started: both start and end go to the routine and don't wake the model (the routine logs every
    // step itself, and wakes the model once when it is done)
    if ((ev.type === 'task_ended' || ev.type === 'task_started') && this.routine?.owns(ev.task.id)) {
      if (ev.type === 'task_ended') {
        const key = taskEndKey(ev)
        if (this.endedSeen.includes(key)) return
        this.endedSeen.push(key)
        if (this.endedSeen.length > ENDED_SEEN_MAX) this.endedSeen.splice(0, this.endedSeen.length - ENDED_SEEN_MAX)
        this.tracked.delete(ev.task.id)
        this.trackedTypes.delete(ev.task.id)
        this.persist()
        this.routine.taskEnded(ev.task)
      }
      return
    }
    // An unknown task that arrives while the routine is calling a tool: most likely that call started it and the
    // "started" reply just hasn't been processed yet. The routine holds it first; once its call returns, tasks that
    // are its own stay with it, and others come back here to be handled as usual
    if ((ev.type === 'task_ended' || ev.type === 'task_started') && !this.tracked.has(ev.task.id) && !this.endedSeen.includes(ev.task.id) && this.routine?.hold(ev)) return
    if (ev.type === 'task_ended') {
      const key = taskEndKey(ev)
      if (this.endedSeen.includes(key)) return // received again through resume or reconciliation
      this.endedSeen.push(key)
      if (this.endedSeen.length > ENDED_SEEN_MAX) this.endedSeen.splice(0, this.endedSeen.length - ENDED_SEEN_MAX)
      this.tracked.delete(ev.task.id)
      this.trackedTypes.delete(ev.task.id)
      if (ev.task.state === 'failed') this.failureStreak++
      else if (ev.task.state === 'done') this.failureStreak = 0
    } else if (ev.type === 'task_started') {
      // After a restart only the ids of tracked tasks are remembered: fill in the type when one starts running (so
      // the talk line can be told which task is being waited on)
      if (this.tracked.has(ev.task.id)) this.trackedTypes.set(ev.task.id, ev.task.type)
    } else if (ev.type === 'spawned') {
      this.shared.online = true
      // The string of welcome messages the server sends on login is useless to the model, so remove it from the
      // background.
      // Compare with the event's own time (not with now): events replayed after a disconnect arrive all at once and
      // may be tens of seconds old.
      this.background = this.background.filter(
        (e) => !(e.type === 'bot_message' && e.time <= ev.time && ev.time - e.time <= JOIN_SPAM_WINDOW_MS),
      )
    } else if (ev.type === 'despawned') {
      this.shared.online = false
    } else if (ev.type === 'bot_message') {
      this.shared.botMessages.push({ at: now, text: ev.text })
      if (this.shared.botMessages.length > BOT_MESSAGES_KEPT) this.shared.botMessages.splice(0, this.shared.botMessages.length - BOT_MESSAGES_KEPT)
      // The echo of our own command (from either line): the tool result already has it, so it goes into neither the
      // log nor the background
      if (this.shared.commandsInFlight > 0) return
    }

    const decision = decideWake(ev, this.wakePolicy(), {
      now,
      listening: this.listening(),
      lastHurtWake: this.lastHurtWake,
      canceledBySelf:
        ev.type === 'task_ended' && ev.task.state === 'canceled' && (this.cancelsInFlight > 0 || this.selfCanceled.includes(ev.task.id)),
      failureStreak: this.failureStreak,
      botOnline: this.shared.online,
    })
    if (!opts.logged) this.logEvent(ev, decision)

    if (!decision.wake) {
      this.pushBackground(ev)
      if (decision.reason === 'failure_streak') {
        void this.trouble(
          'failure_streak',
          false,
          _("My tasks have failed several times in a row, so I'm stopping for now until someone takes a look."),
          _("The body's tasks have failed {{count}} times in a row, so the work line no longer wakes up by itself when a task fails (so that it does not keep spinning). The last one: {{last}}. Pass it a message (tell_worker) and it will carry on.", { count: this.failureStreak, last: firstLine(describeEvent(ev), 300) }),
        )
      }
      if (ev.type === 'task_ended' || ev.type === 'halted') this.persist()
      return
    }

    // Someone spoke (talk line), or the talk line handed something over (work line): either way someone has stepped
    // in
    if (isHumanInput(ev) || ev.type === 'told') {
      this.failureStreak = 0
      if (ev.type === 'chat') this.shared.lastSpeaker = ev.player
      else if (ev.type === 'whisper') this.shared.lastSpeaker = ev.from
      // Someone speaks during an API outage: no need to wait out the full backoff, but not earlier than
      // humanRetryGapMs after the last failure
      if (this.llmFailures > 0) {
        const earliest = this.lastFailureAt + this.timing.humanRetryGapMs
        if (earliest < this.nextRetryAt) {
          this.nextRetryAt = earliest
          this.reschedule()
        }
      }
    }
    if (ev.type === 'hurt') this.lastHurtWake = now
    this.pending.push(ev)
    this.persist()
    this.schedule()
  }

  /**
   * After the bridge handshake has succeeded and it is known whether the bot is online (called by agent/lines.ts):
   * check for tasks that ended while disconnected. Only the work line tracks tasks.
   */
  async reconcileTasks(info: { epochChanged: boolean; firstContact?: boolean }): Promise<void> {
    const botName = this.deps.settings().botName
    if (info.epochChanged && !info.firstContact) {
      this.pushBackground({
        type: 'notice',
        time: this.now(),
        wake: false,
        text: _('The game server restarted and the brain has reconnected. The body restarts the tasks that were unfinished before the restart from the beginning by itself: area tasks just carry on, but withdraw takes out another batch, and the load a haul was carrying stays on you.'),
      })
    }
    if (this.tracked.size === 0) return
    try {
      const list = await this.deps.bridge.taskList(botName)
      const live = new Set<string>()
      if (list.active) live.add(list.active.id)
      for (const t of list.queue ?? []) live.add(t.id)
      for (const id of [...this.tracked]) {
        if (live.has(id)) continue
        const ended = (list.recent ?? []).find((t) => t.id === id)
        if (ended && (ended.state === 'done' || ended.state === 'failed' || ended.state === 'canceled')) {
          this.handleEvent({ type: 'task_ended', time: ended.finishedAt ?? this.now(), task: ended })
        } else {
          this.tracked.delete(id)
          this.trackedTypes.delete(id)
          this.handleEvent({
            type: 'notice',
            time: this.now(),
            wake: true,
            text: _('Task {{id}} is no longer in the task list and its outcome is unknown (it may have ended while the connection was down). Look at the current situation with task_status and get_status first.', { id }),
          })
        }
      }
      this.persist()
    } catch {
      /* The bot is offline or the bridge dropped again: reconcile at the next handshake */
    }
  }

  /**
   * Runs a request that makes the body cancel tasks (one of the bot's own tools, or a cancel the owner clicked on the
   * panel).
   * The body sends the "task canceled" event before it answers, so every cancellation received while fn runs counts
   * as intended and doesn't wake the model; the canceled ids listed in the response are recorded too, so receiving
   * them again later (for example on resume) doesn't count either.
   */
  async ownCancel<T extends { ids?: string[]; replaced?: string[] }>(fn: () => Promise<T>): Promise<T> {
    this.cancelStart()
    let ids: readonly string[] = []
    try {
      const result = await fn()
      ids = [...(result.ids ?? []), ...(result.replaced ?? [])]
      return result
    } finally {
      this.cancelEnd(ids)
    }
  }

  private cancelStart(): void {
    this.cancelsInFlight++
  }

  private cancelEnd(ids: readonly string[]): void {
    this.cancelsInFlight = Math.max(0, this.cancelsInFlight - 1)
    this.selfCanceled.push(...ids)
    // Tasks the body's response lists as canceled are no longer "started by it and not finished" (the events have
    // usually arrived already; this is the fallback if they don't, since "it is still waiting for its own task" would
    // otherwise hold forever)
    let dropped = false
    for (const id of ids) {
      dropped = this.tracked.delete(id) || dropped
      this.trackedTypes.delete(id)
    }
    if (dropped) this.persist()
    if (this.selfCanceled.length > SELF_CANCELED_KEPT) this.selfCanceled.splice(0, this.selfCanceled.length - SELF_CANCELED_KEPT)
  }

  /** The owner clicked "stop the routine" on the panel. Returns false when none is running. */
  stopRoutine(): boolean {
    return this.routine?.stop('your owner stopped it on the control panel', _('the owner stopped it on the panel')) ?? false
  }

  /** A routine ended: log it, wake the model, and show it the routine's outcome and log. */
  private routineEnded(view: RoutineView): void {
    this.deps.links?.outside?.()
    const text = describeRoutine(view, this.now())
    const ended =
      view.status === 'done'
        ? _('Routine {{id}} ({{name}}) finished (tool calls: {{calls}}, tasks started: {{tasks}})', { id: view.id, name: view.name, calls: view.calls, tasks: view.actions })
        : _('Routine {{id}} ({{name}}) stopped: {{ending}}', { id: view.id, name: view.name, ending: view.endingText ?? view.ending ?? '' })
    this.log.add({ kind: view.status === 'done' ? 'info' : 'error', text: ended, detail: text, source: 'routine', runId: view.id, ...(view.run ? { run: view.run } : {}) })
    if (this.quietRoutineEnd) {
      // Stopped by the full stop: where it stopped is kept for the model to see later, without waking it for this
      this.pushBackground({ type: 'notice', time: this.now(), wake: false, text: _('Your routine was still running when you were stopped, so it was stopped too (what it did is not undone; the task it was on was canceled):\n{{routine}}', { routine: text }) })
      this.persist()
      return
    }
    if (this.stopped) {
      // The brain is shutting down: save this with the queued events and tell the model after the next start
      this.pending.push({ type: 'notice', time: this.now(), wake: true, text: _('Your routine had not finished when the brain restarted, so it was stopped (what it did is not undone; the task it was on was canceled). Look at its log and the scene, then decide whether to start a new one:\n{{routine}}', { routine: text }) })
      this.persist()
      return
    }
    this.handleEvent({ type: 'notice', time: this.now(), wake: true, text: _('The routine you started has an outcome; read it and decide what to do next (what it did is not undone):\n{{routine}}', { routine: text }) })
  }

  /**
   * A tool called inside a run_program program: only lookup tools are allowed, by the same path as when the model
   * calls one.
   * Each call goes into that program's own run record (run-log.ts): the conversation log gets one summary plus the
   * calls that failed, not two entries per call.
   */
  private async queryFromProgram(name: string, input: unknown, signal?: AbortSignal): Promise<ProgramToolResult> {
    const record = this.programRun
    const n = ++this.programCalls
    const since = this.now()
    record?.waiting(name, input)
    let out: ProgramToolResult
    // A work line program may also report to the talk line as it goes: that changes nothing in the game
    if (!QUERY_TOOLS.includes(name) && !(name === 'report' && this.line === 'work')) {
      // Lists the current names; old names that were merged away can still be called, they just aren't mentioned
      const lookups = QUERY_TOOLS.filter((query) => !LEGACY_TOOLS.some((old) => old.name === query))
      const act = this.line === 'talk' ? 'Acting is the worker line\'s: hand the job over with tell_worker.' : 'To act, start the program with start_routine.'
      out = { ok: false, text: noSuchToolInProgram(name) ?? `${name} cannot be called from run_program: a program there can only look things up (${lookups.join(', ')})${this.line === 'work' ? ' and report to the talk line (report)' : ''}. ${act}` }
    } else {
      const res = await runTool(this.deps.tools, this.toolContext(this.deps.settings().botName, false, signal), name, input, { maxResultChars: this.limits().toolResultMaxChars })
      out = { ok: res.isError !== true, text: res.content, ...(res.data !== undefined ? { data: res.data } : {}) }
    }
    record?.call({ n, tool: name, input, ok: out.ok, text: out.text, ms: this.now() - since })
    return out
  }

  /** The model config changed: reset the API outage backoff and try again right away. */
  notifyConfigChanged(): void {
    if (this.llmFailures > 0) {
      this.nextRetryAt = 0
      this.reschedule()
    }
  }

  status(): AgentStatus {
    const s: AgentStatus = {
      busy: this.running,
      pending: this.pending.length,
      background: this.background.length,
      botOnline: this.shared.online,
      trackedTasks: [...this.tracked],
    }
    if (this.lastCall) s.lastCall = this.lastCall
    const routine = this.routine?.view()
    if (routine) s.routine = routine
    if (this.llmFailures > 0) {
      s.outage = {
        failures: this.llmFailures,
        since: this.outageSince,
        nextRetryAt: this.nextRetryAt,
        lastError: this.lastFailureText,
      }
    }
    return s
  }

  /**
   * What the model side and this turn look like now (used by the panel's header; the same facts as status, arranged
   * by who is doing what).
   */
  state(): AgentState {
    const model: ModelState = { state: 'idle' }
    if (this.thinking) {
      model.state = 'thinking'
      model.since = this.thinking.since
      model.purpose = this.thinking.purpose
      if (this.thinking.turn !== undefined) model.turn = this.thinking.turn
      if (this.thinking.step !== undefined) model.step = this.thinking.step
    } else if (this.turnNow) {
      model.state = 'tools'
      model.turn = this.turnNow.id
      model.step = this.turnNow.steps
    } else if (this.llmFailures > 0) {
      model.state = 'outage'
    }
    if (this.llmFailures > 0) model.outage = { failures: this.llmFailures, since: this.outageSince, nextRetryAt: this.nextRetryAt, lastError: this.lastFailureText }
    if (this.lastCall) model.lastCall = this.lastCall
    const writing = this.bg?.result === undefined ? this.bg?.writing : undefined
    const compacting = writing ? { ...writing, ...(this.bg?.waited === true ? { waiting: true as const } : {}) } : undefined
    return { agent: this.line, model, turn: this.turnNow ? { ...this.turnNow } : null, pending: this.pending.length, botOnline: this.shared.online, ...(compacting ? { compacting } : {}) }
  }

  /**
   * What this line is doing right now, down to the last few steps of the turn (used by worker_status and by the lines
   * about the work line in the talk line's state).
   */
  peek(): LinePeek {
    const routine = this.routine?.view()
    const own = [...this.tracked].filter((id) => !(this.routine?.owns(id) ?? false))
    const taskTypes = Object.fromEntries(own.flatMap((id) => (this.trackedTypes.has(id) ? [[id, this.trackedTypes.get(id)!]] : [])))
    return { state: this.state(), steps: [...this.turnSteps], ...(this.lastTurn ? { lastTurn: this.lastTurn } : {}), ...(routine ? { routine } : {}), trackedTasks: own, taskTypes }
  }

  /**
   * Halt (work line): interrupts the running turn (the model call is aborted, and tools of that step not yet run are
   * not run), drops the queued events, and stops the routine.
   * It needs no cooperation from the model and doesn't wake it: note, the "you were stopped" event, only becomes
   * background that it sees the next time something happens. The caller sends the cancel for the body's tasks
   * (lines.ts).
   */
  halt(note: Extract<AgentEvent, { type: 'halted' }>): HaltResult {
    const dropped = this.pending.splice(0)
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    // Dropped events aren't lost: they are kept as background, so when it next wakes it knows what it hadn't looked
    // at
    for (const ev of dropped) this.pushBackground(ev)
    const turn = this.running && this.turnNow ? { id: this.turnNow.id, step: this.thinking?.step ?? this.turnNow.steps } : undefined
    const toolRunning = this.toolRunning
    // Events already joined to the step it is thinking through but not seen yet: that step is interrupted, so they
    // become background too (runTurn puts them there while wrapping up)
    const unseen = this.running ? this.unseenArrivals : 0
    let settled: Promise<void> = Promise.resolve()
    if (this.running) {
      this.halting = true
      this.abort?.abort()
      settled = new Promise<void>((resolve) => this.turnWaiters.push(resolve))
    }
    const routineNow = this.routine?.isRunning() ? this.routine.view() : undefined
    const routineId = routineNow?.id
    const routineTask = routineNow?.current?.taskId
    this.quietRoutineEnd = true
    try {
      this.routine?.stop('everything was stopped (stop_work)', _('stopped along with everything else'))
    } finally {
      this.quietRoutineEnd = false
    }
    for (const entry of this.awaited.values()) entry.quiet = true
    this.failureStreak = 0
    this.pushBackground(note)
    this.persist()
    this.notifyIdle()
    return { ...(turn ? { turn } : {}), toolRunning, dropped: dropped.length + unseen, ...(routineId !== undefined ? { routine: routineId } : {}), ...(routineTask !== undefined ? { routineTask } : {}), settled }
  }

  /** Whether this line waits for something a tool left going in the background. */
  awaiting(): boolean {
    return this.awaited.size > 0
  }

  /** What it waits for there, a phrase each. */
  awaitingWhat(): string[] {
    return [...this.awaited.values()].map((entry) => entry.what)
  }

  /** The interface for tools that leave something going after their call returns (ToolContext.background). */
  private backgroundAccess(): NonNullable<ToolContext['background']> {
    return {
      start: (what) => {
        const key = ++this.awaitedCount
        this.awaited.set(key, { what, quiet: false })
        return (outcome) => {
          const entry = this.awaited.get(key)
          if (!entry) return
          this.awaited.delete(key)
          this.deps.links?.outside?.()
          this.log.add({ kind: 'info', text: firstLine(outcome, 160), detail: outcome })
          const ev: AgentEvent = { type: 'notice', time: this.now(), wake: !entry.quiet, text: outcome }
          if (entry.quiet) {
            // Stopped by the full stop since: the outcome is there for the model to see later, without waking it
            this.pushBackground(ev)
            this.persist()
          } else if (this.stopped) {
            // The brain is shutting down: saved with the queued events, told after the next start
            this.pending.push(ev)
            this.persist()
          } else {
            this.handleEvent(ev)
          }
        }
      },
    }
  }

  /** The "cancel task" sent when the routine stopped has gone out (or there was none). */
  whenRoutineCanceled(): Promise<void> {
    return this.routine?.whenCanceled() ?? Promise.resolve()
  }

  /**
   * Takes the matching events out of the queue (on an upgrade, moves things like "someone spoke" from the old queue
   * to the talk line).
   */
  takePending(match: (ev: AgentEvent) => boolean): AgentEvent[] {
    const taken = this.pending.filter(match)
    if (taken.length === 0) return []
    this.pending = this.pending.filter((ev) => !match(ev))
    // Only the opening "the brain just restarted" message is left, and it has no meaning any more
    if (this.pending.length === 1 && this.pending[0]!.type === 'notice') this.pending = []
    this.persist()
    return taken
  }

  /** Takes over unhandled events moved from elsewhere (treated like those left from before a restart). */
  adoptPending(events: readonly AgentEvent[]): void {
    if (events.length === 0) return
    if (this.pending.length === 0) this.pending.push({ type: 'notice', time: this.now(), wake: true, text: t(RESTART_NOTE) })
    this.pending.push(...events)
    this.persist()
    this.schedule()
  }

  /** No turn is running and nothing is queued for handling. */
  idle(): boolean {
    return this.isIdle()
  }

  /**
   * Resolves when no turn is running, nothing is queued, and no handoff note is being written in the background. For
   * tests.
   */
  whenIdle(): Promise<void> {
    if (this.isIdle() && this.bg === undefined) return Promise.resolve()
    return new Promise((resolve) => this.idleWaiters.push(resolve))
  }

  // ── Scheduling ──

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now()
  }

  private isIdle(): boolean {
    return !this.running && this.timer === undefined && (this.pending.length === 0 || this.stopped)
  }

  private notifyIdle(): void {
    if (!this.isIdle() || this.bg !== undefined) return
    const waiters = this.idleWaiters
    this.idleWaiters = []
    for (const w of waiters) w()
  }

  private schedule(): void {
    if (this.stopped || this.running || this.timer !== undefined || this.pending.length === 0) return
    const now = this.now()
    let wait = Math.max(this.timing.debounceMs, this.nextRetryAt - now)
    // It just died: decide after the body has respawned, so the state snapshot has the position and health after the
    // respawn
    for (const ev of this.pending) {
      if (ev.type === 'death') wait = Math.max(wait, ev.time + this.timing.afterDeathDelayMs - now)
    }
    this.timer = setTimeout(() => {
      this.timer = undefined
      void this.startTurn()
    }, wait)
  }

  private reschedule(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.schedule()
  }

  private async startTurn(): Promise<void> {
    if (this.running || this.stopped) return
    if (this.pending.length === 0) {
      this.notifyIdle()
      return
    }
    this.running = true
    try {
      await this.runTurn()
    } catch (e) {
      // Getting here is a fault in the program itself, not in the model or the game. Log it, and don't let one failed
      // turn take the process down.
      this.log.add({ kind: 'error', text: _('This turn hit an internal error: {{error}}', { error: e instanceof Error ? (e.stack ?? e.message) : String(e) }) })
      this.background = [...this.inFlight, ...this.background].slice(-BACKGROUND_MAX)
      this.inFlight = []
    } finally {
      this.running = false
      this.halting = false
      this.toolRunning = false
      this.unseenArrivals = 0
      this.abort = undefined
      this.turnNow = undefined
      this.thinking = undefined
      this.turnSteps = []
      this.turnSaid = []
      this.turnSaidSent.clear()
      this.persist()
      for (const w of this.turnWaiters.splice(0)) w()
      // The background handoff note returned only after this turn's last step: the line is free now, so swap it in
      this.adoptBackground()
      this.schedule()
      this.notifyIdle()
      const ended = this.turnEnded
      this.turnEnded = undefined
      if (ended) this.deps.links?.ended?.(ended)
    }
  }

  // ── One turn of decisions ──

  private async runTurn(): Promise<void> {
    const settings = this.deps.settings()
    const startedAt = this.now()
    const triggers = this.pending.splice(0)
    const background = this.background.splice(0)
    this.inFlight = triggers
    const talk = this.line === 'talk'
    const links = this.deps.links
    // Whether someone was speaking to it at the start of this turn (whether the talk line should say so when the
    // model is unavailable), and whether that person is in the game (whether to say it in the game)
    const humanTriggered = triggers.some(isHumanInput)
    const fromGame = (): boolean => triggers.some((e) => e.type === 'chat' || e.type === 'whisper')
    this.turnSaid = triggers.filter(isHumanInput)
    this.turnSaidSent.clear()
    this.turnSteps = []

    // This turn can't run: keep the events as background, to show the model the next time something happens
    const giveBack = () => {
      this.background = [...background, ...triggers, ...this.background].slice(-BACKGROUND_MAX)
      this.inFlight = []
    }
    // Not one step of this turn went through: put everything back as it was and retry later
    const requeue = () => {
      this.pending = [...triggers, ...this.pending]
      this.background = [...background, ...this.background].slice(-BACKGROUND_MAX)
      this.inFlight = []
    }

    // A turn uses the same model from start to finish: a switch made on the panel midway takes effect next turn
    const llm = this.deps.llm()
    const modelName = this.deps.modelName?.()
    const canSee = this.deps.canSeeImages?.() === true
    if (!llm) {
      this.log.add({ kind: 'error', text: _('{{line}} has no model service available yet, so these events cannot be handled. Add one and select it in the "Models" section of the panel\'s "Settings" page.', { line: t(LINE_SUBJECT[this.line]) }) })
      if (!talk || humanTriggered) {
        await this.trouble(
          'no_model',
          fromGame(),
          _("I'm not connected to a model yet, so I can't think right now. Someone needs to set one up on the panel."),
          _('The work line has no model available yet (none is selected for it in the "Models" section of the panel\'s "Settings" page), so what was handed to it has not been handled and the body will not move.'),
        )
      }
      giveBack()
      return
    }
    if (this.overBudget(settings)) {
      this.log.add({ kind: 'error', text: _("Today's token usage has reached its limit ({{limit}}, the two lines together); these events were not handled.", { limit: settings.dailyTokenLimit }) })
      // The work line doesn't report it separately: the budget is shared by both lines, so the talk line can't think
      // now either
      if (talk && humanTriggered) await this.trouble('budget', fromGame(), _("I've used up today's model allowance. Let's pick this up tomorrow, or ask my owner to raise the limit on the panel."), '')
      giveBack()
      return
    }

    // If a background handoff note has returned, swap it in first, so the whole turn uses the new history
    this.adoptBackground()
    this.shown.begin(this.deps.history.generation())
    this.abort = new AbortController()
    const signal = this.abort.signal
    // The state lists only the reminders this line set itself: a reminder that comes due wakes the line that set it
    const activeWatchers = this.deps.watchers?.listActive?.(this.line) ?? []
    const snapshot = await buildSnapshot(this.deps.bridge, settings.botName, this.deps.reminders.list().filter((r) => (r.line ?? 'talk') === this.line), startedAt, this.shown.todoText(this.deps.todo?.list() ?? [], startedAt), activeWatchers)
    if (snapshot.online !== undefined) this.shared.online = snapshot.online
    // A to-do reminder is not an order from the owner: between queueing and the actual call the item may have been
    // put on hold, the bot may have gone offline, or new work may have arrived. Drop only the outdated reminder;
    // other events in the batch are handled as usual.
    for (let i = triggers.length - 1; i >= 0; i--) {
      const ev = triggers[i]!
      if (ev.type === 'todo' && (!snapshot.bodyIdle || this.tracked.size > 0 || this.routine?.isRunning() || this.awaited.size > 0 || !links?.todoCurrent?.(ev))) triggers.splice(i, 1)
    }
    if (triggers.length === 0) {
      giveBack()
      return
    }
    const turnId = this.deps.history.newTurnId()
    this.turnsStarted++
    // Which manuals' original text is still in the history: those cut by compaction or changed by the owner don't
    // count, and the model reads them again when it needs them
    const manuals = this.deps.manuals.list()
    const manualLine = manualStatusLine(manuals, manualsInContext(this.priorMessages(), manuals), this.line)
    // The talk line sees what the work line is doing in every turn, so it can answer "what are you doing" without
    // calling a tool
    const workerLine = talk ? await links?.workerLine?.(startedAt) : undefined
    const plansLine = await savedPlansLine(this.deps.planner?.store)
    const helperLines = talk ? undefined : links?.helperLines?.(startedAt)
    const stateText = [snapshot.text, talk ? this.listenLine(startedAt) : undefined, workerLine, helperLines, links?.squad?.stateText(), plansLine, manualLine].filter((part) => part !== undefined && part.length > 0).join('\n')
    // Talk line: in the first turn after the upgrade, the background tells it that written text is no longer spoken
    // in the game (only once, see textNotSaidTold)
    const worldNote = this.deps.takeWorldNote?.()
    const shownBackground: AgentEvent[] = [
      ...(worldNote !== undefined ? [{ type: 'notice' as const, time: startedAt, wake: false, text: worldNote }] : []),
      ...(talk && !this.textNotSaidTold ? [{ type: 'notice' as const, time: startedAt, wake: false, text: t(TEXT_NOT_SAID_NOTE) }] : []),
      ...background,
    ]
    // Talk line: the last sentence of the message states who spoke to it in this turn, where, and who can see the
    // text it writes (closest to where it starts writing)
    // Once written, the system prompt stays fixed; what changes later is written at the start of the turn
    const { system, changes } = this.shown.system({
      line: this.line,
      persona: settings.persona,
      botName: settings.botName,
      aliases: settings.aliases,
      owners: settings.owners,
      memory: this.deps.memory.lines(),
      manuals,
      ...(this.deps.packdata?.guide ? { guide: { pages: this.deps.packdata.guide.size } } : {}),
      ...(settings.environment ? { environment: settings.environment } : {}),
      ...(this.deps.methods ? { methods: this.deps.methods.list() } : {}),
      ...(settings.lineSteps ? { steps: settings.lineSteps } : {}),
      ...(links?.squad ? { squad: links.squad.role, ...(settings.job ? { job: settings.job } : {}) } : {}),
    })
    const userText = composeTurnMessage(triggers, shownBackground, stateText, startedAt, talk ? talkClosing(triggers) : undefined, changes)
    const turnMessages: Message[] = [{ role: 'user', content: [{ type: 'text', text: userText }] }]
    // One event gets the whole line; several share it
    const room = Math.max(60, Math.floor(TURN_LINE_CHARS / Math.max(1, triggers.length)))
    const events = triggers.map((e) => eventHeadline(e, room)).join(_('; '))
    this.log.add({
      kind: 'turn',
      turn: turnId,
      text: modelName
        ? _('Turn {{turn}} started ({{model}}): {{events}}', { turn: turnId, model: modelName, events })
        : _('Turn {{turn}} started: {{events}}', { turn: turnId, events }),
      detail: userText,
    })
    this.turnTrace = { turn: turnId, instruction: triggers.map((e) => eventLine(e, startedAt)).join('\n'), calls: [], tasks: new Map() }
    this.turnNow = { id: turnId, startedAt, steps: 0, maxSteps: settings.maxSteps, about: triggers[0] ? eventHeadline(triggers[0], ABOUT_CHARS) : '' }
    for (const ev of triggers) if (ev.type === 'task_ended' || ev.type === 'task_started') this.traceTask(ev.task)

    // The tool list depends on the line and on this turn's model: tools that show images go only to models that can
    // see them; library functions aren't in the list but in the index after run_program's description
    // Only the loaded tools are in the list; the rest are found with find_tools (tools/roster.ts). Where the model API
    // loads a found tool's definition itself, the deferred definitions go along for it to load from
    const lineSpecs = lineToolSpecs(this.deps.tools, { canSee, line: this.line, foundBy: llm.loadsFoundTools ? 'reference' : 'call' })
    const toolSpecs = lineSpecs.tools
    const deferredTools = llm.loadsFoundTools ? lineSpecs.deferred : []
    // What still runs in the wrap-up step after the step limit: this line's tools for speaking in the game (say and
    // whisper for the talk line; none for the work line)
    const speaking = [...toolSpecs, ...lineSpecs.deferred].filter((t) => SPEAKING_TOOLS.includes(t.name)).map((t) => t.name)
    const ctx = this.toolContext(settings.botName, canSee, signal)
    let prior = this.priorMessages()
    let finalText = ''
    /** The last text it wrote in this turn (when the wrap-up step has no text, this is what the talk line is told). */
    let lastText = ''
    let steps = 0
    let hitLimit = false
    /**
     * The step limit is reached: the next step is the extra wrap-up (only tools in speaking run, others are refused),
     * and the turn ends after it.
     */
    let closing = false
    let compactedForContext = false

    const saveTurn = () => {
      this.deps.history.appendTurn({ id: turnId, startedAt, messages: turnMessages })
      this.shown.commit()
      this.inFlight = []
    }
    const appendNote = (note: string) => {
      const last = turnMessages[turnMessages.length - 1]
      if (last && last.role === 'user') last.content.push({ type: 'text', text: note })
    }

    // Once a step's tool results are complete and before the next model call: join events that arrived meanwhile,
    // which would otherwise start another turn, after the tool results.
    // Otherwise whatever people or the talk line say during the thirty to fifty seconds it works can only queue until
    // the turn is completely over; it is always one beat late, and does over again what it just did.
    // Events joined in belong to this turn (saved to disk like the ones at the start: a crash and restart loses none,
    // and no separate turn is started for them).
    let unanswered: { events: AgentEvent[]; part: TextPart } | undefined
    const absorbArrivals = (): void => {
      const last = turnMessages[turnMessages.length - 1]
      if (this.pending.length === 0 || !last || last.role !== 'user') return
      const events = this.pending.splice(0)
      const part: TextPart = { type: 'text', text: composeArrivals(events, this.now(), talk && events.some(isHumanInput) ? talkClosing(events) : undefined) }
      last.content.push(part)
      triggers.push(...events)
      unanswered = { events, part }
      this.unseenArrivals = events.length
      this.turnSaid.push(...events.filter(isHumanInput))
      if (this.turnTrace) this.turnTrace.instruction += `\n${events.map((e) => eventLine(e, this.now())).join('\n')}`
      for (const ev of events) if (ev.type === 'task_ended' || ev.type === 'task_started') this.traceTask(ev.task)
      const passed =
        events.length === 1
          ? _('1 event that arrived during this step was passed to the model after the tool results (it counts as part of this turn; no new turn is started).')
          : _('{{count}} events that arrived during this step were passed to the model after the tool results (they count as part of this turn; no new turn is started).', { count: events.length })
      this.log.add({ kind: 'info', turn: turnId, text: passed, detail: part.text })
      this.persist()
    }
    // Joined in but never seen by the model (the call failed, or the process is stopping): take them out of this turn
    // and put them back unchanged at the front of the queue.
    // On a halt they don't go back to the queue (that would wake it at once to carry on): they are kept as
    // background.
    const returnUnanswered = (): void => {
      if (!unanswered) return
      const { events, part } = unanswered
      unanswered = undefined
      this.unseenArrivals = 0
      const last = turnMessages[turnMessages.length - 1]
      if (last && last.role === 'user') last.content = last.content.filter((p) => p !== part)
      for (const ev of events) {
        const at = triggers.indexOf(ev)
        if (at >= 0) triggers.splice(at, 1)
      }
      this.turnSaid = this.turnSaid.filter((ev) => !events.includes(ev))
      if (this.halting) for (const ev of events) this.pushBackground(ev)
      else this.pending.unshift(...events)
      this.persist()
    }
    // Halted (work line): the steps taken stay in the history with a note that it stopped here; if not one step was
    // completed, the events to handle become background and are not redone
    const haltedHere = (): void => {
      if (steps > 0) {
        appendNote(t(HALT_NOTE))
        saveTurn()
      } else {
        giveBack()
      }
      this.lastTurn = { id: turnId, endedAt: this.now(), steps, how: 'halted' }
      const calls = modelCallsText(steps)
      this.log.add({ kind: 'turn', turn: turnId, text: modelName ? _('Turn {{turn}} was stopped ({{calls}}, {{model}})', { turn: turnId, calls, model: modelName }) : _('Turn {{turn}} was stopped ({{calls}})', { turn: turnId, calls }) })
      this.turnNow = undefined
    }

    for (;;) {
      if (this.halting) return haltedHere()
      if (steps > 0 && this.overBudget(settings)) {
        appendNote(t(BUDGET_NOTE))
        this.log.add({ kind: 'error', turn: turnId, text: _("Today's token usage has reached its limit; this turn ends early.") })
        break
      }
      // The wrap-up step takes no newly arrived events: it can't act in that step (the talk line can only speak, the
      // work line can only write), so joining them would count them as handled by this turn.
      // They stay in the queue and start another turn after this one
      if (steps > 0 && !closing) absorbArrivals()
      // A finished background handoff note is not swapped in mid-turn: it waits until the turn ends (the finally of
      // startTurn), so it doesn't break this turn's prompt cache and thinking blocks.

      let result: GenerateResult
      try {
        // The wrap-up step still sends the whole tool list (every tool called in the history stays defined, and the
        // prompt cache stays valid); which ones will run is written at the end of the message. A tool not available
        // in this step (all of them for the work line) isn't run, and the result says so. tool_choice isn't used to
        // block them: some upstreams accept only auto and answer 400 to the whole request for any other value, which
        // would leave this line stuck halfway
        let request: GenerateRequest = { system, messages: [...prior, ...keepLatestImages(turnMessages, LIVE_IMAGES_MAX)], tools: toolSpecs, ...(deferredTools.length > 0 ? { deferredTools } : {}), lasting: true, signal }
        // A model whose window is set: a server that drops what does not fit says nothing about it, so the request is
        // measured here, and the history compacted once before a call that would not fit
        const requestMax = this.limits(settings).requestMax
        if (requestMax !== undefined && !compactedForContext && requestTokens(request, this.gauge) > requestMax && prior.length > 0) {
          compactedForContext = true
          this.log.add({ kind: 'info', turn: turnId, text: _("The next request would be about {{tokens}} tokens, more than fits the model's context window with room for its reply ({{max}}); compacting the history first.", { tokens: requestTokens(request, this.gauge), max: requestMax }) })
          await this.forceCompact(this.compactor(llm, turnId), signal)
          prior = this.priorMessages()
          request = { ...request, messages: [...prior, ...keepLatestImages(turnMessages, LIVE_IMAGES_MAX)] }
        }
        result = await this.callModel(llm, request, { purpose: 'turn', turn: turnId, step: steps + 1, ...(closing ? { final: true } : {}) })
      } catch (e) {
        returnUnanswered()
        if (!(e instanceof LlmError)) throw e
        if (e.kind === 'aborted') {
          if (this.halting) return haltedHere()
          // The process is stopping. What was done stays in the history; the triggering events are still in the saved
          // queue and are handled after the next start.
          if (steps > 0) this.deps.history.appendTurn({ id: turnId, startedAt, messages: turnMessages })
          return
        }
        if (e.kind === 'context_length' && !compactedForContext) {
          compactedForContext = true
          this.log.add({ kind: 'info', turn: turnId, text: _('The model says the context is too long; compacting the history first, then trying again.') })
          await this.forceCompact(this.compactor(llm, turnId), signal)
          prior = this.priorMessages()
          continue
        }
        await this.onModelFailure(e, fromGame())
        this.lastTurn = { id: turnId, endedAt: this.now(), steps, how: 'failed' }
        if (steps === 0) {
          requeue()
        } else if (e.kind === 'context_length') {
          // This turn alone is too long; storing it would only make every later turn fail
          giveBack()
          this.log.add({ kind: 'error', turn: turnId, text: _("This turn's own content is larger than the model's context, so the turn was given up.") })
        } else {
          saveTurn()
          this.pending.unshift({
            type: 'notice',
            time: this.now(),
            wake: true,
            text: _('The last turn broke off partway through on a model interface error. Look at the current state and the tasks first, then decide whether to carry on.'),
          })
        }
        return
      }
      steps++
      if (this.turnNow) this.turnNow.steps = steps
      if (!this.textNotSaidTold) {
        this.textNotSaidTold = true
        this.persist()
      }
      unanswered = undefined
      this.unseenArrivals = 0

      turnMessages.push(result.message)
      const text = textOf(result.message.content).trim()
      const calls = result.message.content.filter((p) => p.type === 'tool_call')
      // Written text doesn't enter the game: the talk line's is only for the owner on the panel (when the owner
      // speaks from the panel, this is the reply; in the game it speaks with say and whisper), and the work line's
      // only goes to the log (the text left at the end of a turn is also sent to the talk line)
      if (text.length > 0) this.log.add(talk ? { kind: 'reply', turn: turnId, step: steps, who: settings.botName, text } : { kind: 'model_text', turn: turnId, step: steps, text })
      // The talk line's written text also goes into the chat record (recent_chat): the work line can look up what the
      // owner said on the panel and how she replied
      if (talk && text.length > 0) this.deps.chatLog?.add({ time: this.now(), kind: 'replied', who: settings.botName, text })
      if (text.length > 0) lastText = text
      if (calls.length === 0) {
        finalText = text
        break
      }

      const results: UserPart[] = []
      for (const made of calls) {
        // A call through use_tool is logged, judged and traced as the call it stands for, with the input as it is run
        const actual = made.invalid ? made : callAsRun(this.deps.tools, made.name, made.input)
        const call = { ...made, name: actual.name, input: actual.input }
        // Panel log: when it fits on one line, no "details" are attached
        const argsLine = compactJson(call.invalid ? call.invalid.raw : call.input, 160)
        const callEntry: ActivityInput = { kind: 'tool_call', turn: turnId, step: steps, source: 'model', who: call.name, text: argsLine }
        if (call.invalid) callEntry.detail = call.invalid.raw
        else if (argsLine.endsWith('…')) callEntry.detail = JSON.stringify(call.input, null, 2)
        this.log.add(callEntry)
        let res: ToolResult
        if (signal.aborted) {
          res = { content: this.halting ? NOT_RUN_HALTED : NOT_RUN_SHUTDOWN, isError: true }
        } else if (closing && !speaking.includes(call.name)) {
          res = { content: closingRefusal(speaking), isError: true }
        } else if (result.stopReason === 'max_tokens') {
          res = {
            content:
              'Not executed: your reply was cut off by the output length limit, so these arguments may be incomplete. Call the tool again with shorter arguments.',
            isError: true,
          }
        } else if (call.invalid) {
          res = {
            content: `Not executed: the arguments were not valid JSON (${call.invalid.reason}). You sent: ${clip(call.invalid.raw, 300)}\nCall the tool again with valid JSON arguments.`,
            isError: true,
          }
        } else {
          // runTool also finds names that aren't in the list (library functions, old names merged away, image tools
          // when it can't see images) and runs them as usual; the other line's business (the talk line calling
          // something that moves the body, the work line calling something that speaks to players) isn't run, and the
          // result says whose it is
          this.toolRunning = true
          try {
            res = await runTool(this.deps.tools, ctx, call.name, call.input, { maxResultChars: this.limits(settings).toolResultMaxChars })
          } finally {
            this.toolRunning = false
          }
        }
        if (call.name === 'todo' && !res.isError) this.shown.sawTodo(res.content, this.deps.todo?.list() ?? [], this.now())
        this.turnTrace.calls.push({
          tool: call.name,
          input: compactJson(call.invalid ? call.invalid.raw : call.input, TRACE_INPUT_CHARS),
          result: res.content.slice(0, TRACE_RESULT_CHARS),
          ...(res.isError ? { isError: true } : {}),
        })
        if (this.turnTrace.calls.length > TRACE_CALLS_KEPT) this.turnTrace.calls.shift()
        this.turnSteps.push({ step: steps, tool: call.name, input: compactJson(call.invalid ? call.invalid.raw : call.input, 200), result: res.content.slice(0, PEEK_RESULT_CHARS), ...(res.isError ? { isError: true } : {}) })
        if (this.turnSteps.length > PEEK_STEPS_KEPT) this.turnSteps.shift()
        const entry: ActivityInput = { kind: 'tool_result', turn: turnId, step: steps, source: 'model', who: call.name, text: firstLine(res.content, 160) }
        if (entry.text !== res.content) entry.detail = res.content
        if (res.isError) entry.isError = true
        const images = res.images ?? []
        // Keep a copy of the image for the panel (the owner can see it even when the model can't)
        if (images.length > 0 && this.deps.pictures) {
          try {
            entry.pictures = images.map((image) => this.deps.pictures!.save(image.data, image.blocks, image.mediaType))
            const scenes = entry.pictures.filter((_, n) => images[n]!.blocks !== undefined)
            if (scenes.length > 0) entry.scenes = scenes
          } catch (e) {
            this.log.add({ kind: 'error', turn: turnId, text: _('The picture in the tool result could not be saved (the panel cannot show it): {{error}}', { error: errorText(e) }) })
          }
        }
        this.log.add(entry)
        const part: ToolResultPart = res.isError
          ? { type: 'tool_result', toolCallId: call.id, content: res.content, isError: true }
          : { type: 'tool_result', toolCallId: call.id, content: res.content }
        if (res.toolReferences && res.toolReferences.length > 0) part.toolReferences = res.toolReferences
        // Images go only to models that can see them; they stay with this turn only and are replaced by a placeholder
        // sentence when stored in the history
        if (canSee && images.length > 0) part.images = images.map((image) => ({ label: image.label, mediaType: image.mediaType, data: image.data.toString('base64') }))
        results.push(part)
      }
      turnMessages.push({ role: 'user', content: results })

      if (signal.aborted) {
        if (this.halting) return haltedHere()
        this.deps.history.appendTurn({ id: turnId, startedAt, messages: turnMessages })
        return
      }
      // The wrap-up step is the last step (tools it called in that step already got a truthful result above)
      if (closing) {
        finalText = text
        break
      }
      // The step limit is reached: no more work, but one more step to wrap up, since otherwise it may be halfway
      // through, or even done, and people hear nothing at all
      // (the talk line's text can't enter the game, so it speaks through say and whisper; the work line's text goes
      // to the talk line). The limit itself doesn't change
      if (steps >= settings.maxSteps) {
        hitLimit = true
        closing = true
        const note = closingNote(settings.maxSteps, speaking, talk ? talkClosing(triggers) : undefined)
        appendNote(note)
        this.log.add({
          kind: 'error',
          turn: turnId,
          text:
            speaking.length > 0
              ? _('Reached the {{max}}-step limit per turn; this turn is cut short. It gets one more step to wrap up (only {{tools}} will run, and the text it writes is for the owner on the panel), then the turn ends.', { max: settings.maxSteps, tools: speaking.join(_(', ')) })
              : _('Reached the {{max}}-step limit per turn; this turn is cut short. It gets one more step to wrap up (no tools can be called, and what it writes goes to the talk line), then the turn ends.', { max: settings.maxSteps }),
          detail: note,
        })
      }
    }

    saveTurn()

    // A listen is spent once a turn that player's words woke has ended: they were heard. One it set in this very turn
    // (it asked them something again) stays.
    for (const ev of triggers) {
      const name = ev.type === 'chat' ? ev.player.toLowerCase() : ev.type === 'whisper' ? ev.from.toLowerCase() : undefined
      if (name !== undefined && this.listens.get(name) !== undefined && this.listens.get(name)!.turn !== turnId) this.listens.delete(name)
    }

    // Whether the wrap-up step was made (there is none when today's usage hits its limit right after the step limit)
    const closed = hitLimit && steps > settings.maxSteps
    this.lastTurn = { id: turnId, endedAt: this.now(), steps, how: hitLimit ? 'limit' : 'ended' }
    // For a turn that hit the limit, the facts go after the colon of the closing sentence (the panel draws it at the
    // head of the turn)
    const ending = !hitLimit
      ? undefined
      : closed
        ? _('reached the {{max}}-step limit per turn; step {{step}} was the wrap-up', { max: settings.maxSteps, step: steps })
        : _('reached the {{max}}-step limit per turn; no wrap-up', { max: settings.maxSteps })
    const calls = modelCallsText(steps)
    const ended =
      ending === undefined
        ? modelName
          ? _('Turn {{turn}} ended ({{calls}}, {{model}})', { turn: turnId, calls, model: modelName })
          : _('Turn {{turn}} ended ({{calls}})', { turn: turnId, calls })
        : modelName
          ? _('Turn {{turn}} ended ({{calls}}, {{model}}): {{ending}}', { turn: turnId, calls, model: modelName, ending })
          : _('Turn {{turn}} ended ({{calls}}): {{ending}}', { turn: turnId, calls, ending })
    this.log.add({ kind: 'turn', turn: turnId, text: ended })
    this.turnNow = undefined
    // The work line doesn't speak to players: the text it leaves in this turn goes to the talk line, which decides
    // how to tell people. A turn cut off by the step limit is reported to the talk line too.
    // Only when it has stopped (no task of its own on the body, no routine, nothing waiting to be handled) is the
    // talk line woken; when it is just waiting for its own task or routine to end (which will wake it to carry on),
    // the text is delivered as background only. Otherwise the talk line would think it had stopped halfway and come
    // back to urge it on, and the two lines would wake each other endlessly.
    if (!talk) {
      if (hitLimit) {
        links?.toTalk?.('trouble', this.limitReport(settings.maxSteps, closed, finalText, lastText), { turn: turnId, step: steps })
      } else if (finalText.length > 0) {
        const waiting = this.stillGoing()
        if (waiting !== undefined) links?.toTalk?.('progress', finalText, { turn: turnId, step: steps }, waiting)
        else links?.toTalk?.('result', finalText, { turn: turnId, step: steps })
      }
      // The layer above is told only after this turn's wrap-up (history compaction) is done too and the line is
      // really idle (the finally of startTurn)
      this.turnEnded = { id: turnId, triggers }
    }
    await this.maybeCompact(llm, settings, signal, turnId)
  }

  /**
   * A work line turn hit the step limit: what the program tells the talk line on its behalf. It says the turn was cut
   * off, attaches verbatim what it wrote in the wrap-up step (where it can't call tools), or the last text of the
   * turn when that step has none, and says whether it is still waiting for its own task or routine (whose end will
   * wake it) or has stopped.
   */
  private limitReport(max: number, closed: boolean, finalText: string, lastText: string): string {
    const said = !closed
      ? lastText
        ? _("It was given no wrap-up step (today's model usage reached its limit); the last thing it wrote this turn: {{text}}", { text: lastText })
        : _("It was given no wrap-up step (today's model usage reached its limit).")
      : finalText.length > 0
        ? _('What it wrote in the wrap-up step (with no tools): {{text}}', { text: finalText })
        : lastText
          ? _('It wrote nothing in the wrap-up step; the last thing it wrote this turn: {{text}}', { text: lastText })
          : _('It wrote nothing in the wrap-up step, and left no other text this turn.')
    const waiting = this.stillGoing()
    const now = waiting !== undefined ? _('It is still working ({{waiting}}); when these end it is woken by itself and carries on.', { waiting })
      : this.deps.todo?.list().some((i) => i.state === 'open') ? _('It has stopped; the todo list still has open items, so it will be woken automatically to carry on.')
      : _('It has stopped (no task of its own on the body, no routine running); to have it carry on, pass it a message (tell_worker).')
    return _('The work line reached the {{max}}-step limit per turn this turn and was cut short. {{said}}\n{{now}}', { max, said, now })
  }

  /**
   * Whether this line's business is unfinished: a task it started hasn't ended, its routine is still running, or
   * something just arrived for it to handle. When any of these ends or arrives, it is woken to carry on by itself.
   * Returns what it is waiting for when unfinished (one sentence for the talk line); undefined when it has really
   * stopped.
   */
  private stillGoing(): string | undefined {
    const parts: string[] = []
    const routine = this.routine?.isRunning() ? this.routine.view() : undefined
    const own = [...this.tracked].filter((id) => !(this.routine?.owns(id) ?? false))
    if (own.length > 0) {
      const tasks = own.map((id) => {
        const type = this.trackedTypes.get(id)
        return type !== undefined ? _('{{id}} ({{type}})', { id, type }) : id
      }).join(_(', '))
      parts.push(own.length === 1 ? _('waiting for the task it started to end: {{tasks}}', { tasks }) : _('waiting for the tasks it started to end: {{tasks}}', { tasks }))
    }
    if (routine) parts.push(_('its routine {{id}} ({{name}}) is running in the background', { id: routine.id, name: routine.name }))
    for (const entry of this.awaited.values()) parts.push(_('waiting for {{what}}', { what: entry.what }))
    if (this.pending.length > 0) parts.push(this.pending.length === 1 ? _('1 event that just arrived is waiting for it') : _('{{count}} events that just arrived are waiting for it', { count: this.pending.length }))
    return parts.length > 0 ? parts.join(_('; ')) : undefined
  }

  /**
   * The model used for history compaction: it takes the same path as calls within a turn, so it also gets a
   * model_call log entry and counts as "thinking".
   * background: written in the background. Only the log entry is made; it doesn't count as this line's "thinking",
   * and doesn't touch the line's record of its latest call and API outage (the line is running its own turn at the
   * same time).
   */
  private compactor(llm: LlmClient, turn?: number, background = false): LlmClient {
    return { generate: (req) => this.callModel(llm, req, { purpose: 'compact', ...(turn !== undefined ? { turn } : {}), ...(background ? { background } : {}) }) }
  }

  private priorMessages(): Message[] {
    const h = this.deps.history.get()
    return historyMessages(h.summary, h.turns, h.summaryOf)
  }

  private overBudget(settings: AgentSettings): boolean {
    return settings.dailyTokenLimit > 0 && this.deps.todayTokens() >= settings.dailyTokenLimit
  }

  /**
   * Makes one model call. Each is one model_call entry in the conversation log: recorded when thinking starts (the
   * panel shows "thinking, step N") and changed in place to the outcome when it returns or fails (time, tokens, cache
   * hits, how it ended).
   */
  private async callModel(llm: LlmClient, req: GenerateRequest, at: { purpose: 'turn' | 'compact'; turn?: number; step?: number; background?: boolean; final?: boolean }): Promise<GenerateResult> {
    const started = performance.now()
    const startedAt = this.now()
    // A call that writes the handoff note in the background is only logged and leaves these fields of the line alone
    // (the line is running its own turn at the same time)
    const own = at.background !== true
    const where = { ...(at.turn !== undefined ? { turn: at.turn } : {}), ...(at.step !== undefined ? { step: at.step } : {}) }
    const begun: ActivityModelCall = { state: 'thinking', purpose: at.purpose, startedAt, ...(at.step !== undefined ? { step: at.step } : {}), ...(at.final ? { final: true as const } : {}) }
    const entry = this.log.add({ kind: 'model_call', ...where, text: modelCallText(begun), call: begun })
    if (own) this.thinking = { ...where, since: startedAt, purpose: at.purpose }
    const settle = (end: Partial<ActivityModelCall>): void => {
      if (own) this.thinking = undefined
      const call: ActivityModelCall = { ...begun, ...end, ms: Math.round(performance.now() - started) }
      const patch = { text: modelCallText(call), call, ...(call.state === 'failed' ? { isError: true } : {}) }
      // The entry has already scrolled out of memory (unlikely: a call takes only tens of seconds): log another one,
      // since the result must not be lost
      if (!this.log.update(entry.id, patch, { persist: true })) this.log.add({ kind: 'model_call', ...where, ...patch })
    }
    try {
      const result = await llm.generate(req)
      const asked = result.message.content.filter((p) => p.type === 'tool_call').length
      if (result.inputTransformations && result.inputTransformations.length > 0) {
        this.log.add({
          kind: 'info',
          ...where,
          text: inputTransformationsText(result.inputTransformations),
          detail: JSON.stringify(result.inputTransformations, null, 2),
        })
      }
      settle({
        state: 'done',
        model: result.model,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        ...(result.usage.cacheReadTokens !== undefined ? { cacheReadTokens: result.usage.cacheReadTokens } : {}),
        ...(result.usage.cacheWriteTokens !== undefined ? { cacheWriteTokens: result.usage.cacheWriteTokens } : {}),
        // Truncation is reported first (the tools it asked for don't run in that case); if there are tool calls, it
        // is asking for tools, whatever the API names the stop reason
        stop: result.stopReason === 'max_tokens' ? 'truncated' : asked > 0 || result.stopReason === 'tool_use' ? 'tool_calls' : result.stopReason === 'end' ? 'end' : 'other',
        toolCalls: asked,
      })
      if (!own) return result
      this.lastCall = {
        time: this.now(),
        ok: true,
        durationMs: Math.round(performance.now() - started),
        model: result.model,
        inputTokens: result.usage.inputTokens,
        outputTokens: result.usage.outputTokens,
        ...(result.usage.cacheReadTokens !== undefined ? { cacheReadTokens: result.usage.cacheReadTokens } : {}),
      }
      // A call within a turn: record the input tokens the API reported and the character estimate of the same
      // request, to calibrate the measure of context size.
      // Requests with images don't count (images are charged per image, unrelated to characters); compaction calls
      // don't send this line's context, so they don't count either.
      if (at.purpose === 'turn' && !req.messages.some((m) => m.role === 'user' && m.content.some((p) => p.type === 'image' || (p.type === 'tool_result' && (p.images?.length ?? 0) > 0)))) {
        const overheadEstimate = estimateTokens(req.system) + estimateTokens(req.tools)
        this.gauge = { inputTokens: result.usage.inputTokens, requestEstimate: overheadEstimate + estimateTokens(req.messages), overheadEstimate }
      }
      if (this.llmFailures > 0) {
        this.log.add({ kind: 'info', text: _('The model interface is back; carrying on.') })
        this.llmFailures = 0
        this.nextRetryAt = 0
        this.outageAnnounced = false
      }
      return result
    } catch (e) {
      const kind = e instanceof LlmError ? e.kind : 'unknown'
      // Interrupted by a halt (stop everything) is not an error: record it as halted. An abort because the brain
      // process is stopping is still recorded as aborted
      // A halt doesn't affect a background call; that is aborted in only two cases: the brain is stopping, or the
      // model said the context is too long and compaction moved in place
      if (kind === 'aborted' && this.halting && own) settle({ state: 'halted', stop: 'halted' })
      else settle({ state: 'failed', stop: 'error', errorKind: kind, error: kind === 'aborted' ? (own ? _('The brain is stopping, so this call was aborted') : _('The handoff note being written in the background was stopped (the brain is stopping, or the model said the context was too long and it switched to compacting in place)')) : errorText(e) })
      if (kind !== 'aborted' && own) {
        this.lastCall = {
          time: this.now(),
          ok: false,
          durationMs: Math.round(performance.now() - started),
          errorKind: kind,
          error: errorText(e),
        }
      }
      throw e
    }
  }

  /**
   * The model API still fails (after the call layer's own retries are used up): stop pushing and come back after a
   * while; say so once (inGame: someone in the game woke this turn).
   */
  private async onModelFailure(e: LlmError, inGame: boolean): Promise<void> {
    const now = this.now()
    this.llmFailures++
    if (this.llmFailures === 1) this.outageSince = now
    this.lastFailureAt = now
    this.lastFailureText = `${e.kind}${e.status !== undefined ? ` (HTTP ${e.status})` : ''}: ${e.message}`
    const delays = this.timing.retryDelaysMs
    const delay = e.retryable
      ? (delays[Math.min(this.llmFailures - 1, delays.length - 1)] ?? 60_000)
      : this.timing.nonRetryableDelayMs
    this.nextRetryAt = now + delay
    const advice =
      e.kind === 'auth'
        ? _('Check the API key on the panel.')
        : e.kind === 'bad_request'
          ? _('Check the model name and interface parameters; if this keeps happening since a provider change, you can clear the conversation history on the panel.')
          : ''
    this.log.add({
      kind: 'error',
      text: sentences(_('The model call failed: {{error}}. Trying again in {{seconds}} s, or right away if the model settings change.', { error: this.lastFailureText, seconds: Math.round(delay / 1000) }), advice),
    })
    if (!this.outageAnnounced) {
      this.outageAnnounced = true
      await this.trouble(
        'model_down',
        inGame,
        e.retryable ? _("I can't reach my model interface right now. I'll rest a bit and carry on when it's back.") : _('Something seems wrong with my model interface settings. Someone needs to take a look on the panel.'),
        e.retryable
          ? _("The work line's model interface failed ({{error}}), so what it was doing stopped halfway. It tries again by itself in {{seconds}} s and carries on once it works again; if it stays broken, someone needs to look at the panel.", { error: this.lastFailureText, seconds: Math.round(delay / 1000) })
          : _("The work line's model interface failed ({{error}}), so what it was doing stopped halfway. It tries again by itself in {{seconds}} s and carries on once it works again; retrying is unlikely to help with this kind of error, so someone needs to look at its model settings on the panel.", { error: this.lastFailureText, seconds: Math.round(delay / 1000) }),
      )
    }
  }

  /**
   * Lets people know when this line itself is in trouble and can't handle things. Each kind of trouble is
   * rate-limited (said in the game and written only on the panel are counted separately).
   * Talk line: if someone in the game woke this turn (inGame), the program says a sentence in public chat for it (and
   * gives up if that fails); otherwise it is written only on the panel, like the text it writes itself (when the
   * owner speaks from the panel, that is the reply). The work line doesn't speak to players: it tells the talk line,
   * which decides how to tell people.
   */
  private async trouble(key: string, inGame: boolean, inChat: string, toTalk: string): Promise<void> {
    const now = this.now()
    const throttle = this.line === 'talk' ? `${key}:${inGame ? 'game' : 'panel'}` : key
    const last = this.lastAnnounce.get(throttle)
    if (last !== undefined && now - last < this.timing.announceIntervalMs) return
    this.lastAnnounce.set(throttle, now)
    if (this.line === 'work') {
      this.deps.links?.toTalk?.('trouble', toTalk, {})
      return
    }
    const botName = this.deps.settings().botName
    if (!inGame) {
      this.log.add({ kind: 'reply', who: botName, text: inChat, detail: _('The program said this for it, not the model. This turn was not woken by anyone in the game, so it is only written on the panel and was not said in the game') })
      this.deps.chatLog?.add({ time: now, kind: 'replied', who: botName, text: inChat })
      return
    }
    try {
      const spoken = await speakInChat(this.deps.bridge, botName, inChat)
      if (spoken.outcome !== 'sent') return
      this.log.add({ kind: 'say', channel: 'public', who: botName, text: spoken.text, detail: _('The program said this for it, not the model') })
      this.deps.chatLog?.add({ time: now, kind: 'said', who: botName, text: spoken.text })
    } catch {
      /* The bot is offline or the bridge isn't connected */
    }
  }

  // ── History compaction ──

  /**
   * Roughly how large this line's context will be at the next model call (tokens): this is the number compared with
   * the compaction threshold. With a most recent call on record, it is the input tokens the API reported (prompt and
   * tool list included) plus the change in history since; with none yet (just started), it is all "characters ÷ 3"
   * and counts only the history.
   */
  contextTokens(): number {
    const h = this.deps.history.get()
    return contextTokens(h.summary, h.turns, this.gauge)
  }

  /** The limits this line runs with: the configured ones, held to what its model's context window allows. */
  private limits(settings: AgentSettings = this.deps.settings()): WindowLimits {
    return windowLimits(settings.contextWindow, settings, settings.maxOutputTokens)
  }

  /** The compaction threshold this line runs with (tokens): the configured one, or less for a model with a small window. */
  historyThreshold(): number {
    return this.limits().historyTokenThreshold
  }

  private compactOptions(settings: AgentSettings): { threshold: number; talk: boolean; gauge: ContextGauge | undefined; textSaidBefore?: number; segmentChars?: number; outputTokens?: number } {
    const limits = this.limits(settings)
    // With no window set the two stay unset, and compaction uses its own defaults
    const sized = settings.contextWindow !== undefined ? { segmentChars: limits.segmentChars, outputTokens: limits.summaryOutputTokens } : {}
    return { threshold: limits.historyTokenThreshold, talk: this.line === 'talk', gauge: this.gauge, ...sized, ...(this.textNotSaidSince !== undefined ? { textSaidBefore: this.textNotSaidSince } : {}) }
  }

  /**
   * At the end of a turn: compact the history when the context is over this line's threshold. By default the note is
   * written in the background (startBackground) and the line goes on taking turns; past the hard limit (threshold ×
   * HARD_LIMIT_SHARE) it doesn't: it waits for the background note if one is being written, or compacts in place if
   * not.
   * After a background failure, the next background try waits a while (timing.backgroundRetryMs). With the switch off
   * (limits.backgroundCompaction) it always compacts in place.
   */
  private async maybeCompact(llm: LlmClient, settings: AgentSettings, signal: AbortSignal, turnId: number): Promise<void> {
    if (this.stopped) return
    this.adoptBackground()
    const threshold = this.limits(settings).historyTokenThreshold
    const hard = Math.round(threshold * HARD_LIMIT_SHARE)
    const job = this.bg
    if (job) {
      // The background note hasn't returned: take the next turn as usual while under the hard limit (at most one per
      // line at a time)
      const tokens = this.contextTokens()
      if (tokens <= hard) return
      this.log.add({ kind: 'info', turn: turnId, text: _('The context is about {{tokens}} tokens, more than {{share}} times the threshold ({{hard}} tokens), and the handoff note being written in the background is not done yet: this line waits for it before taking the next turn.', { tokens, share: HARD_LIMIT_SHARE, hard }) })
      job.waited = true
      try {
        await Promise.race([job.done, whenAborted(signal)])
      } finally {
        job.waited = false
      }
      // Halted while waiting, or the brain is stopping: stop waiting (a halt doesn't affect the background note; if
      // the line is free when it returns, it is swapped in right then)
      if (signal.aborted || this.stopped) return
      this.adoptBackground()
    }
    if (settings.backgroundCompaction === false) {
      await this.compactInPlace(llm, settings, signal, turnId)
      return
    }
    const tokens = this.contextTokens()
    if (tokens <= threshold) return
    if (tokens > hard) {
      const waiting = this.now() < this.bgRetryAt ? _(' (the last background attempt failed, and it is not yet time to try again)') : ''
      this.log.add({ kind: 'info', turn: turnId, text: _('The context is about {{tokens}} tokens, more than {{share}} times the threshold ({{hard}} tokens), and no handoff note is being written in the background{{waiting}}: compacting in place, and taking the next turn once that is done.', { tokens, share: HARD_LIMIT_SHARE, hard, waiting }) })
      await this.compactInPlace(llm, settings, signal, turnId)
      return
    }
    if (this.now() < this.bgRetryAt) return
    this.startBackground(llm, settings, turnId)
  }

  /**
   * Compacts in place: the next turn waits until the note is written (running is still true meanwhile, so this line
   * starts no turn).
   */
  private async compactInPlace(llm: LlmClient, settings: AgentSettings, signal: AbortSignal, turnId: number): Promise<void> {
    const h = this.deps.history.get()
    const res = await compactHistory(h.summary, h.turns, { ...this.compactOptions(settings), llm: this.compactor(llm, turnId), signal })
    if (res.action !== 'nothing') this.deps.history.replace(res.summary, res.turns, res.folded)
    // Written: the model is able to write it, so the backoff for background failures starts over
    if (res.action === 'summarized' && res.error === undefined) {
      this.bgFailures = 0
      this.bgRetryAt = 0
    }
    this.logCompaction(res, 'threshold')
  }

  /**
   * Writes the handoff note in the background: takes a snapshot (the current note and the turns up to the last one,
   * turn N) and runs compactHistory on it.
   * It doesn't occupy the line (running isn't set, as with a trial from the panel), which goes on taking turns; no
   * turn is lost if it fails. adoptBackground swaps it in when it returns.
   */
  private startBackground(llm: LlmClient, settings: AgentSettings, turnId: number): void {
    const h = this.deps.history.get()
    const last = h.turns[h.turns.length - 1]
    if (!last || this.bg || this.stopped) return
    // The history's turn array keeps growing (appendTurn), so the snapshot needs its own copy
    const summary = h.summary
    const turns = [...h.turns]
    const tokens = this.contextTokens()
    const job: BackgroundJob = { upTo: last.id, generation: this.deps.history.generation(), startedAt: this.now(), turnsAtStart: this.turnsStarted, abort: new AbortController(), done: Promise.resolve() }
    this.bg = job
    const wrote = compactHistory(summary, turns, {
      ...this.compactOptions(settings),
      llm: this.compactor(llm, turnId, true),
      signal: job.abort.signal,
      noDrop: true,
      onSummarize: (range: TurnRange) => {
        job.writing = { from: range.from, to: range.to, turns: range.turns, upTo: last.id, since: this.now() }
        this.log.add({
          kind: 'info',
          turn: turnId,
          text: _('The history is over the threshold (the context is about {{tokens}} tokens): started writing {{range}} into a handoff note in the background, and this line keeps running as usual. Once written, it is swapped in before the next turn, with the turns after turn {{last}} following it unchanged.', { tokens, range: turnRange(range), last: last.id }),
        })
      },
    })
    job.done = wrote
      .then(
        (res) => {
          job.result = res
        },
        (e: unknown) => {
          job.result = { summary, turns, action: 'nothing', removedTurns: 0, error: errorText(e), recentTurns: turns.length, tokensBefore: tokens, tokensAfter: tokens }
        },
      )
      .then(() => {
        // If the line is free, swap it in right away; if a turn is running, wait until it ends (the turn boundary) so
        // the prompt cache isn't broken midway
        if (this.bg === job && !this.running) this.adoptBackground()
        this.notifyIdle()
      })
  }

  /**
   * Swaps in the background note once it has returned. It is only called when this line isn't in the middle of a
   * turn: at the start and wrap-up of a turn, when the note returns while the line is free, and before compaction
   * forced by an overflow or run by hand from the panel. The history's generation is checked first: if it changed,
   * the history was replaced as a whole some other way (cleared on the panel, compacted elsewhere) and this note is
   * not used.
   * New history = the returned note + the snapshot's turns that weren't replaced (possibly tidied) + the current
   * history's turns after turn N (unchanged, in order).
   * When no turn was written up, the history stays as it is. Returns true if swapped (whoever holds the history must
   * fetch it again).
   */
  private adoptBackground(): boolean {
    const job = this.bg
    if (!job || job.result === undefined || this.stopped) return false
    this.bg = undefined
    const res = job.result
    const waitedSec = Math.round((this.now() - job.startedAt) / 1000)
    if (this.deps.history.generation() !== job.generation) {
      this.log.add({ kind: 'info', text: _("The handoff note written in the background was not used: in the {{seconds}} s it took to write, this line's history was replaced wholesale by another path (the history was cleared on the panel, or it was compacted elsewhere), and this note was written from the history before that. The history stays as it is now, untouched.", { seconds: waitedSec }) })
      return false
    }
    let retryMin: number | undefined
    if (res.error !== undefined) {
      // Not written (entirely, or the second half): wait a while before trying in the background again, rather than
      // retrying such an expensive call every turn
      this.bgFailures++
      const delays = this.timing.backgroundRetryMs
      const delay = delays[Math.min(this.bgFailures - 1, delays.length - 1)] ?? 0
      this.bgRetryAt = this.now() + delay
      retryMin = Math.round(delay / 60_000)
    } else if (res.action === 'summarized') {
      this.bgFailures = 0
      this.bgRetryAt = 0
    }
    if (res.action === 'nothing' || (res.error !== undefined && !res.folded)) {
      if (res.error !== undefined) this.logCompaction(res, 'background', { ...(retryMin !== undefined ? { retryMin } : {}) })
      return false
    }
    const h = this.deps.history.get()
    const newer = stripThinkingInTurns(h.turns.filter((t) => t.id > job.upTo))
    const before = this.contextTokens()
    this.deps.history.replace(res.summary, [...res.turns, ...newer], res.folded)
    this.logCompaction(res, 'background', {
      ...(retryMin !== undefined ? { retryMin } : {}),
      swapped: { waitedSec, ran: this.turnsStarted - job.turnsAtStart, newer, before, after: this.contextTokens() },
    })
    return true
  }

  /**
   * Records in the activity log exactly what the compaction did: how much the first step tidied, which turns were
   * replaced, how many model calls, what failed. For background, bg is what the background note adds.
   */
  private logCompaction(res: CompactResult, why: 'threshold' | 'overflow' | 'panel' | 'background', bg: BackgroundNote = {}): void {
    const cause =
      why === 'threshold'
        ? _('The history is over the threshold (the context is about {{tokens}} tokens)', { tokens: res.tokensBefore })
        : why === 'overflow'
          ? _('The model says the context is too long')
          : why === 'panel'
            ? _('The panel asked for compaction now')
            : _('The history is over the threshold (the context is about {{tokens}} tokens), compacting in the background', { tokens: res.tokensBefore })
    // When the background note wrote up no turn at all, nothing was swapped in, so the tidying doesn't count either
    const tidied = why === 'background' && !bg.swapped ? undefined : res.tidied
    // First step: shorten old tool results and remove old state snapshots. If anything was touched, log it rather
    // than doing it silently
    if (tidied) {
      const did = [
        tidied.results === 0 ? '' : tidied.results === 1 ? _('shortened 1 old tool result') : _('shortened {{count}} old tool results', { count: tidied.results }),
        tidied.states === 0
          ? ''
          : tidied.states === 1
            ? _('removed 1 old state snapshot (the "Current state" section at the start of each turn)')
            : _('removed {{count}} old state snapshots (the "Current state" section at the start of each turn)', { count: tidied.states }),
      ].filter((x) => x.length > 0)
      this.log.add({ kind: 'info', text: _('{{cause}}, so first tidied up everything outside the last {{recent}} turns: {{did}}. The history went from {{before}} to {{after}} characters.', { cause, recent: res.recentTurns, did: clauses(did), before: tidied.charsBefore, after: tidied.charsAfter }) })
    }
    const first = tidied ? (why === 'panel' ? _('Tidied up') : _('After tidying up it was still too long')) : cause
    const cost =
      res.calls !== undefined
        ? _('writing it took {{calls}}{{shown}}{{waited}}', {
            calls: modelCallsText(res.calls),
            shown: res.inputChars !== undefined ? _(', showing it {{chars}} characters', { chars: res.inputChars }) : '',
            waited: res.ms !== undefined ? _(', waiting {{seconds}} s', { seconds: Math.round(res.ms / 1000) }) : '',
          })
        : ''
    // Background: by the time of the swap the history has gained the turns run meanwhile, so the sizes before and
    // after are measured at that moment
    const sw = bg.swapped
    const now = _('The context went from about {{before}} to about {{after}} tokens', { before: sw ? sw.before : res.tokensBefore, after: sw ? sw.after : res.tokensAfter })
    const later = why === 'background' ? _('trying again in the background in {{minutes}} min', { minutes: bg.retryMin ?? '?' }) : _('leaving it for the next turn')
    if (res.action === 'summarized' && res.folded) {
      const partly = res.error ? _('; the rest that should have been replaced was not written ({{error}}), {{later}}', { error: res.error, later }) : ''
      this.log.add({
        kind: res.error ? 'error' : 'info',
        text: _('{{first}}; replaced {{range}} with a handoff note ({{chars}} characters, limit {{cap}}), {{cost}}{{partly}}. {{now}}.', { first, range: turnRange(res.folded), chars: res.summary.length, cap: res.capChars ?? '?', cost, partly, now }),
        detail: res.summary,
      })
    } else if (res.action === 'dropped' && res.discarded) {
      const kept = res.folded ? _('replaced {{range}} with a handoff note; ', { range: turnRange(res.folded) }) : ''
      this.log.add({
        kind: 'error',
        text: _('{{first}}; the handoff note was not written ({{error}}; {{cost}}): {{kept}}dropped {{dropped}} from the history without a note (the activity log still has them). {{now}}.', { first, error: res.error ?? _('unknown reason'), cost, kept, dropped: turnRange(res.discarded), now }),
        detail: res.summary,
      })
    } else if (res.error && why === 'background') {
      this.log.add({ kind: 'error', text: _('The handoff note written in the background failed: {{error}} ({{cost}}). The history is untouched and no turn was dropped; {{later}}, and until then it compacts in place if the context goes over {{share}} times the threshold.', { error: res.error, cost, later, share: HARD_LIMIT_SHARE }) })
    } else if (res.error) {
      this.log.add({
        kind: 'error',
        text:
          why === 'panel'
            ? _('{{first}}; it was time to write a handoff note, but it failed: {{error}} ({{cost}}). The history is untouched.', { first, error: res.error, cost })
            : _('{{first}}; it was time to write a handoff note, but it failed: {{error}} ({{cost}}). Trying again next turn.', { first, error: res.error, cost }),
      })
    }
    // The background note was swapped in: how long it took, how many turns this line ran meanwhile, and which new
    // turns were joined on
    if (sw && res.folded) {
      const newer =
        sw.newer.length > 1
          ? _(' (turns {{from}}–{{to}})', { from: sw.newer[0]!.id, to: sw.newer[sw.newer.length - 1]!.id })
          : sw.newer.length === 1
            ? _(' (turn {{turn}})', { turn: sw.newer[0]!.id })
            : ''
      this.log.add({
        kind: 'info',
        text: _('This handoff note was written in the background, {{seconds}} s from start to swap-in. Turns this line ran meanwhile: {{ran}}; turns added to the history meanwhile and attached after it unchanged: {{count}}{{newer}}.', { seconds: sw.waitedSec, ran: sw.ran, count: sw.newer.length, newer }),
      })
    }
    // The draft it wrote before the note isn't stored in the history; it stays in the log so people can see its
    // reasoning
    if (res.analysis && res.analysis.length > 0) {
      const many = res.analysis.length > 1
      this.log.add({
        kind: 'info',
        text: many ? _('The draft it made before writing the handoff note ({{count}} parts; not kept in the history).', { count: res.analysis.length }) : _('The draft it made before writing the handoff note (not kept in the history).'),
        detail: res.analysis.map((a, n) => (many ? _('[Part {{n}}]\n{{text}}', { n: n + 1, text: a }) : a)).join('\n\n'),
      })
    }
  }

  /**
   * Used when the model says outright that the context is too long: ignores the threshold, keeps the most recent
   * stretch, and compacts everything earlier to about half of the current context; if the note can't be written,
   * those turns are dropped.
   */
  private async forceCompact(llm: LlmClient, signal: AbortSignal): Promise<void> {
    // Swap in a finished background note first; stop one still being written (there is no time to wait, and it is
    // based on the earlier history anyway) and compact in place below
    this.adoptBackground()
    if (this.bg) {
      this.bg.abort.abort()
      this.bg = undefined
      this.log.add({ kind: 'info', text: _('Stopped the handoff note being written in the background: the model says the context is too long, so compacting in place instead.') })
    }
    const h = this.deps.history.get()
    if (h.turns.length === 0 && h.summary.length === 0) return
    const res = await compactHistory(h.summary, h.turns, { ...this.compactOptions(this.deps.settings()), llm, signal, mode: 'overflow' })
    if (res.action !== 'nothing') {
      this.deps.history.replace(res.summary, res.turns, res.folded)
      this.logCompaction(res, 'overflow')
    } else {
      // Nothing can be moved (only the most recent stretch is left, with nothing in it to tidy): keeping it would
      // only make the next request too long again, so drop it and leave a truthful sentence in the note
      const first = h.turns[0]
      const last = h.turns[h.turns.length - 1]
      const note = first && last ? _('(Turns {{from}} to {{to}}, {{count}} in all, were dropped because the context was too long, and could not be written into a handoff note. The original record is still in the activity log.)', { from: first.id, to: last.id, count: h.turns.length }) : ''
      this.deps.history.replace([h.summary.trim(), note].filter((x) => x.length > 0).join('\n'), [])
      if (note) this.log.add({ kind: 'error', text: _('The model says the context is too long, and the history (turns {{from}}–{{to}}, {{count}} in all) cannot be compacted any further, so it was dropped (the activity log still has it).', { from: first!.id, to: last!.id, count: h.turns.length }) })
    }
  }

  /**
   * Writes this line's history into a handoff note now (a panel endpoint): ignores the threshold and replaces
   * everything except the most recent stretch.
   * dryRun: writes without storing. The history is unchanged and the result is what it would write (for trying out
   * prompts); this doesn't occupy the line, so it can be tried while a turn is running.
   * Without dryRun the line has to be stopped: while it is running a turn or writing a handoff note in the
   * background, nothing is done and the result says so.
   */
  async compactNow(opts: { dryRun?: boolean } = {}): Promise<CompactNowResult> {
    const dryRun = opts.dryRun === true
    const llm = this.deps.llm()
    if (!llm) return { ok: false, reason: 'no_model', message: _('{{line}} has no model available yet, so it cannot write a handoff note', { line: t(LINE_SUBJECT[this.line]) }) }
    // The background note has returned and the line is free: swap it in first (it is swapped in as soon as it
    // returns; this is a fallback), so both a trial and a real compaction below work from the replaced history
    if (!this.running) this.adoptBackground()
    const h = this.deps.history.get()
    const base = { ...this.compactOptions(this.deps.settings()), mode: 'all' as const }
    const view = (res: CompactResult, applied: boolean): CompactNowResult => ({
      ok: true,
      applied,
      action: res.action,
      summary: res.action === 'summarized' || res.action === 'dropped' ? res.summary : '',
      ...(res.analysis && res.analysis.length > 0 ? { analysis: res.analysis.join('\n\n') } : {}),
      turns: res.folded ? { from: res.folded.from, to: res.folded.to, count: res.folded.turns } : null,
      kept: res.turns.length,
      calls: res.calls ?? 0,
      inputChars: res.inputChars ?? 0,
      usage: res.usage ?? { inputTokens: 0, outputTokens: 0 },
      ms: res.ms ?? 0,
      summaryChars: res.action === 'summarized' || res.action === 'dropped' ? res.summary.length : 0,
      ...(res.capChars !== undefined ? { capChars: res.capChars } : {}),
      tokensBefore: res.tokensBefore,
      tokensAfter: res.tokensAfter,
      ...(res.tidied ? { tidied: res.tidied } : {}),
      ...(res.error !== undefined ? { error: res.error } : {}),
    })
    if (dryRun) {
      if (this.dryRun) return { ok: false, reason: 'busy', message: _('A trial write is already running on this line; wait for it to come back') }
      const abort = new AbortController()
      this.dryRun = abort
      try {
        const res = await compactHistory(h.summary, h.turns, { ...base, llm, signal: abort.signal })
        const what = res.folded
          ? _('turns {{from}}–{{to}} ({{turns}} in all) → {{chars}} characters, {{calls}}, waited {{seconds}} s', { from: res.folded.from, to: res.folded.to, turns: res.folded.turns, chars: res.summary.length, calls: modelCallsText(res.calls ?? 0), seconds: Math.round((res.ms ?? 0) / 1000) })
          : res.error
            ? _('nothing written ({{error}})', { error: res.error })
            : _('nothing written: there are no turns to replace outside the most recent stretch')
        this.log.add({ kind: res.error ? 'error' : 'info', text: _('Trial-wrote a handoff note from the panel (the history is untouched): {{what}}.', { what }) })
        return view(res, false)
      } finally {
        this.dryRun = undefined
      }
    }
    // At most one note is being written per line: no compaction until the background one returns
    if (this.bg) return { ok: false, reason: 'busy', message: _('{{line}} is writing a handoff note in the background; wait for it before compacting (or pass dryRun to only try it without saving)', { line: t(LINE_SUBJECT[this.line]) }) }
    if (this.running) return { ok: false, reason: 'busy', message: _('{{line}} is in the middle of a turn; wait for it to stop before compacting (or pass dryRun to only try it without saving)', { line: t(LINE_SUBJECT[this.line]) }) }
    // Occupy the line: no new turn starts while the note is being written
    this.running = true
    this.abort = new AbortController()
    try {
      const res = await compactHistory(h.summary, h.turns, { ...base, llm: this.compactor(llm), signal: this.abort.signal })
      if (res.action !== 'nothing') this.deps.history.replace(res.summary, res.turns, res.folded)
      this.logCompaction(res, 'panel')
      return view(res, res.action !== 'nothing')
    } finally {
      this.running = false
      this.halting = false
      this.abort = undefined
      this.thinking = undefined
      for (const w of this.turnWaiters.splice(0)) w()
      this.schedule()
      this.notifyIdle()
    }
  }

  // ── Miscellaneous ──

  private wakePolicy(): WakePolicy {
    const s = this.deps.settings()
    return {
      botName: s.botName,
      aliases: s.aliases,
      owners: s.owners,
      mode: s.wakeMode,
      ...DEFAULT_WAKE_TUNING,
    }
  }

  /** "Related tasks" in the feedback book: those that ended or started in this turn, and those it started itself. */
  private traceTask(task: { id: string; type?: string; state?: string; error?: { code?: string } }): void {
    const entry: FeedbackTask = { id: task.id }
    if (task.type !== undefined) entry.type = task.type
    if (task.state !== undefined) entry.state = task.state
    if (task.error?.code !== undefined) entry.error = task.error.code
    this.turnTrace?.tasks.set(task.id, entry)
  }

  /**
   * The context attached when the model writes a feedback book entry. It contains no secrets such as keys, and the
   * feedback book redacts once more before saving.
   */
  private feedbackContext(botName: string): FeedbackContext {
    const versions = this.deps.versions?.() ?? { brain: 'unknown' }
    const trace = this.turnTrace
    const context: FeedbackContext = {
      bot: botName,
      brainVersion: versions.brain,
      instruction: trace?.instruction ?? '',
      recentTools: trace ? [...trace.calls] : [],
      tasks: trace ? [...trace.tasks.values()] : [],
    }
    if (versions.mod !== undefined) context.modVersion = versions.mod
    if (trace) context.turn = trace.turn
    return context
  }

  /** The interface the tools (start_routine and its siblings) need: all the text is put together here. */
  private routineAccess(): NonNullable<ToolContext['routines']> {
    const routine = this.routine!
    return {
      start: (code, opts) => {
        const res = routine.start(code, opts)
        if ('error' in res) return res
        // State how long it may run truthfully: when it asked for longer than the owner's maximum, say how much it
        // got
        const time = res.asked !== undefined ? `It may run for ${res.minutes} minutes, the longest your owner allows (you asked for ${res.asked}).` : `It may run for up to ${res.minutes} minutes.`
        return {
          started: `Routine ${res.view.id} ("${res.view.name}") started in the background. ${time} It runs on its own: when it finishes, fails or is stopped, its outcome and log come to you by themselves (waking you if your turn has ended), so there is nothing to wait or poll for; looking at its progress with routine_status is one model call each time. stop_routine stops it.`,
        }
      },
      status: () => {
        const view = routine.view()
        return view ? describeRoutine(view, this.now()) : undefined
      },
      stop: () => routine.stop('you stopped it with stop_routine', _('the bot stopped it with stop_routine')),
    }
  }

  /**
   * Which step of the turn this is (the log entry for an exchange between the lines says which step sent it). Empty
   * when no turn is running (called from a routine).
   */
  private turnAt(): TurnAt {
    return this.turnNow ? { turn: this.turnNow.id, step: this.turnNow.steps } : {}
  }

  /**
   * The interface needed by the talk line's three tools for managing the work line: what people said in this turn is
   * taken from here and passed on verbatim.
   */
  private workerAccess(links: LineLinks): NonNullable<ToolContext['worker']> {
    const missing = 'There is no worker line on this brain.'
    return {
      tell: (text, reports) => {
        if (!links.tell) return missing
        const said = this.turnSaid.filter((ev) => !this.turnSaidSent.has(ev))
        const saidBefore = said.length === 0 && this.turnSaidSent.size > 0
        for (const ev of said) this.turnSaidSent.add(ev)
        return links.tell(text, said, saidBefore, this.turnAt(), reports)
      },
      status: (detail) => (links.workerStatus ? links.workerStatus(detail) : Promise.resolve(missing)),
      stop: (reason) => (links.stopWork ? links.stopWork(reason, [...this.turnSaid], this.turnAt()) : Promise.resolve(missing)),
    }
  }

  /**
   * say and whisper with listen: from now on these players' chat lines wake the talk line without its name. Returns
   * what is in force, for the tool result: who it listens for and for how long, and who it cannot listen for and why.
   */
  private listenTo(players: readonly string[]): string {
    const s = this.deps.settings()
    if (s.wakeMode === 'all') return 'No listen was needed: every chat line of your owners wakes you already.'
    const ms = Math.round(s.conversationWindowSec * 1000)
    if (ms <= 0) return 'Not listening for a reply: your owner has turned listening off (the wait for a reply is set to 0). People reach you by your name.'
    const now = this.now()
    const heard = players.filter((p) => isOwner(p, s.owners))
    const others = players.filter((p) => !isOwner(p, s.owners))
    for (const [name, l] of this.listens) if (now - l.until > LISTEN_KEPT_MS) this.listens.delete(name)
    for (const player of heard) this.listens.set(player.toLowerCase(), { player, since: now, until: now + ms, turn: this.turnNow?.id })
    const s2 = Math.round(ms / 1000)
    const span = s2 < 90 ? `${s2} second(s)` : `${Math.round(s2 / 60)} minutes`
    return [
      ...(heard.length > 0 ? [`Listening for a reply from ${heard.join(', ')}: their chat lines wake you without your name for the next ${span}, or until the turn their reply wakes has ended.`] : []),
      ...(others.length > 0 ? [`Not listening for ${others.join(', ')}: not on your owner list, so what they say does not wake you.`] : []),
    ].join(' ')
  }

  /**
   * Whose chat lines wake the talk line without its name right now, and until when: the listens it asked for, and
   * for as long as a turn is running, the players whose words that turn is about (what they add joins the turn, or
   * starts the next one when it comes too late for that). The second kind ends with the turn.
   */
  private listening(): Map<string, number> {
    const until = new Map([...this.listens].map(([name, l]) => [name, l.until]))
    for (const ev of this.turnSaid) {
      if (ev.type === 'chat') until.set(ev.player.toLowerCase(), Number.POSITIVE_INFINITY)
      else if (ev.type === 'whisper') until.set(ev.from.toLowerCase(), Number.POSITIVE_INFINITY)
    }
    return until
  }

  /** The line in the talk line's "Current state" on whose reply it is listening for; undefined when for nobody. */
  private listenLine(now: number): string | undefined {
    if (this.deps.settings().wakeMode === 'all') return undefined
    const active = [...this.listens.values()].filter((l) => now <= l.until)
    if (active.length === 0) return undefined
    const who = active.map((l) => _('{{player}} (for {{left}} more)', { player: l.player, left: agoText(Math.max(1000, l.until - now)) })).join(_(', '))
    return _('Listening for a reply (their chat lines wake you without your name): {{who}}.', { who })
  }

  private toolContext(botName: string, canSee = false, signal?: AbortSignal): ToolContext {
    const feedback = this.deps.feedback
    const links = this.deps.links
    return {
      botName,
      ...(signal ? { signal } : {}),
      line: this.line,
      programSlot: this.line,
      ...(this.line === 'talk' && links ? { worker: this.workerAccess(links) } : {}),
      ...(this.line === 'talk' ? { listen: { listenTo: (players: readonly string[]) => this.listenTo(players) } } : {}),
      ...(links?.helpers ? { helpers: links.helpers } : {}),
      ...(links?.squad ? { squad: links.squad.access } : {}),
      ...(this.line === 'work' && links?.toTalk ? { talk: { report: (text: string, question: boolean) => links.toTalk!(question ? 'question' : 'report', text, this.turnAt()) } } : {}),
      ...(this.deps.chatLog ? { chatLog: this.deps.chatLog } : {}),
      activityLog: this.deps.log,
      canSeeImages: () => canSee,
      maxResultChars: () => this.limits().toolResultMaxChars,
      bridge: this.deps.bridge,
      memory: this.deps.memory,
      reminders: this.deps.reminders,
      ...(this.deps.watchers ? { watchers: this.deps.watchers } : {}),
      manuals: this.deps.manuals,
      ...(this.deps.packdata ? { packdata: this.deps.packdata } : {}),
      ...(this.deps.design ? { design: this.deps.design } : {}),
      ...(this.deps.planner ? { planner: this.deps.planner } : {}),
      ...(this.deps.firstPerson ? { firstPerson: this.deps.firstPerson } : {}),
      ...(this.deps.methods ? { methods: this.deps.methods } : {}),
      ...(this.deps.todo ? { todo: this.deps.todo } : {}),
      ...(feedback
        ? {
            feedback: {
              submit: (input) => {
                const res = feedback.submit(input, this.feedbackContext(botName))
                if ('full' in res) return res
                // Mention a new entry in the conversation log; the same problem coming up again doesn't flood it
                if (!res.merged) this.log.add({ kind: 'info', text: _('It added an entry to the feedback book ({{report}}): {{title}}', { report: res.report.id, title: res.report.title }) })
                return { id: res.report.id, merged: res.merged, count: res.report.count }
              },
            },
          }
        : {}),
      questProgress: this.questProgress,
      surroundings: this.surroundings,
      ...(this.routine ? { routines: this.routineAccess() } : {}),
      ...(this.line === 'work' ? { background: this.backgroundAccess() } : {}),
      // Lookup tools called inside a program: available to both lines (only when there is a sandbox to run programs
      // in)
      ...(this.deps.design ? { queryFromProgram: (name: string, input: unknown) => this.queryFromProgram(name, input, signal) } : {}),
      now: () => this.now(),
      // Whose quest book progress is looked up by default: the first on the owner list, or, without a list, whoever
      // spoke to it last
      defaultPlayer: () => this.deps.settings().owners[0] ?? this.shared.lastSpeaker,
      laterMessages: async (since, waitMs) => {
        await new Promise((resolve) => setTimeout(resolve, waitMs))
        return this.shared.botMessages.filter((m) => m.at >= since).map((m) => m.text)
      },
      hooks: {
        spoke: (info) => {
          this.log.add({
            kind: 'say',
            ...this.turnAt(),
            who: botName,
            text: info.text,
            channel: info.kind === 'whisper' ? 'whisper' : 'public',
            ...(info.kind === 'whisper' && info.to !== undefined ? { to: info.to } : {}),
            ...(info.note !== undefined ? { detail: info.note } : {}),
            ...(info.sent !== undefined ? { sent: info.sent } : {}),
          })
          this.deps.chatLog?.add({ time: this.now(), kind: info.kind === 'whisper' ? 'whispered' : 'said', who: botName, text: info.text, ...(info.to !== undefined ? { to: info.to } : {}) })
        },
        taskStarted: (task) => {
          this.traceTask(task)
          // When a task ends right after it starts, its end event may already have been handled before getting here:
          // no need to track it then
          if ((task.state === 'running' || task.state === 'queued') && !this.endedSeen.includes(task.id)) {
            this.tracked.add(task.id)
            if (task.type !== undefined) this.trackedTypes.set(task.id, task.type)
            this.persist()
          }
        },
        cancelStart: () => this.cancelStart(),
        cancelEnd: (ids) => this.cancelEnd(ids),
        commandStart: () => {
          this.shared.commandsInFlight++
        },
        commandEnd: () => {
          this.shared.commandsInFlight = Math.max(0, this.shared.commandsInFlight - 1)
        },
        programStarted: (code) => {
          this.programCalls = 0
          this.programRun = new RunRecorder({ log: this.log, now: () => this.now(), ...(this.deps.runLogs ? { store: this.deps.runLogs } : {}) }, { id: `p${this.shared.programSeq++}`, kind: 'program', name: '', code })
        },
        programEnded: (how) => {
          this.programRun?.end(how.ok ? 'done' : 'failed', how.note)
          this.programRun = undefined
        },
      },
    }
  }

  private pushBackground(ev: AgentEvent): void {
    this.background.push(ev)
    if (ev.type === 'bot_message') {
      // Keep only the most recent system messages
      let extra = this.background.filter((e) => e.type === 'bot_message').length - BACKGROUND_BOT_MESSAGES_MAX
      if (extra > 0) {
        this.background = this.background.filter((e) => {
          if (e.type !== 'bot_message' || extra <= 0) return true
          extra--
          return false
        })
      }
    }
    if (this.background.length > BACKGROUND_MAX) this.background.splice(0, this.background.length - BACKGROUND_MAX)
  }

  /**
   * Chat that didn't use its name, from someone whose reply the talk line isn't listening for: the reason the panel
   * shows under that line. When a listen for that player ran out, it says for how long it listened and how long ago
   * that ended: "it asked me something, I answered late without the name, and it ignored me" follows from the wake
   * mode and is not a fault.
   */
  private notAddressedNote(player: string): string {
    const listen = this.listens.get(player.toLowerCase())
    if (listen === undefined) return _('Did not wake the model: its name was not mentioned, and it was not listening for a reply from {{player}}.', { player })
    return _('Did not wake the model: its name was not mentioned, and it was no longer listening for a reply from {{player}} (it listened for {{span}}, which ran out {{ago}} ago).', { player, span: agoText(listen.until - listen.since), ago: agoText(this.now() - listen.until) })
  }

  private logEvent(ev: AgentEvent, decision: WakeDecision): void {
    // Only cases where it might have responded but the model wasn't woken are worth explaining on the panel
    const notWoken = NOT_WOKEN_NOTES[decision.reason]
    const note = decision.wake ? undefined : decision.reason === 'not_addressed' && ev.type === 'chat' ? this.notAddressedNote(ev.player) : notWoken !== undefined ? t(notWoken) : undefined
    const add = (entry: ActivityInput) => {
      if (note !== undefined) entry.detail = note
      this.log.add(entry)
    }
    switch (ev.type) {
      case 'chat':
        add({ kind: 'chat', who: ev.player, text: ev.message, time: ev.time })
        break
      case 'whisper':
        add({ kind: 'whisper', who: ev.from, text: ev.message, time: ev.time })
        break
      case 'panel_command':
        add({ kind: 'command', who: _('Panel'), text: ev.text, time: ev.time })
        break
      case 'task_ended':
        if (ev.task.state === 'failed') add({ kind: 'event', text: describeEvent(ev), time: ev.time, isError: true })
        else add({ kind: 'event', text: describeEvent(ev), time: ev.time })
        break
      // Exchanges between the two lines were logged as a relay entry when sent, so the receiving side doesn't log
      // them again
      case 'told':
      case 'halted':
      case 'worker':
        break
      default:
        add({ kind: 'event', text: describeEvent(ev), time: ev.time })
    }
  }

  private persist(): void {
    try {
      this.deps.persist?.save({
        tracked: [...this.tracked],
        endedSeen: this.endedSeen,
        queue: [...this.inFlight, ...this.pending],
        ...(this.textNotSaidSince !== undefined ? { textNotSaidSince: this.textNotSaidSince, textNotSaidTold: this.textNotSaidTold } : {}),
      })
    } catch (e) {
      console.error('[agent] could not save the state:', e instanceof Error ? e.message : e)
    }
  }
}
