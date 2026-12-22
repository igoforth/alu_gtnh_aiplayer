// Reminders on disk. agent/reminders.ts triggers them when they come due.

import path from 'node:path'
import { readJson, writeJsonAtomic } from './files.ts'
import { isRecord } from '../util.ts'

export interface Reminder {
  id: string
  dueAt: number
  note: string
  createdAt: number
  /**
   * Which line set it: that is the one woken when it comes due. Those without this field were set by the talk line
   * (left from before both lines could set them).
   */
  line?: 'talk' | 'work'
}

export const MAX_REMINDERS = 50

export class ReminderStore {
  private readonly file: string
  private items: Reminder[] = []
  private nextId = 1

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'reminders.json')
    const raw = readJson(this.file)
    if (isRecord(raw) && Array.isArray(raw.reminders)) {
      for (const r of raw.reminders) {
        if (isRecord(r) && typeof r.id === 'string' && typeof r.dueAt === 'number' && typeof r.note === 'string') {
          this.items.push({
            id: r.id,
            dueAt: r.dueAt,
            note: r.note,
            createdAt: typeof r.createdAt === 'number' ? r.createdAt : 0,
            ...(r.line === 'work' || r.line === 'talk' ? { line: r.line } : {}),
          })
        }
      }
      if (typeof raw.nextId === 'number') this.nextId = raw.nextId
    }
  }

  list(): Reminder[] {
    return [...this.items].sort((a, b) => a.dueAt - b.dueAt)
  }

  add(dueAt: number, note: string, now: number = Date.now(), line?: 'talk' | 'work'): Reminder {
    if (this.items.length >= MAX_REMINDERS) throw new Error(`too many pending reminders (max ${MAX_REMINDERS})`)
    const reminder: Reminder = { id: `r${this.nextId++}`, dueAt, note, createdAt: now, ...(line !== undefined ? { line } : {}) }
    this.items.push(reminder)
    this.save()
    return reminder
  }

  remove(id: string): boolean {
    const before = this.items.length
    this.items = this.items.filter((r) => r.id !== id)
    if (this.items.length !== before) {
      this.save()
      return true
    }
    return false
  }

  private save(): void {
    writeJsonAtomic(this.file, { nextId: this.nextId, reminders: this.list() })
  }
}
