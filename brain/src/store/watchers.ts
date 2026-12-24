// Watchers (timed reminders included) on disk. agent/watchers.ts does the scheduling and evaluation.

import fs from 'node:fs'
import path from 'node:path'
import { boolean, finite, ifGiven, needed, oneOf, record, string, text, wholeFrom, withDefault, words } from '../fields.ts'
import { isRecord } from '../util.ts'
import { readNumbered, writeJsonAtomic } from './files.ts'

export type WatcherLine = 'talk' | 'work'
export type WatcherMode = 'once' | 'edge'
export type WatcherState = 'true' | 'false' | 'unknown'
export type CompareOp = 'gte' | 'lte' | 'gt' | 'lt'

export interface WatcherPos {
  x: number
  y: number
  z: number
  dim?: number
}

export type MachineWatchState = 'idle' | 'busy' | 'unformed' | 'switched_off' | 'progress_gte' | 'progress_lte'

/** A watcher that waits for a time, as the panel and the tools list it. */
export interface Reminder {
  id: string
  dueAt: number
  note: string
  createdAt: number
  /** Which line set it: that is the one woken when it comes due. */
  line?: 'talk' | 'work'
}

export type WatcherTrigger =
  | { kind: 'time'; dueAt: number }
  | { kind: 'machine'; at: WatcherPos; state: MachineWatchState; value?: number }
  | { kind: 'item_count'; at: WatcherPos; radius?: number; id?: string; meta?: number; ore?: string; op: CompareOp; count: number }
  | { kind: 'fluid_level'; at: WatcherPos; fluid?: string; op: CompareOp; mb: number }
  | { kind: 'player_nearby'; at: WatcherPos; radius: number; player?: string; present?: boolean }

export interface Watcher {
  id: string
  line: WatcherLine
  note: string
  /** Optional dedupe/replace key. Adding a watcher with an existing label replaces it. */
  label?: string
  mode: WatcherMode
  trigger: WatcherTrigger
  /** Polling interval for predicate triggers (ms). Ignored for kind: 'time'. */
  intervalMs: number
  /** Minimum gap between consecutive fires of this watcher (ms). */
  cooldownMs?: number
  /** Consecutive matching polls required before firing (debounce). Default 1. */
  confirmPolls?: number
  /** Epoch ms after which an enabled watcher automatically expires and disables. */
  expiresAt?: number
  enabled: boolean
  // Runtime state (persisted so restarts preserve edge state and error counts).
  lastState?: WatcherState
  matchStreak?: number
  lastFiredAt?: number
  lastCheckedAt?: number
  errors?: number
  lastError?: string
  createdAt: number
}

export interface AddWatcherInput {
  line: WatcherLine
  note: string
  label?: string
  mode?: WatcherMode
  trigger: WatcherTrigger
  intervalMs?: number
  cooldownMs?: number
  confirmPolls?: number
  expiresAt?: number
  now?: number
}

export type WatcherRuntimePatch = Partial<
  Pick<Watcher, 'enabled' | 'lastState' | 'matchStreak' | 'lastFiredAt' | 'lastCheckedAt' | 'errors' | 'lastError'>
>

export const MAX_WATCHERS = 50
export const WATCHER_NOTE_MAX_CHARS = 300
export const WATCHER_LABEL_MAX_CHARS = 64
export const DEFAULT_POLL_INTERVAL_MS = 30_000
export const MIN_POLL_INTERVAL_MS = 10_000
export const MAX_POLL_INTERVAL_MS = 86_400_000
export const MAX_CONFIRM_POLLS = 10
export const MAX_WATCHER_ERRORS = 5

const whole = wholeFrom(-Infinity)
const within = (min: number, max: number) => (raw: unknown): number | undefined => (typeof raw === 'number' && raw >= min && raw <= max ? raw : undefined)

const readPos: (raw: unknown) => WatcherPos | undefined = record({ x: needed(whole), y: needed(whole), z: needed(whole), dim: ifGiven(whole) })
const op = needed(oneOf('gte', 'lte', 'gt', 'lt'))
const count = needed(wholeFrom(0))
const reach = within(0, 256)

/** What each kind of trigger is made of. A trigger that is not whole is no trigger. */
const TRIGGERS: { [K in WatcherTrigger['kind']]: (raw: unknown) => Extract<WatcherTrigger, { kind: K }> | undefined } = {
  time: record({ kind: needed(oneOf('time')), dueAt: needed(finite) }),
  machine: (raw) =>
    record({ kind: needed(oneOf('machine')), at: needed(readPos), state: needed(oneOf('idle', 'busy', 'unformed', 'switched_off')) })(raw) ??
    record({ kind: needed(oneOf('machine')), at: needed(readPos), state: needed(oneOf('progress_gte', 'progress_lte')), value: needed(within(0, 1)) })(raw),
  item_count: (raw) => {
    const trigger = record({ kind: needed(oneOf('item_count')), at: needed(readPos), op, count, radius: ifGiven(reach), id: words(), meta: ifGiven(wholeFrom(0)), ore: words() })(raw)
    return trigger?.id || trigger?.ore ? trigger : undefined
  },
  fluid_level: record({ kind: needed(oneOf('fluid_level')), at: needed(readPos), op, mb: count, fluid: words() }),
  player_nearby: record({ kind: needed(oneOf('player_nearby')), at: needed(readPos), radius: needed(reach), player: words(), present: boolean }),
}

