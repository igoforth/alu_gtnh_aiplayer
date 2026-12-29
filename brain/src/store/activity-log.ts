// Activity log: chat, model text, tool calls and results, errors.
// The most recent stretch stays in memory for the panel to watch live (SSE), and everything is also appended by day
// to logs/activity-YYYY-MM-DD.jsonl.
// i18n-domain: agent

import fs from 'node:fs'
import path from 'node:path'
import { appendLine, ensureDir } from './files.ts'
import { defined, isRecord, keepLast, localDateKey, parseJsonLines } from '../util.ts'
import { LANGUAGES, N_, translator } from '../i18n/index.ts'
import { t } from '../i18n/agent.ts'

export type ActivityKind =
  | 'chat' // what others say in the game
  | 'whisper' // someone whispered to the bot
  | 'say' // what the bot says in the game (public chat or a whisper)
  | 'reply' // text the talk line writes: not in the game, only for the owner on the panel (when the owner speaks from the panel, this is the reply)
  | 'command' // a command sent from the panel
  | 'event' // other game events (a task ended, being hurt, joins and leaves, …)
  | 'turn' // a turn starts/ends
  | 'model_text' // text the work line writes (not in the chat, nor shown to the talk line; what it leaves at the end of a turn is also sent to the talk line)
  | 'tool_call'
  | 'tool_result'
  | 'error'
  | 'info'
  | 'run' // one run of a program it wrote (routine, run_program): a summary that keeps updating, with the details in logs/runs/
  | 'model_call' // a model call: which step, duration, tokens, how it ended. Appears when thinking starts and is updated in place at the end
  | 'relay' // an exchange between the two lines: the talk line handing over a job or message, the work line reporting, asking or leaving words when done, a halt. Logged once, when it is sent

/** An exchange between the two lines (docs/TALK_WORK.md). */
export interface ActivityRelay {
  /**
   * tell: the talk line hands over a job or passes on a message; report: a progress report from the work line;
   * question: the work line asks and waits for an answer;
   * result: the work line has stopped, and this is the text it left (wakes the talk line); progress: the work line
   * left text at the end of a turn while a task or routine it started is still running and its business isn't
   * finished (background only, doesn't wake the talk line); trouble: the work line is in trouble (a model API
   * failure, hitting the step limit, …, reported by the program on its behalf); stop: a halt.
   * helper: a helper the talk line sent off has ended (finished, hit its limit, was stopped, failed), and the last
   * thing it wrote goes back to the talk line (waking it); the entry has the helper field.
   */
  type: 'tell' | 'report' | 'question' | 'result' | 'progress' | 'trouble' | 'stop' | 'helper'
  from: 'talk' | 'work' | 'panel' | 'helper' | 'routine'
  to: 'talk' | 'work'
  /** tell, stop: how many pieces of original wording the program attached verbatim. */
  quotes?: number
  /**
   * progress: what the work line is still waiting for (which task or routine it started; it is woken by itself to
   * carry on when that ends).
   */
  waiting?: string
}

/**
 * The outcome of sending, as answered by the body when the talk line says something (recorded only when something is
 * unusual).
 */
export interface ActivitySent {
  lines?: number
  cutChars?: number
  droppedLines?: number
}

/** What one program run looks like right now (a background routine, or a program run on the spot with run_program). */
export interface ActivityRun {
  /** r3 (a routine), p12 (a run_program program). */
  id: string
  kind: 'routine' | 'program'
  name: string
  status: 'running' | 'done' | 'failed' | 'stopped' | 'limit'
  startedAt: number
  endedAt?: number
  calls: number
  tasks: number
  errors: number
  /** The step it is waiting on (tool name and arguments, shortened; "wait 5 s" while the routine itself is waiting). */
  waiting?: string
  /**
   * How many times the routine waited by itself (wait, setTimeout) and for how long in total (ms); both are absent
   * when it never waited.
   */
  waits?: number
  waitedMs?: number
  /** Which file under logs/runs/ has the full record; absent when nothing is written to disk. */
  file?: string
}

