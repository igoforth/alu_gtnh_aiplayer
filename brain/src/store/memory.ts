// Memory: lasting notes the model reads and writes through tools (key → text). Places (names and purposes of homes)
// are recorded here too.

import path from 'node:path'
import { needed, number, record, string, withDefault } from '../fields.ts'
import { readJson, writeJsonAtomic } from './files.ts'
import { dateText } from '../time-zone.ts'
import { isRecord } from '../util.ts'

export interface MemoryNote {
  key: string
  text: string
  updatedAt: number
}

/** The line for one note in the prompt. */
export interface MemoryLine {
  key: string
  line: string
}

export const MEMORY_KEY_MAX = 64
export const MEMORY_TEXT_MAX = 1000

const readNote = record({ text: needed(string), updatedAt: withDefault(number, 0) })

export class MemoryStore {
  private readonly file: string
  private readonly getMaxChars: () => number
  private notes = new Map<string, Omit<MemoryNote, 'key'>>()

  constructor(dataDir: string, getMaxChars: () => number) {
    this.file = path.join(dataDir, 'memory.json')
    this.getMaxChars = getMaxChars
    const raw = readJson(this.file)
    if (isRecord(raw) && isRecord(raw.notes)) {
      for (const [key, value] of Object.entries(raw.notes)) {
        const note = readNote(value)
        if (note) this.notes.set(key, note)
      }
    }
  }

  list(): MemoryNote[] {
    return [...this.notes].map(([key, note]) => ({ key, ...note })).sort((a, b) => a.key.localeCompare(b.key))
  }

  get(key: string): MemoryNote | undefined {
    const v = this.notes.get(key)
    return v ? { key, ...v } : undefined
  }

  totalChars(): number {
    return this.notes.entries().reduce((sum, [key, note]) => sum + key.length + note.text.length, 0)
  }

  /**
   * Writes a note. Throws an Error when the key or text is invalid or the total length would exceed the limit, with a
   * message that can be given to the model or people directly.
   */
  set(key: string, text: string, now: number = Date.now()): void {
    const k = key.trim()
    const t = text.trim()
    if (k.length === 0 || k.length > MEMORY_KEY_MAX) throw new Error(`key must be 1-${MEMORY_KEY_MAX} characters`)
    if (/[\r\n]/.test(k)) throw new Error('key must be a single line')
    if (t.length === 0) throw new Error('text is empty; use forget to delete a note')
    if (t.length > MEMORY_TEXT_MAX) throw new Error(`text is too long (${t.length} > ${MEMORY_TEXT_MAX} characters)`)
    const old = this.notes.get(k)
    const total = this.totalChars() - (old ? k.length + old.text.length : 0) + k.length + t.length
    const max = this.getMaxChars()
    if (total > max) {
      throw new Error(`memory is full (${total} > ${max} characters); forget or shorten other notes first`)
    }
    this.notes.set(k, { text: t, updatedAt: now })
    this.save()
  }

  delete(key: string): boolean {
    const existed = this.notes.delete(key.trim())
    if (existed) this.save()
    return existed
  }

  /**
   * The entries to put into the prompt, one line each, with the date each was last written (left out when no time was
   * recorded).
   */
  lines(): MemoryLine[] {
    return this.list().map((n) => ({ key: n.key, line: `- ${n.key}${n.updatedAt > 0 ? ` (${dateText(n.updatedAt)})` : ''}: ${n.text.replace(/\s*\n\s*/g, ' / ')}` }))
  }

  private save(): void {
    writeJsonAtomic(this.file, { notes: Object.fromEntries(this.list().map(({ key, ...note }) => [key, note])) })
  }
}
