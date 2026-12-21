// Activity-log entries → what the panel draws. Only this file knows what log entries look like: when their shape
// changes, change it here. Pure functions that never touch the page (tests/logmodel.test.ts runs them).
//
// The log comes in two shapes, and both are read:
//   new: one model_call per model call (with `call`: it appears when the model starts thinking and is updated in place
//        when it ends); tool calls carry `source` (model / program / routine) and `step`; a run of a program it wrote
//        is one `run` entry (with `run`, updated in place while it runs); a routine's steps no longer go into the log,
//        only the failed ones, as one tool_result each.
//   old: no model_call; every tool a routine or a program called is two entries, told apart by the "[例程 r3] " or
//        "[程序] " the text starts with; how many times a turn called the model is only in its
//        "第 N 轮结束（调了 N 次模型…）" line.
//
// What is drawn is a timeline, in entry order:
//   msg     something said: by a player, by it, by the owner on the panel                    — talk
//   relay   one exchange between the two lines: handing over, a report or question, a halt  — talk (it joins both sides)
//   work    one stretch of a turn: some of the model's steps, each with the tools it called — the model's decisions
//   run     one run of a program it wrote (a routine, or a run_program not under any step)  — the model's decisions
//   note    a note or an error                                         — errors are the model's decisions, notes everything
//   events  game events in a row (system messages, who joined, a task starting…)             — everything
// When something else comes in the middle of a turn (it said something, someone else spoke), the turn is cut into
// stretches before and after, each a `work` item, so the timeline stays in order.
//
// Two lanes: an AI player has a talk line and a work line, each with its own model calls (the entry's `agent`: talk /
// work; entries from before the split have none). Helpers the talk line sends off (agent: helper, helper: h3) take no
// turn number: their steps are grouped by helper id into one stretch (turn.helper), drawn in the work lane; the
// entry that hands back to the talk line when one ends is a relay (type: helper).
//   talk  what was said, and the talk line's own steps; who joined or left the server
//   work  the rest: the work line's (or the only line's) steps, routines, the body's events, notes and errors
// layoutRows lays the timeline out in rows: on the left what is in the talk lane, on the right what follows it in the
// work lane. Top to bottom is the order; nothing on the right is drawn above what led to it.
//
// Text: every string in the items, turns and rows built here is ready to show. The panel's own words are translated
// when they are built; the brain's words are as it wrote them. Only the module-level tables hold keys (LINE_NAMES,
// RELAY_LABELS, CLOSING_HINT): show those with t().

import { N_, _, t } from '@/i18n'

/** Which level each thing on the timeline belongs to: 1 talk, 2 plus the model's decisions, 3 everything. */
export const LEVEL = { talk: 1, work: 2, all: 3 } as const
export type Level = (typeof LEVEL)[keyof typeof LEVEL]

/** The two lanes the timeline is drawn in. */
export type Lane = 'talk' | 'work'
/** Where something was said: public chat, a whisper in the game, or only on the panel (between the owner and it). */
export type Channel = 'public' | 'whisper' | 'panel'
/** Who started a tool call: the model itself, a run_program's program, or a background routine. */
export type Source = 'model' | 'program' | 'routine'

// ── Entries, as the brain sends them (docs/BRAIN_SPEC.md, "Panel data API"; src/store/activity-log.ts) ──

/** One exchange between the two lines, as a relay entry carries it. */
export interface RelayInfo {
  /** tell, report, question, result, progress, trouble, stop, helper. */
  type?: string
  from?: string
  to?: string
  quotes?: number
  /** progress: what the work line is still waiting on. */
  waiting?: unknown
}

/** A run of a program it wrote, as a run entry (and a routine's start and end) carries it. */
export interface RunSnapshot {
  id?: string
  kind?: string
  name?: string
  status?: string
  startedAt?: number
  endedAt?: number
  calls?: number
  tasks?: number
  errors?: number
  waiting?: string
  waits?: number
  waitedMs?: number
  file?: string
}

/** One model call, as a model_call entry carries it. */
export interface ModelCall {
  /** thinking, done, failed, halted. */
  state?: string
  /** turn, compact, helper. */
  purpose?: string
  step?: number
  /** The wrap-up step given after the per-turn step limit. */
  final?: boolean
  startedAt?: number
  ms?: number
  model?: string
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /** tool_calls, end, truncated, other, error, halted. */
  stop?: string
  toolCalls?: number
  errorKind?: string
  error?: string
}

/** An activity-log entry as the brain sends it. Old logs lack most of the optional fields. */
export interface LogEntry {
  id: number
  time: number
  kind: string
  text: string
  who?: string
  detail?: string
  isError?: boolean
  turn?: number
  helper?: string
  step?: number
  agent?: string
  source?: string
  runId?: string
  run?: RunSnapshot
  call?: ModelCall
  relay?: RelayInfo
  channel?: string
  to?: string
  sent?: { lines?: number; cutChars?: number; droppedLines?: number }
  pictures?: string[]
  scenes?: string[]
  /** Stamped by the log store each time the entry arrives or changes in place, so what was built from it can tell. */
  _seq?: number
}

// ── The timeline ──

/** One tool call and its result. */
export interface ToolCall {
  key: string
  id: number
  name: string
  time: number
  /** The arguments in one line (the call's text); undefined for a result whose call is not among the entries. */
  args: string | undefined
  /** The arguments in full (the call's detail). */
  argsDetail: string | undefined
  pending: boolean
  isError: boolean
  result: string | undefined
  resultDetail: string | undefined
  ms: number | undefined
  /** Picture ids (/api/pictures/file?id=), and those of them that have a 3D scene too (/api/pictures/model?id=). */
  pictures: string[]
  scenes: string[]
  /** run_program: the run of its program. */
  run: RunItem | undefined
}

/** A step's model call: the model_call entry's call, with the entry's id, text and error flag. */
export interface StepCall extends ModelCall {
  id: number
  text: string
  isError: boolean
}

export interface StepText {
  id: number
  time: number
  text: string
}

export interface StepNote {
  id: number
  time: number
  tone: 'info' | 'error'
  text: string
  detail: string | undefined
}

/** One model step: its call, what it wrote, the tools it called. Old logs have no step numbers (n is undefined). */
export interface Step {
  key: string
  n: number | undefined
  time: number
  call: StepCall | undefined
  texts: StepText[]
  tools: ToolCall[]
  notes: StepNote[]
}

/** A turn (or a helper's run), summed up over all its stretches on the timeline. */
export interface TimelineTurn {
  /** The turn's number; a helper's is "h:" and its id (h:h3). */
  id: number | string
  key: string
  agent: string | undefined
  /** A helper's id (h3); undefined for a turn. */
  helper: string | undefined
  /** A helper: the task the talk line gave it, in full. */
  task: string | undefined
  startedAt: number | undefined
  firstTime: number
  endedAt: number | undefined
  open: boolean
  /** Whether the turn's start is among the entries (it may not be, halfway through paging back). */
  hasStart: boolean
  /** What woke it (the brain's words). */
  trigger: string
  model: string
  /** What the model was shown (the start entry's detail). */
  seen: string | undefined
  /** How many times it called the model: from its end line, or counted from the model_call entries. */
  calls: number | undefined
  steps: number
  tools: number
  errors: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  hasTokens: boolean
  modelMs: number
  /** How it ended (the brain's words): a helper always says; a turn only when it was cut short at the step limit. */
  ending: string | undefined
  /** Old logs: no per-step accounts. */
  legacy: boolean
  parts: WorkItem[]
  /** The newest of its entries (the log store's _seq): changes whenever any of it changes. */
  rev: number
}