/** The account of one model call: which step, how long, how many tokens, how it ended. */
export interface ActivityModelCall {
  /**
   * thinking: still thinking (only step, startedAt, purpose); done: it returned; failed: it failed; halted: halted in
   * the middle of thinking (interrupted by a full stop, not an error).
   */
  state: 'thinking' | 'done' | 'failed' | 'halted'
  /**
   * turn: a step of a turn; compact: the call that compacts the history (without step); helper: a step of a helper
   * (the entry has helper and no turn).
   */
  purpose: 'turn' | 'compact' | 'helper'
  /** Which model call of the turn (counted from 1). */
  step?: number
  /**
   * The extra step after the step limit (wrap-up): in it only say and whisper run for the talk line, and the work
   * line and helpers can't call tools; the turn (or the helper) ends after this step.
   */
  final?: true
  startedAt: number
  ms?: number
  /** The model name returned by the API. */
  model?: string
  /** Total input tokens, including cache reads and writes. */
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  /**
   * How it ended: wants to call tools / finished speaking / cut off by the output limit / something else / failed /
   * halted.
   */
  stop?: 'tool_calls' | 'end' | 'truncated' | 'other' | 'error' | 'halted'
  /** How many tools the model wants to call in this step. */
  toolCalls?: number
  errorKind?: string
  error?: string
}

export interface ActivityEntry {
  id: number
  time: number
  kind: ActivityKind
  /** The body text, readable in one line. */
  text: string
  /** The speaker, the tool name and so on. */
  who?: string
  /** Detailed content that can be collapsed (tool arguments, full tool results). */
  detail?: string
  isError?: boolean
  /** Which turn it belongs to. */
  turn?: number
  /** Images that came with this tool result (ids in store/pictures.ts). The panel shows them below the entry. */
  pictures?: string[]
  /** Which of pictures still have the box they were drawn from: the panel adds a "3D preview" to these. */
  scenes?: string[]
  /**
   * Which line: talk, work, or helper (one the talk line sent off; see helper for which one).
   * Without it, the entry is about the system (connecting, disconnecting, operations on the panel) or dates from
   * before the split into two lines.
   */
  agent?: string
  /**
   * The helper's number (h3): on every step of it (together with step this locates it; helpers take no turn number,
   * so there is no turn). Never repeats across restarts.
   */
  helper?: string
  /** When kind is relay: what the exchange was, from whom to whom. */
  relay?: ActivityRelay
  /**
   * When kind is say: where it was said; public is public chat (everyone sees it), whisper a whisper (only to sees
   * it).
   */
  channel?: 'public' | 'whisper'
  /** When kind is say and channel is whisper: whom the whisper went to (text holds only the words). */
  to?: string
  /**
   * When kind is say and channel is public: present only when the outcome answered by the body had something unusual
   * (split into several lines, characters cut, lines dropped).
   */
  sent?: ActivitySent
  /**
   * Which model call of the turn (counted from 1): on model_call, model_text and tools the model calls directly; the
   * panel hangs the tools under that step.
   */
  step?: number
  /** Who started a tool call and its result: the model itself, a run_program program, or a background routine. */
  source?: 'model' | 'program' | 'routine'
  /**
   * Which program run it belongs to (r3, p12). The numbers go on from the run records kept, so they carry on across
   * restarts of the brain; run.file is what is unique.
   */
  runId?: string
  /**
   * When kind is run: what the run looks like right now (this entry is updated in place). The entries for a routine's
   * start and end carry how it looked then.
   */
  run?: ActivityRun
  /** When kind is model_call: the account of the call (this entry is updated in place when the call ends). */
  call?: ActivityModelCall
  /** World save id this entry was recorded in, so searches do not mix turn numbers across worlds. */
  world?: string
}

export type ActivityInput = Omit<ActivityEntry, 'id' | 'time'> & { time?: number }

/** What to look for in the log (used by read_log). Conditions given together all have to hold. */
export interface LogQuery {
  /** A period (timestamps in ms), both ends inclusive. */
  since?: number
  until?: number
  /** From which turn to which turn, both ends inclusive. */
  turnFrom?: number
  turnTo?: number
  /** Only these kinds. */
  kinds?: readonly ActivityKind[]
  /**
   * Only this line's entries, plus those belonging to no line (system matters, chat, old entries from before the
   * split into two lines). Everything when absent.
   */
  agent?: string
  /** Only entries of this helper (h3). */
  helper?: string
  /** All these words have to appear (ignoring case): looked for in the text, the details and who. */
  words?: readonly string[]
  /** Only this entry. */
  id?: number
  /** Paging: only entries with a larger / smaller id than this. */
  afterId?: number
  beforeId?: number
  /** How many entries a page has at most. */
  limit: number
  /**
   * From which end this page is taken: earliest, the earliest ones (page forward with afterId); latest, the latest
   * ones (page back with beforeId).
   */
  from: 'earliest' | 'latest'
}

