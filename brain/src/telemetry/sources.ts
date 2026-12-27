// What telemetry is made from: the files the brain keeps anyway. A source reads on from where the last delivered
// batch ended, so nothing is written twice on disk, what was recorded before the owner opted in is sent too, and a
// brain that stopped mid-way loses nothing.

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { RUN_FILE_RE, type RunRecord } from '../agent/run-log.ts'
import { clip, compactJson } from '../tools/format.ts'
import { isRecord, parseJson } from '../util.ts'
import { type RecordDraft, recordId } from './record.ts'

export interface Pulled {
  records: RecordDraft[]
  /** Call once the collector has them: the next pull starts after these. */
  commit(): void
}

export interface Source {
  readonly name: string
  /** The next records, at most this many; undefined when there is nothing new. */
  pull(max: number): Promise<Pulled | undefined>
}

/** How much of the feedback book one pull reads. */
const FEEDBACK_CHUNK_BYTES = 1024 * 1024

/**
 * The feedback book (store/feedback.ts): each line of the file is one record, as it stands. where is how far the
 * collector has it, in bytes.
 */
export class FeedbackSource implements Source {
  readonly name = 'feedback'
  private readonly file: string
  private readonly where: { get(): number; set(offset: number): void }

  constructor(file: string, where: { get(): number; set(offset: number): void }) {
    this.file = file
    this.where = where
  }

  async pull(max: number): Promise<Pulled | undefined> {
    let size: number
    try {
      size = fs.statSync(this.file).size
    } catch {
      return undefined
    }
    // A book that is shorter than what was sent is another book (moved, restored): start over, ids keep it once
    const from = this.where.get() > size ? 0 : this.where.get()
    if (from >= size) return undefined
    const chunk = Buffer.alloc(Math.min(FEEDBACK_CHUNK_BYTES, size - from))
    const handle = await fs.promises.open(this.file, 'r')
    try {
      await handle.read(chunk, 0, chunk.length, from)
    } finally {
      await handle.close()
    }
    const records: RecordDraft[] = []
    let read = 0
    while (records.length < max) {
      const end = chunk.indexOf(0x0a, read)
      if (end < 0) break
      const line = chunk.toString('utf8', read, end)
      read = end + 1
      const event = parseJson(line)
      if (!isRecord(event)) continue
      const report = isRecord(event.report) ? event.report : undefined
      const time = typeof event.time === 'number' ? event.time : typeof report?.time === 'number' ? report.time : Date.now()
      records.push({ id: recordId('feedback', line), kind: 'feedback', time, body: event })
    }
    // A line longer than a whole chunk can't be a feedback entry: step over what was read
    if (read === 0) read = chunk.length === FEEDBACK_CHUNK_BYTES ? chunk.length : 0
    if (read === 0) return undefined
    return { records, commit: () => this.where.set(from + read) }
  }
}

const STEPS_MAX = 400
const FAILURES_MAX = 20
const LOGS_MAX = 40
const INPUT_MAX = 2000
const TEXT_MAX = 2000
const LOG_MAX = 500
const VALUE_MAX = 4000
const NAME_MAX = 200
/** A run file with no end that nothing has written for this long was cut off (the brain stopped under it). */
const ABANDONED_MS = 24 * 60 * 60 * 1000

/**
 * The programs it wrote (agent/run-log.ts): one record per finished run, with the source, how it ended, which tools
 * it called and what failed. Results of calls that worked stay on the server: they are the world's contents, not the
 * program's.
 */
export class RunSource implements Source {
  readonly name = 'runs'
  private readonly dir: string
  private readonly bot: () => string
  private readonly sent: { get(): readonly string[]; set(files: string[]): void }
  private readonly now: () => number

  constructor(dir: string, bot: () => string, sent: { get(): readonly string[]; set(files: string[]): void }, now: () => number = Date.now) {
    this.dir = dir
    this.bot = bot
    this.sent = sent
    this.now = now
  }

  async pull(max: number): Promise<Pulled | undefined> {
    let files: string[]
    try {
      files = fs.readdirSync(this.dir).filter((f) => RUN_FILE_RE.test(f))
    } catch {
      return undefined
    }
    const sent = new Set(this.sent.get())
    const records: RecordDraft[] = []
    const taken: string[] = []
    for (const file of files.sort((a, b) => a.slice(a.indexOf('-')).localeCompare(b.slice(b.indexOf('-'))))) {
      if (records.length >= max) break
      if (sent.has(file)) continue
      const record = await this.read(file)
      if (record === 'running') continue
      taken.push(file)
      if (record) records.push(record)
    }
    if (taken.length === 0) return undefined
    // Only the files still there need remembering: the brain prunes old ones itself
    return { records, commit: () => this.sent.set(files.filter((f) => sent.has(f) || taken.includes(f))) }
  }

  private async read(file: string): Promise<RecordDraft | 'running' | undefined> {
    const full = path.join(this.dir, file)
    let start: Extract<RunRecord, { t: 'start' }> | undefined
    let end: Extract<RunRecord, { t: 'end' }> | undefined
    const steps: { tool: string; ok: boolean; ms: number; task?: string }[] = []
    const tools: Record<string, { calls: number; errors: number; ms: number }> = {}
    const failures: { n: number; tool: string; input: string; text: string }[] = []
    const logs: string[] = []
    let calls = 0
    try {
      const lines = readline.createInterface({ input: fs.createReadStream(full, 'utf8'), crlfDelay: Infinity })
      for await (const line of lines) {
        const r = parseJson(line) as RunRecord | undefined
        if (!isRecord(r)) continue
        if (r.t === 'start') start = r
        else if (r.t === 'end') end = r
        else if (r.t === 'log') {
          if (logs.length < LOGS_MAX) logs.push(clip(String(r.text), LOG_MAX))
        } else if (r.t === 'call') {
          calls++
          const tool = (tools[r.tool] ??= { calls: 0, errors: 0, ms: 0 })
          tool.calls++
          tool.ms += r.ms
          if (!r.ok) tool.errors++
          if (steps.length < STEPS_MAX) steps.push({ tool: r.tool, ok: r.ok, ms: r.ms, ...(r.task !== undefined ? { task: r.task } : {}) })
          if (!r.ok && failures.length < FAILURES_MAX) failures.push({ n: r.n, tool: r.tool, input: compactJson(r.input, INPUT_MAX), text: clip(String(r.text), TEXT_MAX) })
        }
      }
    } catch {
      return 'running'
    }
    if (!start) return undefined
    if (!end && this.now() - fs.statSync(full).mtimeMs < ABANDONED_MS) return 'running'
    return {
      id: recordId('run', this.bot(), file),
      kind: 'program',
      time: start.time,
      body: {
        run: start.id,
        type: start.kind,
        name: start.name.slice(0, NAME_MAX),
        code: start.code,
        status: end?.status ?? 'cut_off',
        ...(end ? { ending: clip(end.ending, TEXT_MAX), endedAt: end.time, tasks: end.tasks, errors: end.errors } : {}),
        ...(end?.waits !== undefined ? { waits: end.waits, waitedMs: end.waitedMs ?? 0 } : {}),
        ...(end?.value !== undefined ? { value: clip(end.value, VALUE_MAX) } : {}),
        calls,
        tools,
        steps,
        failures,
        logs,
      },
    }
  }
}
