// Records of the tool calls made by programs it wrote (background routines, and programs run on the spot with
// run_program).
//
// One routine can call tools thousands of times. With two activity log entries per call, the panel's conversation log
// would be washed away in no time (measured: 574 of 700 tool calls in one afternoon came from routines), and the
// owner couldn't tell which ones the model made itself. So the record is kept in two places:
//   - every call in full (arguments, complete result, duration, task started) goes into the run's own file,
//     logs/runs/<kind>-<time>-<id>.jsonl in the data directory, where the owner can check afterwards what each step
//     did (opening the summary on the panel reads this file);
//   - the activity log has just one summary per run, which keeps updating ("Routine r3: 312 tool calls, 64 seconds, 3
//     errors"), plus one entry for each call that failed.

import fs from 'node:fs'
import path from 'node:path'
import { N_, _, t } from '../i18n/agent.ts'
import type { ActivityEntry, ActivityLog, ActivityRun } from '../store/activity-log.ts'
import { appendLine, ensureDir } from '../store/files.ts'
import { clip, compactJson } from '../tools/format.ts'

export type RunKind = ActivityRun['kind']
export type RunStatus = ActivityRun['status']

/**
 * What a run looks like right now: the summary in the activity log carries it, and the panel displays and updates
 * from it.
 */
export type RunInfo = ActivityRun

/** One line of a run record file. */
export type RunRecord =
  | { t: 'start'; time: number; id: string; kind: RunKind; name: string; code: string }
  /**
   * textLength: how long the result originally was; present only when text was cut (this run's record is already very
   * large).
   */
  | { t: 'call'; time: number; n: number; tool: string; input: unknown; ok: boolean; text: string; ms: number; task?: string; textLength?: number }
  | { t: 'log'; time: number; text: string }
  /**
   * The routine waited once by itself (wait, setTimeout): ms is how long it asked for, ok means it waited to the end;
   * a refused wait or one stopped midway has text (why).
   */
  | { t: 'wait'; time: number; ms: number; ok: boolean; text?: string }
  | { t: 'end'; time: number; status: RunStatus; ending: string; calls: number; tasks: number; errors: number; value?: string; waits?: number; waitedMs?: number }

const KEEP_FILES = 300
/**
 * How much of one call's result the record file keeps at most (large results are given whole, such as a list of ten
 * thousand characters; anything longer is cut and marked).
 */
const RECORD_TEXT_MAX = 20_000
/**
 * Once a run's record has grown to this size, later results keep only their beginning (failures are still kept in
 * full): a routine can run for twelve hours and call tools tens of thousands of times, and a list of over ten
 * thousand characters every time would fill the disk. Arguments, success, duration and the task started are still
 * recorded, so "what each step did" can still be looked up.
 */
export const RUN_FULL_TEXT_BYTES = 20 * 1024 * 1024
const RECORD_TEXT_AFTER = 400
const FILE_RE = /^(routine|program)-\d{8}-\d{6}-[a-z]\d+\.jsonl$/

