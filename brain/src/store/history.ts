// Conversation history, stored by turn: a turn starts with an event message and includes all model replies and tool
// results in it.
// Compaction only cuts whole turns, so tool calls and results always come in pairs.

import path from 'node:path'
import { withoutImages } from '../llm/index.ts'
import type { Message } from '../llm/index.ts'
import { readJson, writeJsonAtomic } from './files.ts'
import { isRecord } from '../util.ts'

export interface Turn {
  id: number
  startedAt: number
  messages: Message[]
}

/** Which turns the summary was made from. */
export interface SummaryRange {
  /**
   * Numbers of the first and last turn. The two lines share one counter, so not every number in between belongs to
   * this line.
   */
  from: number
  to: number
  /** How many turns in total. */
  turns: number
  /**
   * There are even earlier turns in the summary, but it wasn't recorded which ones (an old summary left from before
   * this field existed).
   */
  unknownBefore?: boolean
}

export interface HistoryState {
  /**
   * The handoff note that replaced earlier turns (the field name dates from when it was called a "summary"); an empty
   * string when there is none.
   */
  summary: string
  /** Which turns the summary was made from; absent in old data (it wasn't recorded then). */
  summaryOf?: SummaryRange
  turns: Turn[]
  nextTurnId: number
}

function parseRange(v: unknown): SummaryRange | undefined {
  if (!isRecord(v) || typeof v.from !== 'number' || typeof v.to !== 'number' || typeof v.turns !== 'number') return undefined
  return { from: v.from, to: v.to, turns: v.turns, ...(v.unknownBefore === true ? { unknownBefore: true } : {}) }
}

function isMessage(v: unknown): v is Message {
  return isRecord(v) && (v.role === 'user' || v.role === 'assistant') && Array.isArray(v.content)
}

/**
 * Where turn numbers come from. The two lines (talk, work) each have a history but share one counter: turn never
 * repeats in the log, and the number alone tells which turn it is.
 */
export class TurnIds {
  private nextId = 1

  /** Count from at least this number (at startup each history reports the next number it has stored). */
  atLeast(next: number): void {
    this.nextId = Math.max(this.nextId, next)
  }

  next(): number {
    return this.nextId++
  }
}

export class HistoryStore {
  private readonly file: string
  private readonly ids: TurnIds | undefined
  private state: HistoryState = { summary: '', turns: [], nextTurnId: 1 }
  /**
   * Generation: goes up by one each time the history is replaced as a whole (replace, clear); recording a turn
   * (appendTurn) doesn't count. Not saved to disk.
   */
  private changes = 0

  /**
   * file: which file in the data directory holds the history (history.json by default, the work line's; the talk
   * line's is talk-history.json).
   * ids: the counter for turn numbers shared with other histories; without it the history counts by itself.
   */
  constructor(dataDir: string, opts: { file?: string; ids?: TurnIds } = {}) {
    this.file = path.join(dataDir, opts.file ?? 'history.json')
    this.ids = opts.ids
    const raw = readJson(this.file)
    if (isRecord(raw)) {
      const turns: Turn[] = []
      if (Array.isArray(raw.turns)) {
        for (const t of raw.turns) {
          if (!isRecord(t) || !Array.isArray(t.messages)) continue
          turns.push({
            id: typeof t.id === 'number' ? t.id : turns.length + 1,
            startedAt: typeof t.startedAt === 'number' ? t.startedAt : 0,
            messages: t.messages.filter(isMessage),
          })
        }
      }
      const maxId = turns.reduce((m, t) => Math.max(m, t.id), 0)
      const summary = typeof raw.summary === 'string' ? raw.summary : ''
      const summaryOf = summary.length > 0 ? parseRange(raw.summaryOf) : undefined
      this.state = {
        summary,
        ...(summaryOf ? { summaryOf } : {}),
        turns,
        nextTurnId: Math.max(maxId + 1, typeof raw.nextTurnId === 'number' ? raw.nextTurnId : 1),
      }
    }
    this.ids?.atLeast(this.state.nextTurnId)
  }

  get(): HistoryState {
    return this.state
  }

  /**
   * The generation of this history. If two readings are equal, only new turns were added at the end meanwhile and
   * nothing before them was replaced or cleared (checked before swapping in a handoff note written in the
   * background).
   */
  generation(): number {
    return this.changes
  }

  newTurnId(): number {
    if (!this.ids) return this.state.nextTurnId++
    const id = this.ids.next()
    this.state.nextTurnId = id + 1
    return id
  }

  /**
   * A turn has ended: record it in the history. Images the model was shown in it aren't stored but replaced by a
   * placeholder sentence.
   * Images are expensive: left in the history, the same one would be paid for again in every later turn; to look
   * again, it asks for it again.
   */
  appendTurn(turn: Turn): void {
    this.state.turns.push({ ...turn, messages: withoutImages(turn.messages) })
    this.save()
  }

  /**
   * Replaces everything after a compaction. folded: which turns were folded into the summary this time. Merged with
   * what was recorded before, it lets the beginning of the summary state which turns it was made from.
   * When there already was a summary without a recorded range (old data), the merged range has unknownBefore.
   */
  replace(summary: string, turns: Turn[], folded?: SummaryRange): void {
    const before = this.state.summaryOf
    const hadSummary = this.state.summary.trim().length > 0
    let summaryOf: SummaryRange | undefined
    if (summary.trim().length === 0) summaryOf = undefined
    else if (!folded) summaryOf = before
    else if (before) summaryOf = { from: before.from, to: folded.to, turns: before.turns + folded.turns, ...(before.unknownBefore ? { unknownBefore: true } : {}) }
    else summaryOf = { ...folded, ...(hadSummary ? { unknownBefore: true } : {}) }
    this.state = { summary, ...(summaryOf ? { summaryOf } : {}), turns, nextTurnId: this.state.nextTurnId }
    this.changes++
    this.save()
  }

  clear(): void {
    this.state = { summary: '', turns: [], nextTurnId: this.state.nextTurnId }
    this.changes++
    this.save()
  }

  private save(): void {
    writeJsonAtomic(this.file, this.state)
  }
}
