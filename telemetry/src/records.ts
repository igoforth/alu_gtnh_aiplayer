// Reading what a brain sent: newline-delimited JSON, one record a line (docs/TELEMETRY.md). Everything in it comes
// from a machine we do not run, so each record is checked on its own (schemas.ts) and a bad one costs only itself.

import { fromTheFuture, reasonOf, record } from './schemas.ts'

export const LIMITS = {
  /** The request body as sent (compressed). */
  bodyBytes: 8 * 1024 * 1024,
  /** The same after decompression. */
  inflatedBytes: 32 * 1024 * 1024,
  recordsPerBatch: 2000,
  /** One record's line. */
  recordBytes: 1024 * 1024,
} as const

export interface StoredRecord {
  id: string
  kind: string
  time: number
  bot: string
  brain: string
  mod: string | null
  schema: number
  body: Record<string, unknown>
}

export interface Rejected {
  id: string
  reason: string
}

/** The id of a line that was refused, when it has one that can be said back. */
function idOf(raw: unknown): string {
  const id = raw !== null && typeof raw === 'object' ? (raw as { id?: unknown }).id : undefined
  return typeof id === 'string' && /^[A-Za-z0-9_-]{8,64}$/.test(id) ? id : ''
}

/** One line into a record, or why not. */
export function readRecord(line: string, now: number): StoredRecord | Rejected {
  if (Buffer.byteLength(line) > LIMITS.recordBytes) return { id: '', reason: `longer than ${LIMITS.recordBytes} bytes` }
  let raw: unknown
  try {
    raw = JSON.parse(line)
  } catch {
    return { id: '', reason: 'not JSON' }
  }
  const read = record.safeParse(raw)
  if (!read.success) return { id: idOf(raw), reason: reasonOf(read.error) }
  const r = read.data
  if (fromTheFuture(r.time, now)) return { id: r.id, reason: 'time: later than now' }
  return { id: r.id, kind: r.kind, time: r.time, bot: r.bot, brain: r.version.brain, mod: r.version.mod ?? null, schema: r.schema, body: r.body }
}

/** A batch into records and rejections. Throws TooMany when it has more lines than a batch may. */
export function readBatch(text: string, now: number): { records: StoredRecord[]; rejected: Rejected[] } {
  const lines = text.split('\n').filter((l) => l.trim().length > 0)
  if (lines.length > LIMITS.recordsPerBatch) throw new TooMany()
  const records: StoredRecord[] = []
  const rejected: Rejected[] = []
  const seen = new Set<string>()
  for (const line of lines) {
    const r = readRecord(line, now)
    if ('reason' in r) rejected.push(r)
    else if (!seen.has(r.id)) {
      seen.add(r.id)
      records.push(r)
    }
  }
  return { records, rejected }
}

export class TooMany extends Error {}
