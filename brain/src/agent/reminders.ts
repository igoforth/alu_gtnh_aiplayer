// Timing of reminders: hands a reminder to the agent when it comes due. The reminders themselves are in
// ReminderStore, so a process restart loses none; those already due at a restart fire at once.

import type { Reminder, ReminderStore } from '../store/reminders.ts'
import type { AgentEvent } from './events.ts'

/**
 * Turns a due reminder into an event for the agent: it goes to the line that set it (with no line recorded, the talk
 * line set it).
 */
export function reminderEvent(r: Reminder, time: number): AgentEvent {
  return { type: 'reminder', time, note: r.note, ...(r.line !== undefined ? { line: r.line } : {}) }
}

const MAX_TIMER_MS = 2_000_000_000 // setTimeout is limited to about 24.8 days

export class ReminderScheduler {
  private readonly store: ReminderStore
  private readonly fire: (reminder: Reminder) => void
  private readonly now: () => number
  private timer: NodeJS.Timeout | undefined
  private started = false

  constructor(store: ReminderStore, fire: (reminder: Reminder) => void, now: () => number = Date.now) {
    this.store = store
    this.fire = fire
    this.now = now
  }

  start(): void {
    this.started = true
    this.arm()
  }

  stop(): void {
    this.started = false
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  add(dueAt: number, note: string, line?: 'talk' | 'work'): Reminder {
    const r = this.store.add(dueAt, note, this.now(), line)
    if (this.started) this.arm()
    return r
  }

  list(): Reminder[] {
    return this.store.list()
  }

  remove(id: string): boolean {
    const removed = this.store.remove(id)
    if (removed && this.started) this.arm()
    return removed
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const next = this.store.list()[0]
    if (!next) return
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, next.dueAt - this.now()))
    this.timer = setTimeout(() => this.tick(), delay)
    this.timer.unref()
  }

  private tick(): void {
    this.timer = undefined
    const now = this.now()
    for (const r of this.store.list()) {
      if (r.dueAt > now) break
      // Hand it over before deleting it: after a crash in between, it fires once more following the restart instead
      // of being lost.
      try {
        this.fire(r)
      } finally {
        this.store.remove(r.id)
      }
    }
    if (this.started) this.arm()
  }
}