/** The state of one run of a program: from its run entries (new logs), or counted from its steps (old logs). */
export interface RunState {
  /** r3 (a routine), p12 (a run_program's program). */
  id: string
  /** routine or program. */
  kind: string
  name: string
  /** running, done, failed, stopped, limit. */
  status: string
  startedAt: number
  endedAt: number | undefined
  calls: number
  tasks: number
  errors: number
  /** The step it is waiting on while it runs (the brain's words). */
  waiting: string | undefined
  file: string | undefined
  waits?: number
  waitedMs?: number
  /** Old logs, still running: when its last step came in. */
  lastActivity?: number
}

interface ItemBase {
  /** Stable across rebuilds: the React key. */
  key: string
  level: Level
  time: number
  agent: string | undefined
  /** Changes whenever what the item shows changes (compare with ===). */
  rev: string
}

export interface MsgItem extends ItemBase {
  type: 'msg'
  lane: 'talk'
  id: number
  /** owner: the owner on the panel; bot: it; player: someone in the game. */
  role: 'owner' | 'bot' | 'player'
  channel: Channel
  /** It whispered to this player. */
  to: string | undefined
  whisper: boolean
  /** A program said it for it (the model did not write it). */
  program: boolean
  who: string
  text: string
  /** A chat line: why it did not wake the model; its own: how many lines were cut when it was sent. */
  note: string | undefined
  sent: LogEntry['sent']
}

export interface RelayItem extends ItemBase {
  type: 'relay'
  lane: 'both'
  id: number
  /** tell, report, question, result, progress, trouble, stop, helper (relayLabel() names it). */
  kind: string
  /** progress: what the work line is still waiting on. */
  waiting: string | undefined
  from: string
  to: string
  quotes: number
  text: string
  /** A helper handing back: which one, and how it ended (the brain's words). */
  helper: string | undefined
  ending: string | undefined
  /** It only went into the other line's background and did not wake it. */
  background: boolean
  detail: string | undefined
  isError: boolean
  turn: number | undefined
}

export interface WorkItem extends ItemBase {
  type: 'work'
  lane: Lane
  turn: TimelineTurn
  /** Which stretch of the turn this is (0 the first). */
  index: number
  steps: Step[]
  /** Notes before its first step. */
  notes: StepNote[]
  count: number
}

export interface RunItem extends ItemBase {
  type: 'run'
  lane: Lane
  firstId: number
  run: RunState
  /** Old logs: counted from the entries (there is no summary from the brain). */
  legacy: boolean
  /** The program; how it ended, in full and in one line (the brain's words). */
  code: string | undefined
  summary: string | undefined
  ending: string | undefined
  /** The steps that failed (new logs only log these; old logs: the failed ones among all its calls). */
  failed: ToolCall[]
  /** Old logs: every step. New logs keep those in /api/runs/records, so this is empty. */
  calls: ToolCall[]
  count: number
  /** The run entry's text (new logs). */
  text?: string
  /** Old logs: when its last step came in. */
  lastTime?: number
  /** The stretch of a turn it hangs under (a run_program's program); undefined for one with its own row. */
  host?: WorkItem
}

export interface NoteItem extends ItemBase {
  type: 'note'
  lane: Lane
  id: number
  tone: 'info' | 'error'
  /** Model, Tool call, Result, Error or Note (translated). */
  label: string
  text: string
  detail: string | undefined
  /** A model call outside any turn (compacting the history). */
  call?: ModelCall
  /** Set by layoutRows on the same note several times in a row: how many, and when the last came. */
  times?: number
  lastTime?: number
}

export interface EventLine {
  id: number
  time: number
  text: string
  detail: string | undefined
  /** A system message (the "System message:" in front is taken off the text). */
  system: boolean
  kind: string
}

export interface EventsItem extends ItemBase {
  type: 'events'
  lane: Lane
  lines: EventLine[]
  count: number
}

export type TimelineItem = MsgItem | RelayItem | WorkItem | RunItem | NoteItem | EventsItem
/** What goes on one side of a row: everything but the relays, which span both. */
export type SideItem = Exclude<TimelineItem, RelayItem>

export interface Timeline {
  items: TimelineItem[]
  /** Each turn's summary by its id (a turn's number, a helper's "h:<id>"); every stretch of it points at it. */
  turns: Map<number | string, TimelineTurn>
}

// ── Reading the brain's lines ──

const ROUTINE_PREFIX = /^\[例程 (r\d+)\] ?/
const PROGRAM_PREFIX = /^\[程序\] ?/
// These read what the brain wrote into the log, in the bot's language: each tries the Chinese wording first (old
// logs, bots speaking Chinese), then the English one. What only old logs have (the two prefixes above,
// ROUTINE_START / ROUTINE_END below) is only in Chinese.
const RUN_STEP_PREFIX = /^\[(?:例程|程序|routine|program)[^\]#]*(?:#(\d+))?\] ?/i
const TURN_START = [/^第 (\d+) 轮开始(?:（(.*?)）)?：?([\s\S]*)$/, /^Turn (\d+) started(?: \((.*?)\))?(?:: ?|$)([\s\S]*)$/]
// After the colon: how the turn ended (only when there is something to say: "Reached the 20-step limit per turn;
// step 21 was the closing step")
const TURN_END = [/^第 (\d+) 轮结束（调了 (\d+) 次模型(?:，(.*?))?）(?:：([\s\S]*))?$/, /^Turn (\d+) ended \((\d+) model calls?(?:, (.*?))?\)(?:: ([\s\S]*))?$/]
const HELPER_START = [/^子思维 (h\d+) 开始(?:（(.*?)）)?：?([\s\S]*)$/, /^Helper (h\d+) started(?: \((.*?)\))?(?:: ?|$)([\s\S]*)$/]
const HELPER_END = [/^子思维 (h\d+) (?:结束（调了 (\d+) 次模型[^）]*）|没想完)/, /^Helper (h\d+) (?:ended \((\d+) model calls?[^)]*\)|did not finish)/]
/** After the colon of a helper's end line: how it ended. */
const HELPER_ENDING = [/：([^：]*)$/, /: ([^:]*)$/]
const ROUTINE_START = /^例程 (r\d+)（([\s\S]*?)）开始在后台跑/
const ROUTINE_END = /^例程 (r\d+)（([\s\S]*?)）(跑完了|停了)：?([\s\S]*)$/
const SYSTEM_MESSAGE = /^(?:系统消息：|System message: ?)/
const COMINGS = /(进入了服务器|离开了服务器|joined the server|left the server)$/
/** The start of an exchange between the lines, taken off its text: "对话线 → 干活线：", "Work line → talk line (question): ". */
const RELAY_PREFIX = [/^[^：\n]{0,40}→[^：\n]{0,40}：/, /^[^:\n]{0,40}→[^:\n]{0,120}: /]
/** A helper handing back: the parentheses at the start say how it ended. */
const RELAY_ENDING = [/（([^）]*)）：$/, /\(([^)]*)\): $/]
const RELAY_BACKGROUND = /只作背景|background only/i
/** Said by a program for it, not written by the model: its detail says so. */
const SAID_BY_PROGRAM = /程序替它说|the program said this/i
const ONLY_SAID_BY_PROGRAM = [/^这句话是程序替它说的(，不是模型说的)?。?$/, /^The program said this for it(, not the model)?\.?$/i]

/** The first of several patterns that matches. */
function matchAny(patterns: readonly RegExp[], text: string): RegExpExecArray | null {
  for (const re of patterns) {
    const m = re.exec(text)
    if (m) return m
  }
  return null
}