function parseTrigger(raw: unknown): WatcherTrigger | undefined {
  return isRecord(raw) && typeof raw.kind === 'string' && Object.hasOwn(TRIGGERS, raw.kind) ? TRIGGERS[raw.kind as WatcherTrigger['kind']](raw) : undefined
}

const readSaved = record({
  id: needed(string),
  line: needed(oneOf('talk', 'work')),
  note: needed(string),
  label: words(),
  mode: (raw): WatcherMode => (raw === 'edge' ? 'edge' : 'once'),
  trigger: needed(parseTrigger),
  intervalMs: (raw) => Math.min(MAX_POLL_INTERVAL_MS, Math.max(1, Math.round(finite(raw) ?? DEFAULT_POLL_INTERVAL_MS))),
  cooldownMs: (raw) => (finite(raw) !== undefined && (raw as number) >= 0 ? Math.round(raw as number) : undefined),
  confirmPolls: (raw) => (wholeFrom(1)(raw) ? Math.min(MAX_CONFIRM_POLLS, raw as number) : undefined),
  expiresAt: finite,
  enabled: (raw) => raw !== false,
  lastState: oneOf('true', 'false', 'unknown'),
  matchStreak: wholeFrom(0),
  lastFiredAt: finite,
  lastCheckedAt: finite,
  errors: wholeFrom(0),
  lastError: text,
  createdAt: withDefault(finite, 0),
})

function parseWatcher(raw: unknown): Watcher | undefined {
  const watcher = readSaved(raw)
  return watcher?.trigger.kind === 'time' ? { ...watcher, mode: 'once' } : watcher
}

/** A reminder from before there were watchers; one without a line was set by the talk line. */
const readReminder = record({ id: needed(string), dueAt: needed(finite), note: needed(string), line: withDefault(oneOf('talk', 'work'), 'talk'), createdAt: withDefault(finite, 0) })

function parseReminder(raw: unknown): Watcher | undefined {
  const reminder = readReminder(raw)
  if (!reminder) return undefined
  const { dueAt, ...rest } = reminder
  return { ...rest, mode: 'once', trigger: { kind: 'time', dueAt }, intervalMs: DEFAULT_POLL_INTERVAL_MS, enabled: true }
}

export class WatcherStore {
  private readonly file: string
  private readonly minIntervalMs: number
  private items: Watcher[] = []
  private nextId = 1

  constructor(dataDir: string, opts: { minIntervalMs?: number } = {}) {
    this.file = path.join(dataDir, 'watchers.json')
    this.minIntervalMs = opts.minIntervalMs ?? MIN_POLL_INTERVAL_MS

    // Seamless migration from reminders.json without deleting it.
    const saved = fs.existsSync(this.file)
      ? readNumbered(this.file, 'watchers', parseWatcher)
      : readNumbered(path.join(dataDir, 'reminders.json'), 'reminders', parseReminder)
    this.items = saved.items
    // nextId never collides with existing or migrated ids.
    this.nextId = Math.max(wholeFrom(1)(saved.nextId) ?? 1, ...this.items.map((w) => Number(/^[rw](\d+)$/.exec(w.id)?.[1] ?? 0) + 1))
  }

  /** All watchers: time watchers first (soonest dueAt), then predicate watchers (oldest createdAt). */
  list(): Watcher[] {
    return [...this.items].sort((a, b) => {
      const at = a.trigger.kind === 'time' ? 0 : 1
      const bt = b.trigger.kind === 'time' ? 0 : 1
      if (at !== bt) return at - bt
      if (a.trigger.kind === 'time' && b.trigger.kind === 'time') return a.trigger.dueAt - b.trigger.dueAt
      return a.createdAt - b.createdAt
    })
  }

  /** Enabled time watchers formatted as Reminder objects for backwards compatibility. */
  listReminders(): Reminder[] {
    return this.items
      .filter((w): w is Watcher & { trigger: { kind: 'time'; dueAt: number } } => w.enabled && w.trigger.kind === 'time')
      .sort((a, b) => a.trigger.dueAt - b.trigger.dueAt)
      .map((w) => ({ id: w.id, dueAt: w.trigger.dueAt, note: w.note, createdAt: w.createdAt, line: w.line }))
  }

