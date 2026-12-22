// Feedback book: what the model records itself when something seems wrong while working (a missing tool, a wrong tool
// result, a manual that doesn't match reality, something the owner asked for that can't be done, …).
// After running for a while, the owner looks at it on the panel, exports it and uses it for improvements.
//
// It is stored in feedback.jsonl in the data directory, which is only appended to and never rewritten: one line is
// one event, such as a new entry, the same problem coming up again, or a change of status.
// At startup these events are replayed from the beginning to give the current state. That way a badly written line
// costs at most that line, and old records can't vanish because a rewrite went wrong.

import fs from 'node:fs'
import path from 'node:path'
import { appendLine } from './files.ts'
import { isRecord } from '../util.ts'

export const FEEDBACK_CATEGORIES = ['missing_tool', 'tool_problem', 'data_or_manual', 'cannot_do', 'other'] as const
/** Missing tool / problem with a tool / problem with the data or a manual / can't be done / other. */
export type FeedbackCategory = (typeof FEEDBACK_CATEGORIES)[number]
/** new: the owner hasn't seen it; seen: seen but not handled; handled: handled. */
export type FeedbackStatus = 'new' | 'seen' | 'handled'

/** The part the model fills in itself. */
export interface FeedbackInput {
  /** One sentence. */
  title: string
  category: FeedbackCategory
  /** What it was trying to do. */
  goal: string
  /** What it ran into. */
  problem: string
  /** What it wishes there were. */
  wish?: string
}

export interface FeedbackToolCall {
  tool: string
  input: string
  result: string
  isError?: boolean
}

export interface FeedbackTask {
  id: string
  type?: string
  state?: string
  /** Failure code. */
  error?: string
}

/** The part the brain attaches automatically: the context at the moment of submission. */
export interface FeedbackContext {
  bot: string
  brainVersion: string
  modVersion?: string
  /** Which turn. */
  turn?: number
  /** The original text of what woke this turn (the owner's words, a task ending, …). */
  instruction: string
  /** The most recent tool calls and results of this turn before the submission. */
  recentTools: FeedbackToolCall[]
  /** Tasks involved and their failure codes. */
  tasks: FeedbackTask[]
}

export interface FeedbackReport extends FeedbackInput {
  id: string
  /** Time of the first submission. */
  time: number
  /** Time of the most recent submission. */
  lastTime: number
  /** How many times it was submitted (repeats within a short time are counted together). */
  count: number
  status: FeedbackStatus
  context: FeedbackContext
}

export const FEEDBACK_LIMITS = {
  title: 120,
  goal: 600,
  problem: 1000,
  wish: 600,
  instruction: 1500,
  /** How many recent tool calls are kept. */
  tools: 6,
  toolInput: 300,
  toolResult: 500,
  tasks: 10,
  /** The same problem (same category and title) submitted again within this long counts toward the same entry. */
  mergeWindowMs: 24 * 60 * 60 * 1000,
  /** At most this many new entries in 24 hours: keeps a runaway loop from filling the feedback book. */
  perDay: 50,
} as const

