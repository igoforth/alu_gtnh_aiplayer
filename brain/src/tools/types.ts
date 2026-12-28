import type { MethodAccess } from './methods.ts'
import type { TodoAccess } from './todo.ts'
import type { WatcherAccess } from './watchers.ts'
import type { BridgeApi } from '../bridge/api.ts'
import type { TaskInfo } from '../bridge/protocol.ts'
import type { DesignWorkspace } from '../design/index.ts'
import type { PackData } from '../packdata/index.ts'
import type { PlannerWorkspace } from '../planner/workspace.ts'
import type { FirstPersonRenderer } from '../vision/renderer.ts'
import type { LogPage, LogQuery } from '../store/activity-log.ts'
import type { FeedbackInput } from '../store/feedback.ts'
import type { ChatLine } from '../store/chat-log.ts'
import type { Manual } from '../store/manuals.ts'
import type { QuestProgressCache } from './quest-progress.ts'
import type { SurroundingsCache } from './recipe-book.ts'
import type { ObjectSchema } from './schema.ts'

/**
 * An image that comes with a tool result. Any tool can include one (rough pictures, images the owner uploaded, later
 * real screenshots, …); the layer above decides in one place whether the model sees it.
 */
export interface ToolImage {
  /**
   * What this image is (one sentence in English). Once the image is no longer attached, the placeholder left in the
   * history uses it.
   */
  label: string
  mediaType: 'image/png' | 'image/jpeg'
  data: Buffer
  /**
   * Which blocks this image shows (StoredBlocks in render/scene.ts). Only rough pictures have it; with it the panel
   * can give the owner a 3D preview to drag around.
   * Not given to the model.
   */
  blocks?: unknown
}

export interface ToolResult {
  content: string
  isError?: boolean
  /**
   * This content has to reach the model whole and isn't cut by the "limit for a single tool result" (manuals: half a
   * manual is worse than none).
   */
  keepWhole?: boolean
  /**
   * The same result as data, for the programs it writes (the data that tool() returns in a program); not given to the
   * model. Must be expressible as JSON.
   */
  data?: unknown
  /**
   * Images for the model. The layer above puts them into the message only when the current model can see images
   * (ctx.canSeeImages);
   * so content has to have text that makes sense without the image (at least what the image is).
   */
  images?: ToolImage[]
  /**
   * find_tools only: the tools this result found, by name. A model API that loads tool definitions on demand is given
   * these as references in place of the text.
   */
  toolReferences?: string[]
}

/** The manual interface tools need (ManualStore in store/manuals.ts satisfies it). */
export interface ManualAccess {
  list(): Manual[]
  get(name: string): Manual | undefined
  /**
   * It writes a manual itself (a method the owner taught it, written down). Throws a ManualError when it is invalid.
   */
  saveOwn(input: { name: string; summary: string; body: string }): Manual
}

/** The memory interface tools need (MemoryStore in store/memory.ts satisfies it). */
export interface MemoryAccess {
  set(key: string, text: string): void
  delete(key: string): boolean
  totalChars(): number
}

/**
 * The feedback book interface tools need. The context at submission (this turn's order, recent tool calls, …) is
 * attached by the layer above.
 */
export interface FeedbackAccess {
  /**
   * merged: it is the same problem as an earlier entry, and only that one's count went up. full: too much was
   * recorded today, and this one wasn't.
   */
  submit(input: FeedbackInput): { id: string; merged: boolean; count: number } | { full: true }
}

/**
 * Routines: programs it wrote run in the background and call tools one by one (agent/routine.ts). These are the few
 * openings the tools need; the texts are ready-made English.
 */
export interface RoutineAccess {
  /** Starts one. Gives error when one is already running or it can't be started. */
  start(code: string, opts: { name?: string; minutes?: number }): { started: string } | { error: string }
  /** How the running one is doing (or the last finished one when none is running); undefined when none has ever run. */
  status(): string | undefined
  /** Stops the running one; returns false when none is running. */
  stop(): boolean
}