export interface LogPage {
  /** This page, in time order. */
  entries: ActivityEntry[]
  /** How many entries match in total (afterId / beforeId for paging don't count as conditions). */
  matched: number
  /** Among the matching ones, how many are earlier and how many later than this page. */
  earlier: number
  later: number
  /**
   * When the earliest entry still in the log is from (earlier ones have been deleted); absent when the log is empty.
   */
  oldestTime?: number
}

/**
 * At most this many characters of an entry's details are kept; the rest is cut, with the original length stated at
 * the end.
 */
export const DETAIL_MAX = 8000
/** A turn's start keeps more: its detail is the message the model was given, which the panel shows for checking. */
export const TURN_DETAIL_MAX = 60000
/** How many of the most recent daily files are kept (only days with entries have a file). */
export const LOG_KEEP_DAYS = 14

/**
 * The note add() leaves at the end of a cut detail. Entries are stored as text and the model reads them back
 * (read_log), so the note is written in the bot's language when the entry is added.
 */
const CUT_NOTE = N_('… (truncated; originally {{length}} characters)')

const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** The cut note in every language: an entry keeps the language it was written in. */
let cutNotes: RegExp[] | undefined

/** A detail without the note add() left at its end, and how long it was before it was cut. */
export function cutDetail(detail: string): { text: string; original?: number } {
  cutNotes ??= LANGUAGES.map((lang) => {
    const [before = '', after = ''] = translator('agent', lang)(CUT_NOTE, { length: '\u0000' }).split('\u0000')
    return new RegExp(`\\n${escapeRegExp(before)}(\\d+)${escapeRegExp(after)}$`)
  })
  for (const note of cutNotes) {
    const m = note.exec(detail)
    if (m) return { text: detail.slice(0, m.index), original: Number(m[1]) }
  }
  return { text: detail }
}

const dayFile = (time: number): string => `activity-${localDateKey(time)}.jsonl`

/** The entries in the lines of a daily file; when an id appears twice (changed in place), the later line counts, in the same position. */
function parseEntries(text: string): ActivityEntry[] {
  const byId = new Map<number, ActivityEntry>()
  for (const e of parseJsonLines(text)) {
    if (isRecord(e) && typeof e.id === 'number' && typeof e.kind === 'string' && typeof e.text === 'string') byId.set(e.id, e as unknown as ActivityEntry)
  }
  return [...byId.values()]
}

export class ActivityLog {
  private readonly dir: string | undefined
  private readonly memoryLimit: number
  private world: string | undefined
  private entries: ActivityEntry[] = []
  private nextId = 1
  private readonly listeners = new Set<(entry: ActivityEntry) => void>()

  /** Without dataDir everything stays in memory (for tests). */
  constructor(dataDir?: string, opts: { memoryLimit?: number } = {}) {
    this.memoryLimit = opts.memoryLimit ?? 500
    if (dataDir) {
      this.dir = path.join(dataDir, 'logs')
      ensureDir(this.dir)
      this.loadTail()
      this.prune()
    }
  }

  /** Associates new entries and searches with the active world save id. */
  setWorld(worldId?: string): void {
    this.world = worldId
  }

  /** Highest turn number seen in recent log entries, so turn numbers stay unique across world folders. */
  lastTurn(): number {
    let max = 0
    for (const e of this.entries) if (typeof e.turn === 'number' && e.turn > max) max = e.turn
    return max
  }