/** A table's own entry (never something every object has, like "constructor"). */
const own = (table: Readonly<Record<string, string>>, key: string | undefined): string | undefined =>
  key !== undefined && Object.hasOwn(table, key) ? table[key] : undefined

/** The lane an entry's agent is drawn in. */
export const laneOfAgent = (agent: string | undefined): Lane => (agent === 'talk' ? 'talk' : 'work')

/** The lines' names, as keys: show them with t(). */
export const LINE_NAMES: Record<string, string> = { talk: N_('Talk line'), work: N_('Work line'), helper: N_('Helper') }

/**
 * The tag on a turn (on a helper's stretch) on the Chat page: which line it was, translated. Only the entry's own agent
 * is read, never /api/status, so a row drawn before the status first arrives does not stay "Model" once it does.
 * Entries from before the two lines have no agent: "Model" (there was one line then).
 */
export function turnTag(item: { agent?: string | undefined; turn?: { helper?: string | undefined } | undefined }): string {
  if (item.turn?.helper) return _('Helper')
  const name = own(LINE_NAMES, item.agent)
  return name ? t(name) : _('Model')
}

/** What the last step of a turn at the step limit is (a key: show it with t()). */
export const CLOSING_HINT = N_(
  'One extra step given after the per-turn step limit: on the talk line only say and whisper run (what it writes is shown only to you); the work line and helpers cannot call tools. The turn ends after this step',
)

/** Whether a turn is at its step limit, on the wrap-up step. */
export const closingNow = (turn: { maxSteps?: number; steps?: number } | null | undefined): boolean =>
  typeof turn?.maxSteps === 'number' && (turn.steps ?? 0) >= turn.maxSteps

/**
 * Who started a tool call or result (the model, a run_program's program, a background routine), which run it belongs
 * to, and its text without the prefix. New logs say so in `source` / `runId`; old ones only by the "[例程 r3] " or
 * "[程序] " the text starts with. n: which call of its run a failed step was ("[例程 r3 #12] ").
 */
export function sourceOf(entry: Pick<LogEntry, 'text' | 'source' | 'runId'>): {
  source: Source
  runId: string | undefined
  text: string
  n?: number | undefined
} {
  const text = String(entry.text ?? '')
  if (entry.source === 'model' || entry.source === 'program' || entry.source === 'routine') {
    const tagged = entry.source === 'model' ? null : RUN_STEP_PREFIX.exec(text)
    return {
      source: entry.source,
      runId: entry.runId,
      text: tagged ? text.slice(tagged[0].length) : text,
      n: tagged?.[1] !== undefined ? Number(tagged[1]) : undefined,
    }
  }
  const routine = ROUTINE_PREFIX.exec(text)
  if (routine) return { source: 'routine', runId: routine[1], text: text.slice(routine[0].length) }
  const program = PROGRAM_PREFIX.exec(text)
  if (program) return { source: 'program', runId: entry.runId, text: text.slice(program[0].length) }
  return { source: 'model', runId: entry.runId, text }
}

const seqOf = (entry: LogEntry): number => (typeof entry._seq === 'number' ? entry._seq : entry.id)

function newTool(entry: LogEntry, text: string | undefined): ToolCall {
  return {
    key: `c${entry.id}`,
    id: entry.id,
    name: entry.who ?? '?',
    time: entry.time,
    args: text,
    argsDetail: entry.detail,
    pending: true,
    isError: false,
    result: undefined,
    resultDetail: undefined,
    ms: undefined,
    pictures: [],
    scenes: [],
    run: undefined,
  }
}

function finishTool(tool: ToolCall, entry: LogEntry, text: string): void {
  tool.pending = false
  tool.result = text
  tool.resultDetail = entry.detail
  tool.isError = entry.isError === true
  tool.ms = Math.max(0, entry.time - tool.time)
  tool.pictures = entry.pictures ?? []
  tool.scenes = entry.scenes ?? []
}

const SNAPSHOT_KEYS = ['id', 'kind', 'name', 'status', 'startedAt', 'endedAt', 'calls', 'tasks', 'errors', 'waits', 'waitedMs', 'file'] as const

/** What a run entry says over what was known of the run. */
function applyRunSnapshot(item: RunItem, snapshot: RunSnapshot | undefined): void {
  if (!snapshot || typeof snapshot !== 'object') return
  const run = item.run as unknown as Record<string, unknown>
  for (const key of SNAPSHOT_KEYS) if (snapshot[key] !== undefined) run[key] = snapshot[key]
  item.run.waiting = snapshot.status === 'running' ? snapshot.waiting : undefined
}

interface RunFields {
  id: string
  kind: string
  name: string | undefined
  time: number
  firstId: number
  agent: string | undefined
  legacy?: boolean
}

/**
 * Entries (in id order) → the timeline: `items` in order, and `turns`, each turn's summary (every `work` stretch of a
 * turn points at it).
 */