function stamp(time: number): string {
  const d = new Date(time)
  const pad = (n: number, width = 2) => String(n).padStart(width, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

/** Stores run records on disk: one file per run. */
export class RunLogStore {
  private readonly dir: string
  /** How large a run's record may grow before results keep only their beginning. */
  readonly fullTextBytes: number

  constructor(dataDir: string, opts: { fullTextBytes?: number } = {}) {
    this.dir = path.join(dataDir, 'logs', 'runs')
    this.fullTextBytes = opts.fullTextBytes ?? RUN_FULL_TEXT_BYTES
    ensureDir(this.dir)
    this.prune()
  }

  /**
   * The number for the next run of a kind (r for routines, p for programs): one above the highest among the records
   * kept, so an id names one run across restarts of the brain.
   */
  next(letter: 'r' | 'p'): number {
    const numbered = new RegExp(`-${letter}(\\d+)\\.jsonl$`)
    return this.files().reduce((highest, f) => Math.max(highest, Number(numbered.exec(f)?.[1] ?? 0)), 0) + 1
  }

  /** Names the file for a new run (the file appears only when the first line is written). */
  create(kind: RunKind, id: string, startedAt: number): string {
    return `${kind}-${stamp(startedAt)}-${id}.jsonl`
  }

  /** Appends a line and returns how many characters were written (0 if that failed). */
  append(file: string, record: RunRecord): number {
    if (!FILE_RE.test(file)) return 0
    try {
      const line = JSON.stringify(record)
      appendLine(path.join(this.dir, file), line)
      return line.length + 1
    } catch (e) {
      console.error('[run-log] could not write the run record:', e instanceof Error ? e.message : e)
      return 0
    }
  }

  /**
   * Reads a run's record: at most limit lines after line after, and how many lines there are in total. Empty when the
   * file name is invalid or the file doesn't exist.
   */
  read(file: string, after = 0, limit = 500): { records: RunRecord[]; total: number } {
    if (!FILE_RE.test(file)) return { records: [], total: 0 }
    let lines: string[]
    try {
      lines = fs.readFileSync(path.join(this.dir, file), 'utf8').split('\n').filter((line) => line.length > 0)
    } catch {
      return { records: [], total: 0 }
    }
    const records: RunRecord[] = []
    for (const line of lines.slice(Math.max(0, after), Math.max(0, after) + limit)) {
      try {
        records.push(JSON.parse(line) as RunRecord)
      } catch {
        /* Skip bad lines */
      }
    }
    return { records, total: lines.length }
  }

  /** Record files from earliest to latest by start time (the time in the file name comes after the kind). */
  private files(): string[] {
    try {
      return fs
        .readdirSync(this.dir)
        .filter((f) => FILE_RE.test(f))
        .sort((a, b) => a.slice(a.indexOf('-')).localeCompare(b.slice(b.indexOf('-'))))
    } catch {
      return []
    }
  }

  /** The record file of the most recent run with this id (r3, p12). */
  find(id: string): string | undefined {
    return this.files()
      .reverse()
      .find((f) => f.endsWith(`-${id}.jsonl`))
  }

  /**
   * The most recent runs, newest first: the head (start) and tail (end; missing while still running or when the brain
   * restarted midway) of each.
   */
  list(limit = 50): ActivityRun[] {
    const out: ActivityRun[] = []
    for (const file of this.files().reverse().slice(0, Math.max(1, limit))) {
      const { records } = this.read(file, 0, 1)
      const start = records[0]
      if (!start || start.t !== 'start') continue
      const run: ActivityRun = { id: start.id, kind: start.kind, name: start.name, status: 'running', startedAt: start.time, calls: 0, tasks: 0, errors: 0, file }
      const end = this.last(file)
      if (end && end.t === 'end') Object.assign(run, { status: end.status, endedAt: end.time, calls: end.calls, tasks: end.tasks, errors: end.errors }, end.waits !== undefined ? { waits: end.waits, waitedMs: end.waitedMs ?? 0 } : {})
      out.push(run)
    }
    return out
  }

  /** The last line of the file. */
  private last(file: string): RunRecord | undefined {
    try {
      const lines = fs.readFileSync(path.join(this.dir, file), 'utf8').trimEnd().split('\n')
      return JSON.parse(lines[lines.length - 1] ?? '') as RunRecord
    } catch {
      return undefined
    }
  }

  private prune(): void {
    try {
      const files = this.files()
      for (const f of files.slice(0, Math.max(0, files.length - KEEP_FILES))) fs.rmSync(path.join(this.dir, f), { force: true })
    } catch {
      /* A failed cleanup doesn't get in the way of the work */
    }
  }
}

const KIND_WORD: Record<RunKind, string> = { routine: N_('Routine'), program: N_('Program') }
/** The tag at the start of a failed call's line in the activity log (the panel reads it). */
const STEP_TAG: Record<RunKind, string> = { routine: N_('[routine {{id}} #{{n}}]'), program: N_('[program {{id}} #{{n}}]') }
/** The summary line for each state, around who it is and what it has done so far. */
const SUMMARY: Record<RunStatus, string> = {
  running: N_('{{who}}: running, {{counts}}'),
  done: N_('{{who}}: finished, {{counts}}'),
  failed: N_('{{who}}: stopped on an error, {{counts}}'),
  stopped: N_('{{who}}: stopped, {{counts}}'),
  limit: N_('{{who}}: stopped at a limit, {{counts}}'),
}

/** The text of the summary line. */
export function runSummaryText(run: RunInfo, now: number): string {
  const seconds = Math.max(0, Math.round(((run.endedAt ?? now) - run.startedAt) / 1000))
  const kind = t(KIND_WORD[run.kind])
  const who = run.name && run.name !== run.id ? _('{{kind}} {{id}} ({{name}})', { kind, id: run.id, name: run.name }) : `${kind} ${run.id}`
  const running = run.status === 'running'
  const calls = running ? _('tool calls so far: {{calls}}', { calls: run.calls }) : _('tool calls: {{calls}}', { calls: run.calls })
  const tasks = run.tasks > 0 ? _(', tasks started: {{tasks}}', { tasks: run.tasks }) : ''
  const waited = run.waits !== undefined && run.waits > 0 ? _(', waits: {{waits}} ({{seconds}} s in all)', { waits: run.waits, seconds: Math.round((run.waitedMs ?? 0) / 100) / 10 }) : ''
  const counts = _('{{calls}}{{tasks}}, errors: {{errors}}{{waited}}, {{seconds}} s', { calls, tasks, errors: run.errors, waited, seconds })
  return `${t(SUMMARY[run.status], { who, counts })}${running && run.waiting ? _('; waiting for {{tool}}', { tool: run.waiting }) : ''}`
}

export interface RunRecorderDeps {
  /** Activity log (the caller provides this interface, which adds the agent field for the line whose program it is). */
  log: Pick<ActivityLog, 'add' | 'update'>
  /**
   * Nothing is written to disk when absent (tests, or no data directory): the summary and the failures are still
   * recorded in the activity log.
   */
  store?: RunLogStore
  now(): number
}

/** The minimum interval between updates of the summary in the activity log. */
const SUMMARY_EVERY_MS = 1000

/**
 * The recorder of one run: writes everything to the file, maintains one summary in the activity log, and logs failed
 * calls separately.
 */
export class RunRecorder {
  private readonly deps: RunRecorderDeps
  private readonly info: RunInfo
  private entry: ActivityEntry | undefined
  private lastUpdate = 0
  private ended = false
  /** How much has been written for this run (in characters, used as a lower bound on bytes). */
  private written = 0

  constructor(deps: RunRecorderDeps, run: { id: string; kind: RunKind; name: string; code: string }) {
    this.deps = deps
    const startedAt = deps.now()
    this.info = { id: run.id, kind: run.kind, name: run.name, status: 'running', startedAt, calls: 0, tasks: 0, errors: 0 }
    if (deps.store) {
      this.info.file = deps.store.create(run.kind, run.id, startedAt)
      deps.store.append(this.info.file, { t: 'start', time: startedAt, id: run.id, kind: run.kind, name: run.name, code: run.code })
    }
  }

  view(): RunInfo {
    return { ...this.info }
  }

  /** A step begins to be waited for (tool name and arguments); when it returns, call records the result. */
  waiting(tool: string, input: unknown): void {
    this.info.waiting = `${tool} ${compactJson(input, 120)}`
    this.refresh(false)
  }

  /** One call has ended. */
  call(call: { n: number; tool: string; input: unknown; ok: boolean; text: string; ms: number; task?: string }): void {
    const time = this.deps.now()
    this.info.calls = Math.max(this.info.calls, call.n)
    if (call.task !== undefined) this.info.tasks++
    if (!call.ok) this.info.errors++
    delete this.info.waiting
    if (this.info.file && this.deps.store) {
      // The record is already very large: from here on successful results keep only their beginning, with the
      // original length stated
      const brief = call.ok && this.written > this.deps.store.fullTextBytes && call.text.length > RECORD_TEXT_AFTER
      const text = brief ? `${call.text.slice(0, RECORD_TEXT_AFTER)}…` : clip(call.text, RECORD_TEXT_MAX)
      this.written += this.deps.store.append(this.info.file, { t: 'call', time, n: call.n, tool: call.tool, input: call.input, ok: call.ok, text, ms: call.ms, ...(call.task !== undefined ? { task: call.task } : {}), ...(brief ? { textLength: call.text.length } : {}) })
    }
    if (!call.ok) {
      // A failed call gets its own entry, visible even while the summary is collapsed
      const line = call.text.split('\n')[0] ?? ''
      this.deps.log.add({
        kind: 'tool_result',
        who: call.tool,
        text: `${t(STEP_TAG[this.info.kind], { id: this.info.id, n: call.n })} ${clip(line, 300)}`,
        detail: _('Arguments: {{input}}\n\n{{text}}', { input: compactJson(call.input, 2000), text: call.text }),
        isError: true,
        source: this.info.kind,
        runId: this.info.id,
      })
    }
    this.refresh(false)
  }

  /**
   * The routine finished waiting once by itself (or the wait was refused, or stopped midway). Waiting is neither a
   * tool call nor an error.
   */
  waited(wait: { ms: number; ok: boolean; text?: string }): void {
    delete this.info.waiting
    if (wait.ok) {
      this.info.waits = (this.info.waits ?? 0) + 1
      this.info.waitedMs = (this.info.waitedMs ?? 0) + wait.ms
    }
    if (this.info.file) this.written += this.deps.store?.append(this.info.file, { t: 'wait', time: this.deps.now(), ms: wait.ms, ok: wait.ok, ...(wait.text !== undefined ? { text: wait.text } : {}) }) ?? 0
    this.refresh(false)
  }

  /** One line logged by the program (only goes into the record file). */
  logLine(text: string): void {
    if (this.info.file) this.deps.store?.append(this.info.file, { t: 'log', time: this.deps.now(), text })
  }

  /** This run has ended. */
  end(status: Exclude<RunStatus, 'running'>, ending: string, value?: string): void {
    if (this.ended) return
    this.ended = true
    this.info.status = status
    this.info.endedAt = this.deps.now()
    delete this.info.waiting
    if (this.info.file) {
      this.deps.store?.append(this.info.file, { t: 'end', time: this.info.endedAt, status, ending, calls: this.info.calls, tasks: this.info.tasks, errors: this.info.errors, ...(value !== undefined ? { value: clip(value, RECORD_TEXT_MAX) } : {}), ...(this.info.waits !== undefined ? { waits: this.info.waits, waitedMs: this.info.waitedMs ?? 0 } : {}) })
    }
    this.refresh(true)
  }

  /**
   * The summary in the activity log: appears with the first call and is updated in place afterwards (at most once a
   * second while running; always updated and saved at the end).
   */
  private refresh(final: boolean): void {
    const now = this.deps.now()
    if (!this.entry) {
      // A program that called no tool at all (pure computation, drawing blueprints) doesn't take up a line
      if (this.info.calls === 0 && this.info.waiting === undefined) return
      this.entry = this.deps.log.add({ kind: 'run', text: runSummaryText(this.info, now), source: this.info.kind, runId: this.info.id, run: this.view() })
      this.lastUpdate = now
      return
    }
    if (!final && now - this.lastUpdate < SUMMARY_EVERY_MS) return
    this.lastUpdate = now
    const patch = { text: runSummaryText(this.info, now), run: this.view() }
    // It ran so long that the entry has scrolled out of memory: the original can't be changed, so log another one
    // (the final version at the end must not be lost)
    this.entry = this.deps.log.update(this.entry.id, patch, { persist: final }) ?? (final ? this.deps.log.add({ kind: 'run', source: this.info.kind, runId: this.info.id, ...patch }) : this.entry)
  }
}