  add(input: ActivityInput, opts: { persist?: boolean } = {}): ActivityEntry {
    const entry: ActivityEntry = {
      ...(this.world !== undefined && input.world === undefined ? { world: this.world } : {}),
      ...input,
      id: this.nextId++,
      time: input.time ?? Date.now(),
    }
    const max = entry.kind === 'turn' ? TURN_DETAIL_MAX : DETAIL_MAX
    if (entry.detail !== undefined && entry.detail.length > max) {
      entry.detail = `${entry.detail.slice(0, max)}\n${t(CUT_NOTE, { length: entry.detail.length })}`
    }
    keepLast(this.entries, this.memoryLimit, entry)
    this.publish(entry, opts.persist !== false)
    return entry
  }

  /** Drops an in-memory entry (used to discard an unpersisted transient thinking placeholder). */
  remove(id: number): boolean {
    const at = this.entries.findIndex((e) => e.id === id)
    if (at < 0) return false
    this.entries.splice(at, 1)
    return true
  }

  /** Appends an entry to its day's file when it is to be kept, and hands it to the subscribers. */
  private publish(entry: ActivityEntry, persist: boolean): void {
    if (persist && this.dir) {
      try {
        appendLine(path.join(this.dir, dayFile(entry.time)), JSON.stringify(entry))
      } catch (e) {
        console.error('[log] could not write the activity log:', e instanceof Error ? e.message : e)
      }
    }
    for (const fn of this.listeners) {
      try {
        fn(entry)
      } catch {
        /* One broken subscriber doesn't affect the others */
      }
    }
  }

  /**
   * Changes an entry in place (the summary of a program run keeps updating while it runs). Subscribers (the panel's
   * live log) receive the new version under the same id.
   * persist: also append the new version to the day's file (when reading back, the last line counts for a given id).
   * Nothing is written while running, only once at the end.
   * Returns undefined when the entry has already scrolled out of memory.
   */
  update(id: number, patch: Partial<Omit<ActivityEntry, 'id'>>, opts: { persist?: boolean } = {}): ActivityEntry | undefined {
    const at = this.entries.findIndex((e) => e.id === id)
    if (at < 0) return undefined
    const entry: ActivityEntry = { ...this.entries[at]!, ...patch }
    this.entries[at] = entry
    this.publish(entry, opts.persist === true)
    return entry
  }

  /** The most recent entries with an id greater than afterId, in time order. */
  recent(afterId = 0, limit = 200): ActivityEntry[] {
    const list = this.entries.filter((e) => e.id > afterId)
    return list.slice(Math.max(0, list.length - limit))
  }

  /**
   * How many entries with an id greater than afterId are still in memory (when recent gives only the newest, this
   * tells whether any in between are missing).
   */
  countAfter(afterId: number): number {
    return this.entries.reduce((n, e) => n + (e.id > afterId ? 1 : 0), 0)
  }

  /**
   * Paging back: the limit entries right before beforeId, in time order. When memory doesn't reach, the daily files
   * are read (newest day first, going back day by day).
   * more: whether there are earlier ones. ids increase monotonically across restarts, so one can keep going back with
   * the id of this page's first entry.
   */
  before(beforeId: number, limit = 200): { entries: ActivityEntry[]; more: boolean } {
    const want = Math.max(1, limit)
    const inMemory = this.entries.filter((e) => e.id < beforeId)
    const oldest = this.entries[0]?.id
    // Memory is enough, and its oldest entry is older than the page asked for: give it directly
    if (inMemory.length > want) return { entries: inMemory.slice(inMemory.length - want), more: true }
    if (!this.dir) return { entries: inMemory, more: false }
    // Fill in from the files: only entries with an id smaller than the oldest in memory (for those in memory, memory
    // counts, since they may have been changed in place)
    const ceiling = Math.min(beforeId, oldest ?? Infinity)
    const older: ActivityEntry[] = []
    let more = false
    for (const file of this.files().reverse()) {
      if (older.length + inMemory.length > want) {
        more = true
        break
      }
      const day = this.readFile(file).filter((e) => e.id < ceiling)
      older.unshift(...day)
    }
    const all = [...older, ...inMemory]
    if (all.length > want) return { entries: all.slice(all.length - want), more: true }
    return { entries: all, more }
  }