export function buildTimeline(entries: readonly LogEntry[]): Timeline {
  const items: TimelineItem[] = []
  const turns = new Map<number | string, TimelineTurn>()
  /** A run's key → the run. */
  const runs = new Map<string, RunItem>()
  /** Old logs: which run r3 means now (numbering starts over when the brain restarts, so the same r3 can be another run). */
  const legacyRunByName = new Map<string, RunItem>()
  /** Every run, those hanging under a step too. */
  const allRuns: RunItem[] = []
  /** The newest entry (the log store's _seq) in each work, run and events item, for its rev. */
  const newest = new Map<WorkItem | RunItem | EventsItem, number>()
  /** Where entries without a turn go (old logs: the tools a program called): the latest turn, waiting for a run_program. */
  let lastWork: TimelineTurn | undefined

  const push = <T extends TimelineItem>(item: T): T => {
    items.push(item)
    return item
  }

  const touch = (item: WorkItem | RunItem | EventsItem, entry: LogEntry): void => {
    item.count++
    const seq = seqOf(entry)
    if (seq > (newest.get(item) ?? 0)) newest.set(item, seq)
  }

  const newRun = (key: string, fields: RunFields): RunItem => {
    const run: RunItem = {
      type: 'run',
      level: LEVEL.work,
      lane: laneOfAgent(fields.agent),
      key,
      time: fields.time,
      firstId: fields.firstId,
      agent: fields.agent,
      run: {
        id: fields.id,
        kind: fields.kind,
        name: fields.name ?? '',
        status: 'running',
        startedAt: fields.time,
        endedAt: undefined,
        calls: 0,
        tasks: 0,
        errors: 0,
        waiting: undefined,
        file: undefined,
      },
      legacy: fields.legacy === true,
      code: undefined,
      summary: undefined,
      ending: undefined,
      failed: [],
      calls: [],
      count: 0,
      rev: '',
    }
    allRuns.push(run)
    return run
  }

  const turnOf = (id: number | string, entry: LogEntry): TimelineTurn => {
    let turn = turns.get(id)
    if (!turn) {
      turn = {
        id,
        key: `t${id}@${entry.id}`,
        agent: entry.agent,
        helper: undefined,
        task: undefined,
        startedAt: undefined,
        firstTime: entry.time,
        endedAt: undefined,
        open: true,
        hasStart: false,
        trigger: '',
        model: '',
        seen: undefined,
        calls: undefined,
        steps: 0,
        tools: 0,
        errors: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        hasTokens: false,
        modelMs: 0,
        ending: undefined,
        legacy: false,
        parts: [],
        rev: 0,
      }
      turns.set(id, turn)
    }
    return turn
  }

  /** The stretch of the turn things go into now; when something else came after it on the timeline, a new one. */
  const partOf = (turn: TimelineTurn, entry: LogEntry, startsStep: boolean): WorkItem => {
    let part = turn.parts[turn.parts.length - 1]
    const interrupted = part !== undefined && items[items.length - 1] !== part
    if (!part || (interrupted && startsStep)) {
      part = push<WorkItem>({
        type: 'work',
        level: LEVEL.work,
        lane: laneOfAgent(entry.agent),
        key: `${turn.key}#${turn.parts.length}`,
        time: entry.time,
        agent: entry.agent,
        turn,
        index: turn.parts.length,
        steps: [],
        notes: [],
        count: 0,
        rev: '',
      })
      turn.parts.push(part)
    }
    return part
  }

  const newStep = (part: WorkItem, entry: LogEntry, n: number | undefined): Step => {
    const step: Step = { key: `s${entry.id}`, n, time: entry.time, call: undefined, texts: [], tools: [], notes: [] }
    part.steps.push(step)
    return step
  }

  /** New logs: the turn's step with this number (it may be in an earlier stretch); otherwise a new one in this stretch. */
  const stepByNumber = (turn: TimelineTurn, entry: LogEntry, n: number | undefined): { part: WorkItem; step: Step } => {
    for (let p = turn.parts.length - 1; p >= 0; p--) {
      const part = turn.parts[p]!
      for (let s = part.steps.length - 1; s >= 0; s--) if (part.steps[s]!.n === n) return { part, step: part.steps[s]! }
    }
    const part = partOf(turn, entry, true)
    turn.steps++
    return { part, step: newStep(part, entry, n) }
  }

  /** Old logs have no steps: a turn's things go in order, and every model text and tool call may start a new stretch. */
  const legacyStep = (turn: TimelineTurn, entry: LogEntry, startsStep: boolean): { part: WorkItem; step: Step } => {
    const part = partOf(turn, entry, startsStep)
    const step = part.steps[part.steps.length - 1] ?? newStep(part, entry, undefined)
    return { part, step }
  }

  /** The step an entry goes in: by its number (new logs), or the current one (old logs). */
  const stepOf = (turn: TimelineTurn, entry: LogEntry): { part: WorkItem; step: Step } =>
    typeof entry.step === 'number' ? stepByNumber(turn, entry, entry.step) : legacyStep(turn, entry, true)

  const stamp = (turn: TimelineTurn, part: WorkItem, entry: LogEntry): void => {
    touch(part, entry)
    const seq = seqOf(entry)
    if (seq > turn.rev) turn.rev = seq
  }

  const pendingTool = (turn: TimelineTurn, name: string): { part: WorkItem; tool: ToolCall } | undefined => {
    for (let p = turn.parts.length - 1; p >= 0; p--) {
      const part = turn.parts[p]!
      for (let s = part.steps.length - 1; s >= 0; s--) {
        const tools = part.steps[s]!.tools
        for (let x = tools.length - 1; x >= 0; x--) {
          const tool = tools[x]!
          if (tool.pending && tool.name === name) return { part, tool }
        }
      }
    }
    return undefined
  }

  const legacyRun = (runId: string, entry: LogEntry, name: string): RunItem => {
    let run = legacyRunByName.get(runId)
    // This number's last run has ended and a new call came (not the result of a step still on its way when it
    // stopped): another run, whose start is not among these entries
    if (run && run.run.endedAt !== undefined && entry.kind === 'tool_call' && entry.time > run.run.endedAt + 2000) run = undefined
    if (!run) {
      run = push(newRun(`r${runId}@${entry.id}`, { id: runId, kind: 'routine', name, time: entry.time, firstId: entry.id, agent: entry.agent, legacy: true }))
      runs.set(run.key, run)
      legacyRunByName.set(runId, run)
    }
    return run
  }

  /** New logs: the run an entry belongs to, by its file (unique), or without one by its number and first entry. */
  const runByEntry = (entry: LogEntry): RunItem | undefined => {
    const snapshot = entry.run
    const id = entry.runId ?? snapshot?.id
    if (id === undefined) return undefined
    const file = snapshot?.file
    let item = file !== undefined ? runs.get(`f:${file}`) : undefined
    // Entries without a file (the failed steps) go to the latest run with this number
    if (!item) item = legacyRunByName.get(`new:${id}`)
    if (!item || (file !== undefined && item.run.file !== undefined && item.run.file !== file)) {
      item = newRun(file !== undefined ? `f:${file}` : `r${id}@${entry.id}`, {
        id,
        kind: snapshot?.kind ?? (entry.source === 'program' ? 'program' : 'routine'),
        name: snapshot?.name,
        time: snapshot?.startedAt ?? entry.time,
        firstId: entry.id,
        agent: entry.agent,
      })
      // A run_program's program hangs under the tool call waiting for it; a routine has its own row on the timeline.
      // A helper's program hangs in the helper's own stretch
      const owner = typeof entry.helper === 'string' ? turns.get(`h:${entry.helper}`) : lastWork
      const host = item.run.kind === 'program' && owner ? pendingTool(owner, 'run_program') : undefined
      if (host) {
        host.tool.run = item
        item.host = host.part
      } else {
        push(item)
      }
      legacyRunByName.set(`new:${id}`, item)
    }
    if (file !== undefined) runs.set(`f:${file}`, item)
    return item
  }

  const bump = (item: RunItem, entry: LogEntry): void => {
    touch(item, entry)
    // A run under a step changed: that stretch must be redrawn too
    if (item.host) stamp(item.host.turn, item.host, entry)
  }

  /** Which turn an entry belongs to: a helper's by its id (h:h3), the others by the turn number. */
  const turnKeyOf = (entry: LogEntry): number | string => (typeof entry.helper === 'string' ? `h:${entry.helper}` : (entry.turn ?? 0))

  for (const entry of entries) {
    const kind = entry.kind
    const hasTurn = typeof entry.turn === 'number' || typeof entry.helper === 'string'

    if (kind === 'chat' || kind === 'whisper' || kind === 'say' || kind === 'reply' || kind === 'command') {
      const where = whereSaid(entry)
      // Said by a program for it (not written by the model): its detail says so
      const program = (kind === 'say' || kind === 'reply') && SAID_BY_PROGRAM.test(String(entry.detail ?? ''))
      push<MsgItem>({
        type: 'msg',
        level: LEVEL.talk,
        lane: 'talk',
        key: `m${entry.id}`,
        id: entry.id,
        time: entry.time,
        agent: entry.agent,
        role: kind === 'command' ? 'owner' : kind === 'say' || kind === 'reply' ? 'bot' : 'player',
        // public: public chat in the game | whisper: a whisper in the game (its own carry `to`) | panel: only on the panel
        channel: where.channel,
        to: where.to,
        whisper: where.channel === 'whisper',
        program,
        who: entry.who ?? (kind === 'command' ? _('Panel') : ''),
        text: where.text,
        // A chat line: why it did not wake the model; its own: how many lines were cut when sent. A note that only says
        // a program said it is not repeated (the mark says so)
        note: program && matchAny(ONLY_SAID_BY_PROGRAM, String(entry.detail ?? '').trim()) ? undefined : entry.detail,
        sent: entry.sent,
        rev: String(seqOf(entry)),
      })
      continue
    }

    if (kind === 'relay') {
      const relay = entry.relay ?? {}
      const text = String(entry.text ?? '')
      const prefix = matchAny(RELAY_PREFIX, text)?.[0] ?? ''
      push<RelayItem>({
        type: 'relay',
        level: LEVEL.talk,
        lane: 'both',
        key: `y${entry.id}`,
        id: entry.id,
        time: entry.time,
        agent: entry.agent,
        // tell: handing over or passing on | report: a report on the way | question: asking, waiting for the answer |
        // result: stopped, its last words | progress: still at it (waiting on a task or routine) | trouble: something
        // went wrong | stop: a halt
        kind: relay.type ?? 'tell',
        waiting: typeof relay.waiting === 'string' ? relay.waiting : undefined,
        from: relay.from ?? entry.agent ?? 'talk',
        to: relay.to ?? (entry.agent === 'work' ? 'talk' : 'work'),
        quotes: relay.quotes ?? 0,
        text: text.slice(prefix.length),
        // A helper handing back: which one, and how it ended (in the parentheses at the start: finished, stopped…)
        helper: typeof entry.helper === 'string' ? entry.helper : undefined,
        ending: relay.type === 'helper' ? matchAny(RELAY_ENDING, prefix)?.[1] : undefined,
        // With the two lines going back and forth idle, this one only went into the background and woke nobody (the
        // brain says so in parentheses at the start)
        background: RELAY_BACKGROUND.test(prefix),
        detail: entry.detail,
        isError: entry.isError === true,
        turn: entry.turn,
        rev: String(seqOf(entry)),
      })
      continue
    }

    if (kind === 'turn' && hasTurn) {
      const turn = turnOf(turnKeyOf(entry), entry)
      if (typeof entry.helper === 'string') turn.helper = entry.helper
      const text = String(entry.text ?? '')
      const start = matchAny(turn.helper ? HELPER_START : TURN_START, text)
      const end = start ? null : matchAny(turn.helper ? HELPER_END : TURN_END, text)
      if (start) {
        turn.hasStart = true
        turn.startedAt = entry.time
        turn.model = start[2] ?? ''
        turn.trigger = (start[3] ?? '').trim()
        turn.seen = entry.detail
        // A helper: the detail is the task the talk line wrote, in full
        if (turn.helper) turn.task = entry.detail
        stamp(turn, partOf(turn, entry, true), entry)
      } else {
        turn.open = false
        turn.endedAt = entry.time
        if (end) {
          if (end[2] !== undefined) turn.calls = Number(end[2])
          if (!turn.helper && !turn.model && end[3]) turn.model = end[3]
          // How a helper ended: the words after the colon of "ended (…): finished thinking"; "did not finish" means the
          // brain is stopping
          if (turn.helper) turn.ending = matchAny(HELPER_ENDING, text)?.[1] ?? _('Did not finish: the brain is stopping')
          // A turn of the two lines: one that ended as usual says nothing; one at the step limit says
          // "Reached the 20-step limit per turn; step 21 was the closing step"
          else if (end[4]) turn.ending = end[4]
        }
        const part = turn.parts[turn.parts.length - 1] ?? partOf(turn, entry, true)
        stamp(turn, part, entry)
      }
      lastWork = turn
      continue
    }

    if (kind === 'model_call') {
      const call = entry.call ?? {}
      if (!hasTurn || call.purpose === 'compact') {
        push<NoteItem>({
          type: 'note',
          level: LEVEL.work,
          lane: laneOfAgent(entry.agent),
          key: `n${entry.id}`,
          id: entry.id,
          time: entry.time,
          agent: entry.agent,
          tone: entry.isError ? 'error' : 'info',
          label: _('Model'),
          text: entry.text,
          detail: entry.detail,
          call,
          rev: String(seqOf(entry)),
        })
        continue
      }
      const turn = turnOf(turnKeyOf(entry), entry)
      const { part, step } = stepByNumber(turn, entry, entry.step ?? call.step)
      step.call = { ...call, id: entry.id, text: entry.text, isError: entry.isError === true }
      stamp(turn, part, entry)
      lastWork = turn
      continue
    }

    if (kind === 'model_text' && hasTurn) {
      const turn = turnOf(turnKeyOf(entry), entry)
      const { part, step } = stepOf(turn, entry)
      step.texts.push({ id: entry.id, time: entry.time, text: entry.text })
      stamp(turn, part, entry)
      continue
    }

    if (kind === 'tool_call' || kind === 'tool_result') {
      const { source, runId, text } = sourceOf(entry)

      if (source === 'model' && hasTurn) {
        const turn = turnOf(turnKeyOf(entry), entry)
        if (kind === 'tool_call') {
          const { part, step } = stepOf(turn, entry)
          step.tools.push(newTool(entry, text))
          turn.tools++
          stamp(turn, part, entry)
        } else {
          const found = pendingTool(turn, entry.who ?? '?')
          if (found) {
            finishTool(found.tool, entry, text)
            if (found.tool.isError) turn.errors++
            stamp(turn, found.part, entry)
          } else {
            // Its call is not among these entries (halfway through paging back): the result stands on its own
            const { part, step } = stepOf(turn, entry)
            const tool = newTool(entry, undefined)
            finishTool(tool, entry, text)
            tool.ms = undefined
            step.tools.push(tool)
            turn.tools++
            if (tool.isError) turn.errors++
            stamp(turn, part, entry)
          }
        }
        lastWork = turn
        continue
      }

      if (source === 'routine' && runId !== undefined && entry.source === undefined) {
        // Old logs: every step of the routine is in the log, so it is counted here
        const item = legacyRun(runId, entry, '')
        if (kind === 'tool_call') {
          item.calls.push(newTool(entry, text))
          item.run.calls++
          item.run.waiting = `${entry.who ?? '?'} ${text}`
        } else {
          const tool = item.calls.findLast((c) => c.pending && c.name === (entry.who ?? '?'))
          if (tool) {
            finishTool(tool, entry, text)
            if (/\[(done|failed|canceled)\]/.test(text) || /^Task \S+ \(/.test(text)) item.run.tasks++
            if (tool.isError) {
              item.run.errors++
              item.failed.push(tool)
            }
          }
          item.run.waiting = undefined
        }
        item.lastTime = entry.time
        bump(item, entry)
        continue
      }

      if (entry.source !== undefined && runId !== undefined) {
        // New logs: a failed step of a run
        const item = runByEntry(entry)
        if (item) {
          if (kind === 'tool_result') {
            const tool = newTool(entry, undefined)
            finishTool(tool, entry, text)
            tool.ms = undefined
            item.failed.push(tool)
          }
          bump(item, entry)
          continue
        }
      }

      // Old logs: the tools a run_program's program called hang under the run_program waiting for it
      const host = lastWork ? pendingTool(lastWork, 'run_program') : undefined
      if (host) {
        let item = host.tool.run
        if (!item) {
          item = newRun(`p@${entry.id}`, { id: 'p', kind: 'program', name: '', time: entry.time, firstId: entry.id, agent: entry.agent, legacy: true })
          item.host = host.part
          host.tool.run = item
        }
        if (kind === 'tool_call') {
          item.calls.push(newTool(entry, text))
          item.run.calls++
        } else {
          const tool = item.calls.findLast((c) => c.pending && c.name === (entry.who ?? '?'))
          if (tool) {
            finishTool(tool, entry, text)
            if (tool.isError) {
              item.run.errors++
              item.failed.push(tool)
            }
          }
        }
        item.lastTime = entry.time
        item.run.status = 'done'
        item.run.endedAt = entry.time
        bump(item, entry)
        continue
      }

      // A tool call that fits nowhere: a note
      push<NoteItem>({
        type: 'note',
        level: LEVEL.all,
        lane: laneOfAgent(entry.agent),
        key: `n${entry.id}`,
        id: entry.id,
        time: entry.time,
        agent: entry.agent,
        tone: entry.isError ? 'error' : 'info',
        label: kind === 'tool_call' ? _('Tool call') : _('Result'),
        text: `${entry.who ?? ''} ${text}`.trim(),
        detail: entry.detail,
        rev: String(seqOf(entry)),
      })
      continue
    }

    if (kind === 'run') {
      const item = runByEntry(entry)
      if (item) {
        applyRunSnapshot(item, entry.run)
        item.text = entry.text
        bump(item, entry)
      }
      continue
    }

    if (kind === 'info' || kind === 'error') {
      const text = String(entry.text ?? '')
      // A routine's start and end: folded into its run
      if (entry.runId !== undefined || entry.run !== undefined) {
        const item = runByEntry(entry)
        if (item) {
          applyRunSnapshot(item, entry.run)
          const ended = entry.run?.status !== undefined && entry.run.status !== 'running'
          if (ended) {
            item.summary = entry.detail
            item.ending = entry.text
          } else {
            item.code = entry.detail
          }
          bump(item, entry)
          continue
        }
      }
      const started = ROUTINE_START.exec(text)
      if (started) {
        const [, id = '', name = ''] = started
        // The same number started again: another run
        legacyRunByName.delete(id)
        const item = legacyRun(id, entry, name)
        item.run.name = name
        item.code = entry.detail
        bump(item, entry)
        continue
      }
      const ended = ROUTINE_END.exec(text)
      if (ended) {
        const [, id = '', name = '', how, ending] = ended
        const item = legacyRun(id, entry, name)
        if (!item.run.name) item.run.name = name
        item.run.status = how === '跑完了' ? 'done' : 'stopped'
        item.run.endedAt = entry.time
        item.run.waiting = undefined
        item.summary = entry.detail
        item.ending = ending
        bump(item, entry)
        continue
      }
      if (hasTurn) {
        const turn = turnOf(turnKeyOf(entry), entry)
        const part = partOf(turn, entry, false)
        const step = part.steps[part.steps.length - 1]
        const note: StepNote = { id: entry.id, time: entry.time, tone: kind, text: entry.text, detail: entry.detail }
        if (step) step.notes.push(note)
        else part.notes.push(note)
        if (kind === 'error') turn.errors++
        stamp(turn, part, entry)
        continue
      }
      push<NoteItem>({
        type: 'note',
        level: kind === 'error' ? LEVEL.work : LEVEL.all,
        lane: laneOfAgent(entry.agent),
        key: `n${entry.id}`,
        id: entry.id,
        time: entry.time,
        agent: entry.agent,
        tone: kind,
        label: kind === 'error' ? _('Error') : _('Note'),
        text: entry.text,
        detail: entry.detail,
        rev: String(seqOf(entry)),
      })
      continue
    }

    // Game events, and kinds this panel does not know: those in a row form one group
    const last = items[items.length - 1]
    const text = String(entry.text ?? '')
    const system = SYSTEM_MESSAGE.test(text)
    const line: EventLine = { id: entry.id, time: entry.time, text: system ? text.replace(SYSTEM_MESSAGE, '') : text, detail: entry.detail, system, kind }
    // Who joined or left the server is in the talk lane (it shows in chat too); other events are in the work lane
    const lane: Lane = entry.agent !== undefined ? laneOfAgent(entry.agent) : COMINGS.test(text) ? 'talk' : 'work'
    if (last?.type === 'events' && last.lane === lane) {
      last.lines.push(line)
      touch(last, entry)
    } else {
      const group = push<EventsItem>({
        type: 'events',
        level: LEVEL.all,
        lane,
        key: `e${entry.id}`,
        time: entry.time,
        agent: entry.agent,
        lines: [line],
        count: 0,
        rev: '',
      })
      touch(group, entry)
    }
  }

  // Each turn's accounts: count the steps, add up the tokens
  for (const turn of turns.values()) {
    let calls = 0
    for (const part of turn.parts) {
      for (const step of part.steps) {
        const call = step.call
        if (!call) continue
        calls++
        if (typeof call.inputTokens === 'number') {
          turn.hasTokens = true
          turn.inputTokens += call.inputTokens
          turn.outputTokens += call.outputTokens ?? 0
          turn.cacheReadTokens += call.cacheReadTokens ?? 0
        }
        if (typeof call.ms === 'number') turn.modelMs += call.ms
        // Not counted as an error: a step that was halted (old logs: failed + aborted), or a call cut off because the
        // brain process was stopping (failed + aborted)
        if (call.state === 'failed' && call.errorKind !== 'aborted') turn.errors++
      }
    }
    if (calls > 0) turn.calls = Math.max(turn.calls ?? 0, calls)
    turn.legacy = calls === 0
  }
  for (const item of items) {
    if (item.type === 'work') item.rev = `${item.count}:${newest.get(item) ?? 0}:${item.turn.rev}:${item.turn.open ? 1 : 0}`
    else if (item.type === 'events') item.rev = `${item.count}:${newest.get(item) ?? 0}`
  }
  for (const run of allRuns) {
    run.rev = `${run.count}:${newest.get(run) ?? 0}`
    if (run.legacy && run.run.status === 'running' && run.lastTime !== undefined) run.run.lastActivity = run.lastTime
  }
  return { items, turns }
}

/** Things on the two sides this close together count as "at the same time" and share a row. */
const SIDE_BY_SIDE_MS = 120_000

/** One row of the Chat page: the talk lane's things on the left, the work lane's that follow them on the right. */
export interface Row {
  key: string
  left: SideItem[]
  right: SideItem[]
  /** An exchange between the two lines: it spans both sides, alone in its row. */
  both?: RelayItem
}

/**
 * The timeline → rows. Each row: `left`, the talk lane's things in a row, and `right`, the work lane's things right
 * after them. The two sides are aligned at the top (the first thing on the right is drawn beside the first on the
 * left), so top to bottom is the order:
 *   - something on the talk lane after something on the work lane starts a new row;
 *   - a thing on the right joins the row only when the left has exactly one thing and it is about the same time
 *     (within two minutes). With several on the left already (the owner said a few things in a row, the talk line's
 *     own steps), it is later than all but the first and would be drawn above them: a helper sent off would look
 *     earlier than what sent it. Beside something from a while ago is wrong too. Both start a new row below.
 * Things above maxLevel are left out (1 talk only, 2 plus the model's decisions, 3 everything) and do not count.
 */
export function layoutRows(items: readonly TimelineItem[], maxLevel: number = LEVEL.all): Row[] {
  const rows: Row[] = []
  let row: Row | undefined
  for (const item of items) {
    if (item.level > maxLevel) continue
    // An exchange between the lines spans both sides, in a row of its own
    if (item.lane === 'both') {
      rows.push({ key: item.key, left: [], right: [], both: item })
      row = undefined
      continue
    }
    const left = item.lane === 'talk'
    // Something on the right sits beside the first thing on the left only when that is the one thing there and about
    // the same time; otherwise it starts a row below
    const first = row?.left[0]
    const below =
      !left && row !== undefined && row.right.length === 0 && first !== undefined && (row.left.length > 1 || item.time - first.time > SIDE_BY_SIDE_MS)
    if (!row || (left && row.right.length > 0) || below) {
      row = { key: item.key, left: [], right: [] }
      rows.push(row)
    }
    const cell = left ? row.left : row.right
    // The same note or error several times in a row at this level ("Lost the connection to the game server,
    // reconnecting"): one, saying how many times and when the last came
    const before = cell[cell.length - 1]
    if (item.type === 'note' && before?.type === 'note' && before.tone === item.tone && before.text === item.text && before.detail === item.detail) {
      const times = (before.times ?? 1) + 1
      cell[cell.length - 1] = { ...before, times, lastTime: item.time, rev: `${item.rev}×${times}` }
      continue
    }
    cell.push(item)
  }
  return rows
}

/** Old logs: which tools a run called, and how many times each (most first). */
export function toolHistogram(calls: readonly { name: string }[]): { name: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const call of calls) counts.set(call.name, (counts.get(call.name) ?? 0) + 1)
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }))
}

