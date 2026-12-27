// A telemetry record: one thing a brain tells the collector (docs/TELEMETRY.md). Every kind travels in the same
// envelope, so a new kind is a new body and nothing else. The collector takes the install from the token, not from
// the record.

import { createHash } from 'node:crypto'

export const RECORD_SCHEMA = 1

/** What a source hands over: the envelope's own fields are added when it is sent. */
export interface RecordDraft {
  /** The same thing always gets the same id, so sending it twice stores it once. */
  id: string
  kind: string
  /** When it happened (ms). */
  time: number
  body: Record<string, unknown>
}

export interface TelemetryRecord extends RecordDraft {
  schema: typeof RECORD_SCHEMA
  bot: string
  version: { brain: string; mod?: string }
}

/** An id from what identifies the thing within one install. */
export function recordId(...parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('\n')).digest('base64url').slice(0, 32)
}