  /**
   * Searches the whole log (what is in memory and the daily files). When a period is given, only the files of those
   * days are read.
   * For entries in memory, memory counts (they may have been changed in place and not saved yet).
   */
  search(query: LogQuery): LogPage {
    const byId = new Map<number, ActivityEntry>()
    const files = this.files()
    for (const file of files) {
      if (query.since !== undefined && file < dayFile(query.since)) continue
      if (query.until !== undefined && file > dayFile(query.until)) continue
      for (const e of this.readFile(file)) byId.set(e.id, e)
    }
    for (const e of this.entries) byId.set(e.id, e)
    const all = [...byId.values()].sort((a, b) => a.id - b.id)
    // The earliest entry: the first one read when files weren't filtered by time; when they were, look at the oldest
    // file
    let oldestTime = all[0]?.time
    if (query.since !== undefined && files.length > 0 && files[0]! < dayFile(query.since)) oldestTime = this.readFile(files[0]!)[0]?.time ?? oldestTime
    const words = (query.words ?? []).map((w) => w.toLowerCase()).filter((w) => w.length > 0)
    const kinds = query.kinds && query.kinds.length > 0 ? new Set<string>(query.kinds) : undefined
    const { since = -Infinity, until = Infinity, turnFrom = -Infinity, turnTo = Infinity, afterId = -Infinity, beforeId = Infinity } = query
    const anyTurn = query.turnFrom === undefined && query.turnTo === undefined
    // Each has to hold; compared as "not outside", so an entry without a time is not left out
    const conditions: readonly ((e: ActivityEntry) => boolean)[] = [
      (e) => this.world === undefined || e.world === undefined || e.world === this.world,
      (e) => !(e.time < since || e.time > until),
      (e) => anyTurn || (e.turn !== undefined && !(e.turn < turnFrom || e.turn > turnTo)),
      (e) => !kinds || kinds.has(e.kind),
      (e) => query.agent === undefined || e.agent === undefined || e.agent === query.agent,
      (e) => query.helper === undefined || e.helper === query.helper,
      (e) => {
        const hay = words.length > 0 ? `${e.who ?? ''}\n${e.text}\n${e.detail ?? ''}`.toLowerCase() : ''
        return words.every((w) => hay.includes(w))
      },
    ]
    const matches = all.filter(
      query.id !== undefined
        ? (e) => e.id === query.id && (this.world === undefined || e.world === undefined || e.world === this.world)
        : (e) => conditions.every((holds) => holds(e)),
    )
    const inWindow = matches.filter((e) => e.id > afterId && e.id < beforeId)
    const limit = Math.max(1, query.limit)
    const entries = query.from === 'earliest' ? inWindow.slice(0, limit) : inWindow.slice(-limit)
    // With nothing on this page, it stands where the paging asked from
    const first = entries[0]?.id ?? query.beforeId ?? -Infinity
    const last = entries.at(-1)?.id ?? query.afterId ?? Infinity
    return defined({
      entries,
      matched: matches.length,
      earlier: matches.filter((e) => e.id < first).length,
      later: matches.filter((e) => e.id > last).length,
      oldestTime,
    })
  }

  /**
   * All entries of one day's file, sorted by id; when an id appears twice (changed in place), the later line counts.
   */
  private readFile(file: string): ActivityEntry[] {
    if (!this.dir) return []
    try {
      return parseEntries(fs.readFileSync(path.join(this.dir, file), 'utf8')).sort((a, b) => a.id - b.id)
    } catch {
      return []
    }
  }

  subscribe(fn: (entry: ActivityEntry) => void): () => void {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  private files(): string[] {
    if (!this.dir) return []
    return fs
      .readdirSync(this.dir)
      .filter((f) => /^activity-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
      .sort()
  }

  /**
   * Reads back the end of the most recent file at startup, so the panel still shows the earlier log after the brain
   * restarts.
   */
  private loadTail(): void {
    const files = this.files()
    const last = files[files.length - 1]
    if (!this.dir || !last) return
    try {
      const lines = fs.readFileSync(path.join(this.dir, last), 'utf8').split('\n')
      this.entries = parseEntries(lines.slice(-this.memoryLimit - 1).join('\n'))
      this.nextId = this.entries.reduce((m, e) => Math.max(m, e.id), 0) + 1
    } catch {
      /* Can't be read: start empty */
    }
  }

  private prune(): void {
    if (!this.dir) return
    for (const f of this.files().slice(0, -LOG_KEEP_DAYS)) fs.rmSync(path.join(this.dir, f), { force: true })
  }
}