/**
 * Where something was said: { channel, to?, text }.
 *   say      it said it in the game: channel public (public chat) or whisper (to: whom). Old logs have no channel:
 *            text starting "（私聊 someone）" was a whisper (that part is taken off), the rest public chat.
 *   reply    what the talk line wrote to the owner: only on the panel, nobody in the game sees it (panel).
 *   chat     a player in public chat (public); whisper: a player whispered to it; command: the owner on the panel (panel).
 */
export function whereSaid(entry: Pick<LogEntry, 'kind' | 'text' | 'channel' | 'to'>): { channel: Channel; to?: string | undefined; text: string } {
  const text = String(entry.text ?? '')
  switch (entry.kind) {
    case 'say': {
      if (entry.channel === 'whisper') return { channel: 'whisper', to: typeof entry.to === 'string' ? entry.to : undefined, text }
      if (entry.channel === 'public') return { channel: 'public', text }
      const old = /^（私聊 ([^）]*)）/.exec(text)
      if (old) return { channel: 'whisper', to: old[1] || undefined, text: text.slice(old[0].length) }
      return { channel: 'public', text }
    }
    case 'reply':
    case 'command':
      return { channel: 'panel', text }
    case 'whisper':
      return { channel: 'whisper', text }
    default:
      return { channel: 'public', text }
  }
}