/** The result of calling a tool from a program. */
export interface ProgramToolResult {
  ok: boolean
  /** The text the model would see. */
  text: string
  /** The same result as data (some tools have none). */
  data?: unknown
}

/** Which line: the one that talks (talk) or the one that works (work). See docs/TALK_WORK.md. */
export type LineName = 'talk' | 'work'

/** The bot's place in its squad (agent/squad.ts). */
export interface SquadAccess {
  /** A line for the activity log. */
  log(text: string): void
  /** Another bot of the squad by that name, spelled as it is; undefined: there is none. */
  mate(name: string): string | undefined
}

/**
 * Who is calling the tool: one of the two lines, or a helper the talk line sent off (helper, which only looks up and
 * changes nothing, see agent/helpers.ts).
 */
export type ToolLine = LineName | 'helper'

/**
 * The talk line's openings for sending off helpers, seeing them and stopping them (start_helper, helper_status). The
 * texts are ready-made English, and the work is done by agent/helpers.ts.
 */
export interface HelperAccess {
  /**
   * Sends one off to think about this; returns at once (its number, or why it couldn't be sent). manuals: names of
   * manuals whose text it is given with the task.
   */
  start(task: string, manuals?: readonly string[]): string
  /**
   * Sends one off with this question and waits for what it hands back. When it takes longer than the wait, the turn
   * is interrupted, or something arrives for the line (arrival), the text says so and what it hands back comes later
   * as an event.
   */
  ask(question: string, signal?: AbortSignal, manuals?: readonly string[], arrival?: AbortSignal): Promise<string>
  /**
   * Without id: those thinking and those that finished recently; with id: the details of that one. stop: stop that
   * one.
   */
  status(id: string | undefined, stop: boolean): string
}

/**
 * The talk line's openings for managing the work line (tell_work_line, work_line_status, stop_work). The texts are
 * ready-made English, and the work is done by agent/lines.ts.
 */
export interface WorkerAccess {
  /**
   * Hands a job to the work line or passes on a message; the original words people said at that moment are attached
   * verbatim by the layer above. Returns at once. reports: which of the work line's reports wake the talk line from
   * now on; left out, the choice in force stays.
   */
  tell(text: string, reports?: 'all' | 'questions'): string
  /** What the work line is doing now. */
  status(detail: boolean): Promise<string>
  /** Makes everything stop: the body's tasks, the routine, and the step the work line is thinking about. */
  stop(reason: string): Promise<string>
}

/** The work line's opening to the talk line (report), and a running routine's opening to wake its own work line. */
export interface TalkAccess {
  /** routine: the running routine that sent it (id and name), when it was not the work line itself. */
  report(text: string, question: boolean, routine?: string): string
  /** From a running routine: wake its own work line with a message while the routine keeps running. */
  toWork?(text: string, routine: string): string
}

/**
 * The talk line listening for a reply: after it said or whispered something, the named players' next chat lines wake
 * it without its name. The returned sentence states what is in force now, ready-made English for the tool result.
 */
export interface ListenAccess {
  listenTo(players: readonly string[]): string
}

/** Recent chat (ChatLog in store/chat-log.ts satisfies it), read-only. */
export interface ChatLogAccess {
  recent(opts: { since?: number; limit?: number; player?: string }): { lines: ChatLine[]; matched: number; kept: number }
}

/**
 * For what a tool starts and leaves going after its call has returned (a command left running on a computer): the
 * line counts as still at work until the outcome is handed over, and the outcome wakes it.
 */
export interface BackgroundAccess {
  /**
   * Notes that the line now waits for this (what: a phrase for status lines, in the bot's language). The function
   * returned hands over the outcome, once; its text is shown to the model as it is.
   */
  start(what: string): (outcome: string) => void
}

export interface ReminderAccess {
  /**
   * Registers a reminder and returns when it comes due (epoch ms). line is the line that set it: that is the one
   * woken when it comes due (the talk line when absent).
   */
  add(dueAt: number, note: string, line?: 'talk' | 'work'): { id: string; dueAt: number }
}

