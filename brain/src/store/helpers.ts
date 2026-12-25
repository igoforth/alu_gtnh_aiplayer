// The two things helpers (agent/helpers.ts) keep on disk:
//   - helpers-state.json: the next number, and those thinking now (number, task, when it started, how many steps).
//     Those thinking are gone when the brain restarts, and from this file the talk line is told after the start which
//     ones hadn't finished. It is small and written once per step.
//   - helpers/h12.json: the whole course of one that finished (or ended before finishing), for the panel to show and
//     the talk line's helper_status to look through. The most recent KEEP are kept.

import fs from 'node:fs'
import path from 'node:path'
import { omit, pipe } from 'rambda'
import type { HelperEnd } from '../agent/events.ts'
import { ensureDir, readJson, writeJsonAtomic } from './files.ts'
import { isRecord } from '../util.ts'

/** One that is thinking (the fields kept on disk). */
export interface HelperRunning {
  id: string
  task: string
  startedAt: number
  steps: number
  /** When the most recent step was (used after a restart to say how long it had been thinking). */
  updatedAt?: number
  /** The line that sent it; absent for the talk line. */
  from?: 'work'
}

export interface HelperState {
  /** The next number (after the h). Counting goes on across restarts: the helper field in the log never repeats. */
  nextId: number
  running: HelperRunning[]
}

/** A tool called in a step. */
export interface HelperCall {
  name: string
  /** Arguments (JSON; long ones are shortened with a note). */
  input: string
  /** The result (long ones are shortened, stating the original length); absent until it returns. */
  result?: string
  isError?: boolean
  ms?: number
  /** Images that came with the result (ids in store/pictures.ts). */
  pictures?: string[]
}

/** One step: a model call and the tools it asked for. */
export interface HelperStep {
  n: number
  /** When thinking started. */
  at: number
  /** How long the model thought; absent while still thinking. */
  ms?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  /** The text it wrote in this step. */
  text?: string
  calls: HelperCall[]
  /** The model call of this step failed (original words). */
  error?: string
  /** The step after the limit: no tools, it writes its reply. */
  final?: true
}

/** The complete record of a helper. */
export interface HelperRecord {
  id: string
  /** The task the line that sent it wrote (in full). */
  task: string
  /** The line that sent it; absent for the talk line. */
  from?: 'work'
  /** Sent by the talk line's ask, which waits for what it hands back. */
  asked?: true
  /** The manuals whose text it was given with the task, by name. */
  manuals?: string[]
  status: 'running' | HelperEnd
  startedAt: number
  endedAt?: number
  /** How many model calls it made. */
  steps: number
  maxSteps: number
  /** The model used (its name for people to read). */
  model?: string
  /** The text handed back to the talk line (in full); absent while it hasn't ended, or when it wrote nothing. */
  final?: string
  /** A sentence from the program: why it ended here. */
  note?: string
  /** How many tokens these steps took in total. */
  usage: { inputTokens: number; outputTokens: number }
  transcript: HelperStep[]
}

/** An entry in the list: the record without the course. */
export type HelperSummary = Omit<HelperRecord, 'transcript'>

/** How many of the most recent finished ones are kept. */
const KEEP = 60
const FILE_RE = /^h(\d+)\.json$/

function parseState(raw: unknown): HelperState {
  if (!isRecord(raw)) return { nextId: 1, running: [] }
  const running = Array.isArray(raw.running)
    ? raw.running.filter((r): r is HelperRunning => isRecord(r) && typeof r.id === 'string' && /^h\d+$/.test(r.id) && typeof r.task === 'string' && typeof r.startedAt === 'number' && typeof r.steps === 'number')
    : []
  return { nextId: typeof raw.nextId === 'number' && raw.nextId >= 1 ? Math.floor(raw.nextId) : 1, running }
}

const summaryOf = (r: HelperRecord): HelperSummary => pipe(r, omit(['transcript']))

export class HelperStore {
  private readonly stateFile: string
  private readonly dir: string
  /** Summaries of the finished ones, newest first (read from the directory once at startup). */
  private summaries: HelperSummary[] = []

  constructor(dataDir: string) {
    this.stateFile = path.join(dataDir, 'helpers-state.json')
    this.dir = path.join(dataDir, 'helpers')
    ensureDir(this.dir)
    this.summaries = this.files().map((file) => this.read(file)).filter((r) => r !== undefined).map(summaryOf).sort((a, b) => b.startedAt - a.startedAt)
    // The number has to be larger than any record that is kept: even if the state file is lost, they aren't
    // overwritten
    const state = this.state()
    const highest = this.files().reduce((m, f) => Math.max(m, Number(FILE_RE.exec(f)?.[1] ?? 0)), 0)
    if (state.nextId <= highest) this.saveState({ ...state, nextId: highest + 1 })
  }

  state(): HelperState {
    return parseState(readJson(this.stateFile))
  }

  saveState(state: HelperState): void {
    writeJsonAtomic(this.stateFile, state)
  }

  /** Saves one that has ended (saving the same number again overwrites it). */
  saveRecord(record: HelperRecord): void {
    writeJsonAtomic(path.join(this.dir, `${record.id}.json`), record)
    this.summaries = [summaryOf(record), ...this.summaries.filter((s) => s.id !== record.id)]
    const files = this.files()
    for (const f of files.slice(0, -KEEP)) {
      fs.rmSync(path.join(this.dir, f), { force: true })
      const id = f.replace(/\.json$/, '')
      this.summaries = this.summaries.filter((s) => s.id !== id)
    }
  }

  /** Those that ended recently (without the course), newest first. */
  list(limit = 20): HelperSummary[] {
    return this.summaries.slice(0, Math.max(0, limit))
  }

  get(id: string): HelperRecord | undefined {
    return /^h\d+$/.test(id) ? this.read(`${id}.json`) : undefined
  }

  /** Record files, by number in ascending order. */
  private files(): string[] {
    try {
      return fs
        .readdirSync(this.dir)
        .filter((f) => FILE_RE.test(f))
        .sort((a, b) => Number(FILE_RE.exec(a)![1]) - Number(FILE_RE.exec(b)![1]))
    } catch {
      return []
    }
  }

  private read(file: string): HelperRecord | undefined {
    const raw = readJson(path.join(this.dir, file))
    if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.task !== 'string' || !Array.isArray(raw.transcript)) return undefined
    return raw as unknown as HelperRecord
  }
}