/** The small label on something said, in the Now page's recent steps: who, and where (translated). */
export function msgLabel(item: { role: string; channel: string; to?: string | undefined; who?: string | undefined }): string {
  if (item.role === 'owner') return _('You (panel)')
  if (item.role === 'bot') {
    if (item.channel === 'panel') return _('It · panel only')
    if (item.channel === 'whisper') return item.to ? _('It · whisper to {{to}}', { to: item.to }) : _('It · whisper')
    return _('It · public chat')
  }
  return item.channel === 'whisper' ? _('{{who}} · whispered to it', { who: item.who }) : _('{{who}} · public chat', { who: item.who })
}

/** What each kind of exchange between the two lines is called. Keys: show them with t(), or use relayLabel(). */
export const RELAY_LABELS = {
  tell: N_('Handed to the work line'),
  report: N_('Work line report'),
  question: N_('Work line question'),
  result: N_('Work line finished'),
  progress: N_('Work line note'),
  trouble: N_('Work line ran into trouble'),
  stop: N_('Halt'),
  helper: N_('Helper handed back'),
} as const

/** What a kind of exchange between the lines is called, translated; a kind this panel does not know, as it is. */
export function relayLabel(kind: string): string {
  const key = own(RELAY_LABELS, kind)
  return key ? t(key) : kind
}