/** Hooks that notify the layer above while a tool runs. The tools themselves decide nothing. */
export interface ToolHooks {
  /**
   * The bot said something in public chat or a whisper. text is what was really sent; sent is what was unusual in the
   * outcome the body answered (how many lines it was split into, how many characters were cut, how many lines were
   * lost),
   * and note is the same as one sentence (for the log).
   */
  spoke?(info: { kind: 'say' | 'whisper'; to?: string; text: string; sent?: { lines?: number; cutChars?: number; droppedLines?: number }; note?: string }): void
  /** A task was started (or queued) successfully. */
  taskStarted?(task: TaskInfo): void
  /**
   * A request that makes the body cancel tasks is about to be sent (task.start in replace mode, or task.cancel).
   * The body sends the "task cancelled" events first and answers afterwards, so cancellations received between this
   * moment and cancelEnd were caused by us.
   */
  cancelStart?(): void
  /** The request above is over (successful or not). ids are the tasks the response says were cancelled. */
  cancelEnd?(ids: readonly string[]): void
  /**
   * A command is about to be run as the bot. System messages received meanwhile are this command's echo (already in
   * the tool result).
   */
  commandStart?(): void
  commandEnd?(): void
  /**
   * run_program started running a program / finished it: the layer above groups the tools this program calls in the
   * log.
   */
  programStarted?(code: string): void
  programEnded?(how: { ok: boolean; note: string }): void
}