  /** Enabled non-time predicate watchers, optionally filtered by owning line. */
  listActive(line?: WatcherLine): Watcher[] {
    return this.items
      .filter((w) => w.enabled && w.trigger.kind !== 'time' && (line === undefined || w.line === line))
      .sort((a, b) => a.createdAt - b.createdAt)
  }

  get(id: string): Watcher | undefined {
    return this.items.find((w) => w.id === id)
  }

  addTime(dueAt: number, note: string, line: WatcherLine = 'talk', now: number = Date.now()): Watcher {
    return this.add({ line, note, mode: 'once', trigger: { kind: 'time', dueAt }, now }).watcher
  }

  add(input: AddWatcherInput): { watcher: Watcher; replacedId?: string } {
    const note = input.note.trim()
    if (note.length === 0) throw new Error('watcher note must not be empty')
    if (note.length > WATCHER_NOTE_MAX_CHARS) throw new Error(`watcher note is too long (max ${WATCHER_NOTE_MAX_CHARS} characters)`)

    const label = input.label !== undefined ? input.label.trim() : undefined
    if (label !== undefined && label.length === 0) throw new Error('watcher label must not be empty')
    if (label !== undefined && label.length > WATCHER_LABEL_MAX_CHARS) throw new Error(`watcher label is too long (max ${WATCHER_LABEL_MAX_CHARS} characters)`)

    const trigger = parseTrigger(input.trigger)
    if (!trigger) throw new Error('invalid watcher trigger')

    const mode: WatcherMode = input.mode ?? 'once'
    if (trigger.kind === 'time' && mode !== 'once') throw new Error('time watchers must use mode "once"')

    const intervalMs =
      trigger.kind === 'time'
        ? DEFAULT_POLL_INTERVAL_MS
        : Math.min(MAX_POLL_INTERVAL_MS, Math.max(this.minIntervalMs, Math.round(input.intervalMs ?? DEFAULT_POLL_INTERVAL_MS)))

    const confirmPolls = input.confirmPolls !== undefined ? Math.round(input.confirmPolls) : undefined
    if (confirmPolls !== undefined && (confirmPolls < 1 || confirmPolls > MAX_CONFIRM_POLLS)) {
      throw new Error(`confirmPolls must be between 1 and ${MAX_CONFIRM_POLLS}`)
    }

    const cooldownMs = input.cooldownMs !== undefined ? Math.round(input.cooldownMs) : undefined
    if (cooldownMs !== undefined && (!Number.isFinite(cooldownMs) || cooldownMs < 0)) {
      throw new Error('cooldownMs must be >= 0')
    }

    if (input.expiresAt !== undefined && finite(input.expiresAt) === undefined) {
      throw new Error('expiresAt must be a finite timestamp')
    }

    let replacedId: string | undefined
    if (label !== undefined) {
      const idx = this.items.findIndex((w) => w.label === label)
      if (idx >= 0) {
        replacedId = this.items[idx]!.id
        this.items.splice(idx, 1)
      }
    }

    if (this.items.length >= MAX_WATCHERS) {
      throw new Error(`too many active watchers (max ${MAX_WATCHERS})`)
    }

    const prefix = trigger.kind === 'time' ? 'r' : 'w'
    const watcher: Watcher = {
      id: `${prefix}${this.nextId++}`,
      line: input.line,
      note,
      ...(label !== undefined ? { label } : {}),
      mode,
      trigger,
      intervalMs,
      ...(cooldownMs !== undefined ? { cooldownMs } : {}),
      ...(confirmPolls !== undefined && confirmPolls > 1 ? { confirmPolls } : {}),
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      enabled: true,
      createdAt: input.now ?? Date.now(),
    }
    this.items.push(watcher)
    this.save()
    return { watcher, ...(replacedId !== undefined ? { replacedId } : {}) }
  }

  remove(id: string): boolean {
    return this.drop((w) => w.id === id)
  }

  removeByLabel(label: string): boolean {
    const key = label.trim()
    return key.length > 0 && this.drop((w) => w.label === key)
  }

  private drop(which: (w: Watcher) => boolean): boolean {
    const kept = this.items.filter((w) => !which(w))
    if (kept.length === this.items.length) return false
    this.items = kept
    this.save()
    return true
  }

  updateRuntime(id: string, patch: WatcherRuntimePatch): Watcher | undefined {
    const item = this.items.find((w) => w.id === id)
    if (!item) return undefined
    let changed = false
    for (const key of Object.keys(patch) as (keyof WatcherRuntimePatch)[]) {
      const value = patch[key]
      if (value === undefined) {
        if (key in item) {
          delete item[key]
          changed = true
        }
      } else if (item[key] !== value) {
        ;(item as unknown as Record<string, unknown>)[key] = value
        changed = true
      }
    }
    if (changed) this.save()
    return item
  }

  private save(): void {
    writeJsonAtomic(this.file, { nextId: this.nextId, watchers: this.list() })
  }
}