/** One run of a program, in the recent steps: its name and how many calls. */
function runLine(r: RunState): string {
  const name = r.name || _('(no name)')
  return r.calls === 1 ? _('{{name}}: 1 call', { name }) : _('{{name}}: {{n}} calls', { name, n: r.calls })
}

/** What a row of the Now page's recent steps is. */
export type ActivityKind = 'say' | 'heard' | 'step' | 'tool' | 'run' | 'relay' | 'error'

/** One row of the Now page's recent steps. label and text are ready to show. */
export interface ActivityRow {
  key: string
  time: number
  kind: ActivityKind
  /** A tool's name; who said it and where; the kind of exchange; Program or Routine r3; Error; Model text; Step N. */
  label: string
  /** What was said; a tool's result (its one-line arguments while pending); the run's name and calls… */
  text: string
  /** say, heard: where it was said, and whether a program said it for it. */
  channel?: Channel
  program?: boolean
  isError?: boolean
  pending?: boolean
  run?: RunState
  /** tool: its arguments in one line, and in full (describeArgs() reads either). */
  args?: string | undefined
  argsFull?: string | undefined
  /** tool, step: which turn (TimelineTurn.id) and which step. */
  turn?: number | string
  step?: number | undefined
  /** error: how many times in a row, and its text before the count was added. */
  times?: number
  same?: string
}

/**
 * The Now page's recent steps: the last few things on the timeline, flattened to one row per thing (newest last).
 * liveTurns: the ids of the turns really running now; when given, "Thinking…" is only shown for those.
 */
export function recentActivity(items: readonly TimelineItem[], limit = 12, liveTurns?: ReadonlySet<number | string>): ActivityRow[] {
  const rows: ActivityRow[] = []
  for (let i = items.length - 1; i >= 0 && rows.length < limit * 3; i--) {
    const item = items[i]!
    if (item.type === 'msg') {
      rows.push({
        key: item.key,
        time: item.time,
        kind: item.role === 'bot' ? 'say' : 'heard',
        channel: item.channel,
        label: msgLabel(item),
        text: item.text,
        program: item.program,
      })
    } else if (item.type === 'relay') {
      rows.push({
        key: item.key,
        time: item.time,
        kind: 'relay',
        label: relayLabel(item.kind),
        text: item.text,
        isError: item.isError,
        pending: item.kind === 'question',
      })
    } else if (item.type === 'run') {
      const r = item.run
      rows.push({
        key: item.key,
        time: r.endedAt ?? item.lastTime ?? item.time,
        kind: 'run',
        label: r.kind === 'program' ? _('Program') : _('Routine {{id}}', { id: r.id }),
        text: runLine(r),
        pending: r.status === 'running',
        isError: r.status === 'failed' || r.errors > 0,
        run: r,
      })
    } else if (item.type === 'note' && item.tone === 'error') {
      const times = item.times ?? 1
      rows.push({
        key: item.key,
        time: item.lastTime ?? item.time,
        kind: 'error',
        label: _('Error'),
        text: times > 1 ? _('{{text}} ({{n}} times in a row)', { text: item.text, n: times }) : item.text,
        isError: true,
      })
    } else if (item.type === 'work') {
      for (let s = item.steps.length - 1; s >= 0; s--) {
        const step = item.steps[s]!
        for (let x = step.tools.length - 1; x >= 0; x--) {
          const tool = step.tools[x]!
          // What it said already has a row of its own
          if ((tool.name === 'say' || tool.name === 'whisper') && !tool.isError) continue
          rows.push({
            key: tool.key,
            time: tool.time,
            kind: 'tool',
            label: tool.name,
            text: tool.pending ? (tool.args ?? '') : (tool.result ?? ''),
            args: tool.args,
            argsFull: tool.argsDetail,
            isError: tool.isError,
            pending: tool.pending,
            turn: item.turn.id,
            step: step.n,
          })
        }
        for (let x = step.texts.length - 1; x >= 0; x--) {
          const wrote = step.texts[x]!
          rows.push({ key: `x${wrote.id}`, time: wrote.time, kind: 'step', label: _('Model text'), text: wrote.text, turn: item.turn.id, step: step.n })
        }
        // "Thinking" only for a turn really running (per liveTurns when given; an old record cut off halfway is not)
        if (step.call?.state === 'thinking' && (liveTurns === undefined || liveTurns.has(item.turn.id))) {
          rows.push({
            key: `k${step.call.id}`,
            time: step.time,
            kind: 'step',
            label: step.call.final ? _('Step {{n}} (closing)', { n: step.n ?? '?' }) : _('Step {{n}}', { n: step.n ?? '?' }),
            text: _('Thinking…'),
            pending: true,
            turn: item.turn.id,
            step: step.n,
          })
        }
      }
    }
  }
  rows.sort((a, b) => a.time - b.time)
  // The same error several rows in a row (reconnecting a few times): only the last, saying how many times
  const merged: ActivityRow[] = []
  for (const row of rows) {
    const last = merged[merged.length - 1]
    if (last && row.kind === 'error' && last.kind === 'error' && (last.same ?? last.text) === row.text) {
      const times = (last.times ?? 1) + 1
      merged[merged.length - 1] = { ...row, same: row.text, times, text: _('{{text}} ({{n}} times in a row)', { text: row.text, n: times }) }
    } else {
      merged.push(row)
    }
  }
  return merged.slice(Math.max(0, merged.length - limit))
}