const FILE = 'feedback.jsonl'
const REDACTED = '[redacted]'
/** Things that look like secrets: keys with a prefix such as sk-…, and what follows Bearer. */
const KEY_LIKE = /\b(?:sk|pk|rk|key|api)-[A-Za-z0-9_-]{12,}|Bearer\s+[A-Za-z0-9._~+/=-]{12,}/g

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…[${text.length - max} more characters]`
}

function mergeKey(input: Pick<FeedbackInput, 'title' | 'category'>): string {
  return `${input.category}\n${input.title.toLowerCase().replace(/\s+/g, ' ').trim()}`
}

function isCategory(v: unknown): v is FeedbackCategory {
  return typeof v === 'string' && (FEEDBACK_CATEGORIES as readonly string[]).includes(v)
}

function isStatus(v: unknown): v is FeedbackStatus {
  return v === 'new' || v === 'seen' || v === 'handled'
}

export class FeedbackStore {
  private readonly file: string | undefined
  private readonly now: () => number
  private readonly secrets: () => readonly string[]
  private readonly reports = new Map<string, FeedbackReport>()
  private nextNumber = 1

  /**
   * Without dataDir everything stays in memory (for tests).
   * secrets: this brain's real secrets (API keys, panel password, bridge token). Should they appear in the attached
   * context, they are removed before saving.
   */
  constructor(dataDir?: string, opts: { now?: () => number; secrets?: () => readonly string[] } = {}) {
    this.now = opts.now ?? Date.now
    this.secrets = opts.secrets ?? (() => [])
    if (dataDir) {
      this.file = path.join(dataDir, FILE)
      this.load()
    }
  }

  private load(): void {
    let text: string
    try {
      text = fs.readFileSync(this.file!, 'utf8')
    } catch {
      return // the file doesn't exist yet
    }
    for (const line of text.split('\n')) {
      if (line.trim().length === 0) continue
      try {
        this.apply(JSON.parse(line))
      } catch {
        /* A broken line: skip it, the others are used as usual */
      }
    }
  }

  /** Applies one event from the file to the state in memory. */
  private apply(event: unknown): void {
    if (!isRecord(event) || typeof event.id !== 'string') return
    if (event.t === 'report' && isRecord(event.report)) {
      const r = event.report as unknown as FeedbackReport
      if (typeof r.title !== 'string' || !isCategory(r.category) || typeof r.time !== 'number' || !isRecord(r.context)) return
      if (typeof r.goal !== 'string' || typeof r.problem !== 'string' || !Array.isArray(r.context.recentTools) || !Array.isArray(r.context.tasks)) return
      this.reports.set(event.id, { ...r, id: event.id, lastTime: r.time, count: 1, status: 'new' })
      const n = Number(/^f(\d+)$/.exec(event.id)?.[1])
      if (Number.isFinite(n)) this.nextNumber = Math.max(this.nextNumber, n + 1)
      return
    }
    const report = this.reports.get(event.id)
    if (!report) return
    if (event.t === 'again' && typeof event.time === 'number') {
      report.count++
      report.lastTime = event.time
    } else if (event.t === 'status' && isStatus(event.status)) {
      report.status = event.status
    }
  }

  private append(event: Record<string, unknown>): void {
    if (!this.file) return
    try {
      appendLine(this.file, JSON.stringify(event))
    } catch (e) {
      console.error('[feedback] could not write the feedback book:', e instanceof Error ? e.message : e)
    }
  }

  /** Removes secrets: the known ones of this brain by exact match, plus strings that look like keys. */
  private scrub(text: string): string {
    let out = text
    for (const secret of this.secrets()) {
      if (secret.length >= 6) out = out.split(secret).join(REDACTED)
    }
    return out.replace(KEY_LIKE, REDACTED)
  }

  /**
   * Records an entry. The same problem (same category and title, not handled yet) submitted again within a day is
   * merged into the existing entry and only adds to its count.
   * Returns full when too much was recorded that day, in which case this one wasn't.
   */
  submit(input: FeedbackInput, context: FeedbackContext): { report: FeedbackReport; merged: boolean } | { full: true } {
    const now = this.now()
    const L = FEEDBACK_LIMITS
    // Remove secrets before cutting: the other way round, a secret that happened to be cut in half couldn't be
    // recognized any more
    const text = (v: string, max: number): string => clip(this.scrub(v.trim()), max)
    const clean: FeedbackInput = {
      title: text(input.title.replace(/\s+/g, ' '), L.title),
      category: input.category,
      goal: text(input.goal, L.goal),
      problem: text(input.problem, L.problem),
    }
    if (input.wish !== undefined && input.wish.trim().length > 0) clean.wish = text(input.wish, L.wish)

    const key = mergeKey(clean)
    for (const existing of this.reports.values()) {
      if (existing.status !== 'handled' && now - existing.lastTime < L.mergeWindowMs && mergeKey(existing) === key) {
        existing.count++
        existing.lastTime = now
        this.append({ t: 'again', id: existing.id, time: now })
        return { report: existing, merged: true }
      }
    }
    let recent = 0
    for (const r of this.reports.values()) if (now - r.time < 24 * 60 * 60 * 1000) recent++
    if (recent >= L.perDay) return { full: true }

    const attached: FeedbackContext = {
      bot: context.bot,
      brainVersion: context.brainVersion,
      instruction: text(context.instruction, L.instruction),
      // Keep the last few: those nearest to the problem are the most useful
      recentTools: context.recentTools.slice(-L.tools).map((c) => ({
        tool: c.tool,
        input: text(c.input, L.toolInput),
        result: text(c.result, L.toolResult),
        ...(c.isError ? { isError: true } : {}),
      })),
      tasks: context.tasks.slice(-L.tasks),
    }
    if (context.modVersion !== undefined) attached.modVersion = context.modVersion
    if (context.turn !== undefined) attached.turn = context.turn

    const id = `f${this.nextNumber++}`
    const stored = { ...clean, time: now, context: attached }
    this.append({ t: 'report', id, report: stored })
    const report: FeedbackReport = { ...stored, id, lastTime: now, count: 1, status: 'new' }
    this.reports.set(id, report)
    return { report, merged: false }
  }

  /** Newest first (by the most recent submission). With open as status: those not handled yet (seen or not). */
  list(filter: { category?: FeedbackCategory; status?: FeedbackStatus | 'open' } = {}): FeedbackReport[] {
    return [...this.reports.values()]
      .filter((r) => filter.category === undefined || r.category === filter.category)
      .filter((r) => filter.status === undefined || (filter.status === 'open' ? r.status !== 'handled' : r.status === filter.status))
      .sort((a, b) => b.lastTime - a.lastTime || b.time - a.time)
  }

  get(id: string): FeedbackReport | undefined {
    return this.reports.get(id)
  }

  /** How many the owner hasn't seen. */
  unread(): number {
    let n = 0
    for (const r of this.reports.values()) if (r.status === 'new') n++
    return n
  }

  setStatus(id: string, status: FeedbackStatus): FeedbackReport | undefined {
    const report = this.reports.get(id)
    if (!report) return undefined
    if (report.status !== status) {
      report.status = status
      this.append({ t: 'status', id, time: this.now(), status })
    }
    return report
  }
}
