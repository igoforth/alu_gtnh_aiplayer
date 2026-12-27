// Where records are kept. The server only knows this interface; Postgres is behind it (postgres-store.ts), and the
// tests put a store in memory there.

import { createHash } from 'node:crypto'
import type { StoredRecord } from './records.ts'

/** What is kept of a token. */
export const hashToken = (token: string): Buffer => createHash('sha256').update(token).digest()

export interface Install {
  id: string
  label: string
}

export interface Store {
  /** The install a token (by its SHA-256) belongs to; undefined for an unknown or disabled one. */
  installOf(tokenHash: Buffer): Promise<Install | undefined>
  /** Keeps the records it does not have yet. Returns how many were new. */
  add(install: string, records: readonly StoredRecord[]): Promise<number>
  /** Throws when the store can't be reached. */
  ping(): Promise<void>
}