// ── Tool arguments: a sentence to read while folded, not half a JSON ──

/** Looks an item's name up: id and meta → its name, or undefined when not known (yet). names.ts's itemName is one. */
export type ItemNameLookup = (id: string, meta: number) => string | undefined

const QUOTED_KEYS = new Set(['message', 'text', 'note', 'question', 'reason', 'problem', 'goal', 'wish'])
const BARE_KEYS = new Set(['name', 'query', 'player', 'title', 'key', 'home', 'command', 'tool', 'machine', 'kind', 'category'])
/** The word put before a place under this key (keys; an empty one puts none). */
const PLACE_WORDS: Readonly<Record<string, string>> = {
  from: N_('from'),
  to: N_('to'),
  on: N_('on'),
  near: N_('near'),
  container: '',
  at: '',
  pos: '',
  block: '',
  target: '',
}

/** The word before a place under this key, translated; `fallback` for a key the table does not have. */
function placeWord(key: string, fallback: string): string {
  const word = own(PLACE_WORDS, key)
  if (word === undefined) return fallback
  return word ? t(word) : ''
}

interface Pos {
  x: number
  y: number
  z: number
  slot?: unknown
}
interface ItemRef {
  id: string
  meta?: unknown
  count?: unknown
}
type Obj = Record<string, unknown>

const isObject = (v: unknown): v is Obj => v !== null && typeof v === 'object'
const isPos = (v: unknown): v is Pos => isObject(v) && typeof v.x === 'number' && typeof v.y === 'number' && typeof v.z === 'number'
const isItem = (v: unknown): v is ItemRef => isObject(v) && typeof v.id === 'string' && v.id.includes(':')
const clipText = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text)

function itemText(item: ItemRef, itemName: ItemNameLookup): string {
  const name = itemName(item.id, typeof item.meta === 'number' ? item.meta : 0) ?? item.id
  return `${name}${typeof item.count === 'number' ? ` ×${item.count}` : ''}`
}

function placeText(key: string, v: Pos): string {
  const word = placeWord(key, key)
  const slot = typeof v.slot === 'number' ? ` ${_('slot {{slot}}', { slot: v.slot })}` : ''
  return `${word}${word ? ' ' : ''}(${v.x},${v.y},${v.z})${slot}`
}

function valueText(key: string, v: unknown, itemName: ItemNameLookup): string | undefined {
  if (v === null || v === undefined) return undefined
  if (typeof v === 'string') {
    if (key === 'code') {
      const lines = v.split('\n').length
      return lines === 1 ? _('Program (1 line)') : _('Program ({{n}} lines)', { n: lines })
    }
    if (QUOTED_KEYS.has(key)) return `“${clipText(v, 80)}”`
    if (BARE_KEYS.has(key)) return clipText(v, 60)
    // An item's id given on its own ({"id":"mod:name","meta":3}) is handled with its object; other strings are key=value
    return `${key}=${clipText(v, 40)}`
  }
  if (typeof v === 'boolean') return v ? key : _('{{key}}=no', { key })
  if (typeof v === 'number') return `${key}=${v}`
  if (Array.isArray(v)) {
    if (v.length === 0) return undefined
    if (v.every(isItem)) {
      const items = v
        .slice(0, 3)
        .map((i) => itemText(i, itemName))
        .join(_(', '))
      return v.length > 3 ? _('{{items}}, etc. ({{n}} in all)', { items, n: v.length }) : items
    }
    if (v.every(isPos)) return v.length === 1 ? _('1 position') : _('{{n}} positions', { n: v.length })
    if (v.every((x) => typeof x === 'string' || typeof x === 'number')) {
      return `${BARE_KEYS.has(key) || key === 'ids' || key === 'blocks' ? '' : `${key}=`}${clipText(v.join(_(', ')), 60)}`
    }
    return v.length === 1 ? _('{{key}}: 1 item', { key }) : _('{{key}}: {{n}} items', { key, n: v.length })
  }
  if (isPos(v)) return placeText(key, v)
  if (isItem(v)) return itemText(v, itemName)
  if (!isObject(v)) return undefined
  // Nested one level: {"item":{"id":…}} (its own bag as the container), {"container":{"item":{…}}}
  const inner = describeObject(v, itemName)
  const word = placeWord(key, '')
  return inner ? `${word}${word ? ' ' : ''}${inner}` : undefined
}

function describeObject(obj: Obj, itemName: ItemNameLookup): string {
  const parts: string[] = []
  const rest: Obj = { ...obj }
  // An item spread out at the top: {"id":"mod:name","meta":0,"count":3}
  if (isItem(obj)) {
    parts.push(itemText(obj, itemName))
    delete rest.id
    delete rest.meta
    delete rest.count
  }
  // An area or a position spread out at the top
  const { x, y, z, x1, y1, z1, x2, y2, z2 } = rest
  if (typeof x1 === 'number' && typeof z1 === 'number' && typeof x2 === 'number' && typeof z2 === 'number') {
    parts.push(typeof y1 === 'number' && typeof y2 === 'number' ? `(${x1},${y1},${z1})–(${x2},${y2},${z2})` : `(${x1},${z1})–(${x2},${z2})`)
    for (const k of ['x1', 'y1', 'z1', 'x2', 'y2', 'z2']) delete rest[k]
  } else if (typeof x === 'number' && typeof y === 'number' && typeof z === 'number') {
    parts.push(`(${x},${y},${z})`)
    for (const k of ['x', 'y', 'z']) delete rest[k]
  } else if (typeof x === 'number' && typeof z === 'number') {
    parts.push(`(${x},${z})`)
    delete rest.x
    delete rest.z
  }
  for (const [key, value] of Object.entries(rest)) {
    const text = valueText(key, value, itemName)
    if (text) parts.push(text)
  }
  return parts.join(' · ')
}

/**
 * A tool call's arguments → one sentence to read: items by name (itemName(id, meta): the local name when known) and
 * count, positions as (x,y,z), what is said in quotes, a program as its number of lines. It knows no tools, only what
 * arguments look like. raw is the arguments' JSON (the one-line text may be cut short and not parse): undefined when it
 * does not parse, and the caller shows it as it is. No arguments ({}) is the empty string.
 */
export function describeArgs(raw: unknown, itemName: ItemNameLookup = () => undefined): string | undefined {
  if (typeof raw !== 'string') return undefined
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    return undefined
  }
  if (!isObject(value) || Array.isArray(value)) return undefined
  return describeObject(value, itemName)
}
