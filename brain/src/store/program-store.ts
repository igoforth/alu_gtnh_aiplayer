// What the programs the model writes keep from one run to the next (store.get / set / delete / keys in a program,
// docs/SCRIPTS.md). A program starts from nothing each time; this is where one leaves what a later one needs: a
// large lookup to go through over several runs, how far a routine got before the brain restarted.
// One file in the data directory, program-store.json. Values are JSON text exactly as the program handed them over.

import path from 'node:path'
import { isRecord } from '../util.ts'
import { readJson, writeFileAtomic } from './files.ts'

export const PROGRAM_STORE_FILE = 'program-store.json'
export const PROGRAM_STORE_MAX_KEYS = 100
export const PROGRAM_STORE_KEY_MAX_CHARS = 80
export const PROGRAM_STORE_VALUE_MAX_CHARS = 200_000
export const PROGRAM_STORE_MAX_CHARS = 2_000_000

/** Why something couldn't be kept (for the model, English). */
export class ProgramStoreError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProgramStoreError'
  }
}

interface Kept {
  /** The value as JSON text. */
  value: string
  savedAt: number
}

export interface KeptSummary {
  key: string
  chars: number
  savedAt: number
}

export class ProgramStore {
  private readonly file: string
  private readonly now: () => number
  private kept: Map<string, Kept> | undefined

  constructor(dataDir: string, now: () => number = Date.now) {
    this.file = path.join(dataDir, PROGRAM_STORE_FILE)
    this.now = now
  }

  private all(): Map<string, Kept> {
    if (this.kept) return this.kept
    const kept = new Map<string, Kept>()
    const raw = readJson(this.file)
    if (isRecord(raw) && isRecord(raw.values)) {
      for (const [key, entry] of Object.entries(raw.values)) {
        if (isRecord(entry) && typeof entry.value === 'string' && typeof entry.savedAt === 'number') kept.set(key, { value: entry.value, savedAt: entry.savedAt })
      }
    }
    this.kept = kept
    return kept
  }

  private write(): void {
    writeFileAtomic(this.file, `${JSON.stringify({ values: Object.fromEntries(this.all()) })}\n`)
  }

  /** The JSON text kept under this name; undefined when there is none. */
  get(key: string): string | undefined {
    return this.all().get(key)?.value
  }

  /** Keeps JSON text under a name. Throws ProgramStoreError, saying which limit and what is kept now, when it doesn't fit. */
  set(key: string, value: string): void {
    const kept = this.all()
    if (key.length === 0 || key.length > PROGRAM_STORE_KEY_MAX_CHARS) throw new ProgramStoreError(`store.set: a name is 1 to ${PROGRAM_STORE_KEY_MAX_CHARS} characters, and this one has ${key.length}`)
    if (value.length > PROGRAM_STORE_VALUE_MAX_CHARS) {
      throw new ProgramStoreError(`store.set(${JSON.stringify(key)}): the value is ${value.length} characters as JSON, and one value holds at most ${PROGRAM_STORE_VALUE_MAX_CHARS}. Keep the fields you need, or split it over several names`)
    }
    if (!kept.has(key) && kept.size >= PROGRAM_STORE_MAX_KEYS) {
      throw new ProgramStoreError(`store.set(${JSON.stringify(key)}): ${kept.size} names are kept already, which is the most. Delete some with store.delete(name); store.keys() lists them`)
    }
    const others = [...kept].reduce((n, [k, entry]) => (k === key ? n : n + entry.value.length), 0)
    if (others + value.length > PROGRAM_STORE_MAX_CHARS) {
      throw new ProgramStoreError(`store.set(${JSON.stringify(key)}): with this value of ${value.length} characters the store would hold ${others + value.length}, and it holds at most ${PROGRAM_STORE_MAX_CHARS}. Delete what is no longer needed with store.delete(name); store.keys() lists what is kept and how large each is`)
    }
    kept.set(key, { value, savedAt: this.now() })
    this.write()
  }

  /** Forgets a name. Returns whether there was something under it. */
  delete(key: string): boolean {
    const had = this.all().delete(key)
    if (had) this.write()
    return had
  }

  /** What is kept, oldest first. */
  keys(): KeptSummary[] {
    return [...this.all()].map(([key, entry]) => ({ key, chars: entry.value.length, savedAt: entry.savedAt })).sort((a, b) => a.savedAt - b.savedAt)
  }
}