export interface ToolContext {
  botName: string
  /** The lifetime of this invocation; offline computations may stop with their caller. */
  signal?: AbortSignal
  /**
   * A signal for this call that fires when something is queued for the calling line (someone speaks to it, the other
   * line or a helper hands something over): a tool that only waits ends its wait on it.
   */
  arrival?(): AbortSignal
  /**
   * Which line is calling. When given, the other line's business called by name isn't run, and the reply says
   * truthfully whose it is (the talk line calling a tool that moves the body, the work line calling say).
   * When the layer above doesn't provide it, lines aren't distinguished: whatever is found by name runs.
   */
  line?: LineName
  /** Only the talk line has it: handing over jobs, seeing the work line, halting. */
  worker?: WorkerAccess
  /** Only the work line has it: reporting to the talk line and asking it. */
  talk?: TalkAccess
  /** Only the talk line has it: listening for a player's reply to what it said (say and whisper with listen). */
  listen?: ListenAccess
  /** Only the talk line has it: sending off helpers, seeing them, stopping them. */
  helpers?: HelperAccess
  /**
   * A helper's number (h3): when given, the caller is a helper the talk line sent off (line is ignored). It only
   * looks up and changes nothing: what is outside its list and speaks, moves the body
   * or records things isn't run when called by name, and the reply says so truthfully (otherLine in tools/index.ts).
   */
  helper?: string
  /** Recent chat. Without it from the layer above, recent_chat can't be used. */
  chatLog?: ChatLogAccess
  /**
   * The activity log (ActivityLog in store/activity-log.ts satisfies it), read-only. Without it from the layer above,
   * read_log can't be used.
   */
  activityLog?: { search(query: LogQuery): LogPage }
  /** Which seat run_program takes: each line runs its own programs without holding up the other. */
  programSlot?: string
  /** Set for calls a routine makes: its id and name, as the talk line is told them. */
  routine?: string
  bridge: BridgeApi
  memory: MemoryAccess
  reminders: ReminderAccess
  /** Only the work line has it: being woken by what a tool left going in the background. */
  background?: BackgroundAccess
  watchers?: WatcherAccess
  manuals: ManualAccess
  /**
   * Local packdata (quest book, item table). When the layer above doesn't provide it, or a part of it couldn't be
   * loaded, the tools that use it fall back to asking the server.
   */
  packdata?: PackData
  /** A short-lived cache of quest book progress. Without it from the layer above, the server is asked every time. */
  questProgress?: QuestProgressCache
  /**
   * A short-lived cache of nearby machines and crafting tables (used when looking up how things are made). Without it
   * from the layer above, the body is asked every time.
   */
  surroundings?: SurroundingsCache
  /**
   * For making its own designs: the sandbox that runs programs, blueprint drafts, images the owner uploaded. Without
   * it from the layer above, these tools can't be used.
   */
  design?: DesignWorkspace
  /** Offline native production calculations and immutable analysis records; never a body action. */
  planner?: PlannerWorkspace
  /** On-demand reconstruction of a frozen eye-level observation; never moves the body. */
  firstPerson?: Pick<FirstPersonRenderer, 'render'>
  /**
   * The base methods (store/methods.ts). Without them from the layer above, base_methods and set_base_method can't be
   * used, and their entries aren't included elsewhere either.
   */
  methods?: MethodAccess
  /** The to-do list (store/todo.ts). Without it from the layer above, todo can't be used. */
  todo?: TodoAccess
  /** The feedback book. Without it from the layer above, report_problem can't be used. */
  feedback?: FeedbackAccess
  /** Only for a bot in a squad. */
  squad?: SquadAccess
  /** Background routines. Without them from the layer above, start_routine and its companions can't be used. */
  routines?: RoutineAccess
  /**
   * Calls a tool from a run_program program: only lookups are allowed (no starting tasks, no changing things).
   * Without it from the layer above, programs can't call tools.
   */
  queryFromProgram?(name: string, input: unknown): Promise<ProgramToolResult>
  hooks: ToolHooks
  /**
   * Whether the current model can see images. Absent from the layer above means it can't: tools with pictures give
   * only the text.
   */
  canSeeImages?(): boolean
  /**
   * What the "limit for a single tool result" (that setting on the panel) is now. The value a run_program program
   * returns is cut by it too (with a note when it was).
   * DEFAULT_RESULT_MAX_CHARS when the layer above doesn't provide it.
   */
  maxResultChars?(): number
  now(): number
  /**
   * When looking up quest book progress without the model saying whose, it is this player's: the first on the owner
   * list; without a list, the player who just spoke with it; undefined when there is neither.
   * Absent from the layer above means undefined.
   */
  defaultPlayer?(): string | undefined
  /**
   * bot.command's output has only what the server answered at the moment of execution; what arrives a moment later
   * comes as bot.message events.
   * This function waits waitMs and then returns the system messages received after since. When the layer above
   * doesn't provide it, tools use only output.
   */
  laterMessages?(since: number, waitMs: number): Promise<string[]>
}

export interface Tool {
  name: string
  /** For the model: English, short and precise. */
  description: string
  inputSchema: ObjectSchema
  /** Preserve native machine-readable data, including English names and source fingerprints. */
  rawData?: boolean
  /** input has already been checked against inputSchema. Returning a string is the same as { content }. */
  run(ctx: ToolContext, input: any): Promise<ToolResult | string>
  /**
   * A line in the library index (English, after the name): main parameters, what it does, what is in data.
   * Those that aren't in the tool list (library functions, and picture tools when the model can't see images) are
   * known to the model only by this line, so all of them must have one.
   */
  brief?: string
  /**
   * A picture tool: in the tool list only when the current model can see images. When it can't, it can still be
   * called (from programs or directly by the model) and gives text.
   */
  picture?: boolean
  /**
   * The description and parameters with which a picture tool stays in the list when the model can't see images: they
   * mention only the text it gives, not pictures.
   * A picture tool without this is left out of the list entirely when images can't be seen, and is listed in the
   * library index instead.
   */
  textOnly?: { description: string; inputSchema: ObjectSchema }
}

/** The number used when nobody says what the "limit for a single tool result" is (the same as the config's default). */
export const DEFAULT_RESULT_MAX_CHARS = 20_000

export function fail(content: string): ToolResult {
  return { content, isError: true }
}

/** The error tools use to leave early: its message goes back to the model as an isError result. */
export class ToolFailure extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolFailure'
  }
}
