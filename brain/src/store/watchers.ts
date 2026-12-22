// Watchers (timed reminders included) on disk. agent/watchers.ts does the scheduling and evaluation.

import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from '../util.ts'
import { readJson, writeJsonAtomic } from './files.ts'
import type { Reminder } from './reminders.ts'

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

const COMPARE_OPS = new Set<string>(['gte', 'lte', 'gt', 'lt'])
const MACHINE_STATES = new Set<string>(['idle', 'busy', 'unformed', 'switched_off', 'progress_gte', 'progress_lte'])

function isFiniteNum(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

function isFiniteInt(v: unknown): v is number {
  return isFiniteNum(v) && Number.isInteger(v)
}

function parsePos(raw: unknown): WatcherPos | undefined {
  if (!isRecord(raw) || !isFiniteInt(raw.x) || !isFiniteInt(raw.y) || !isFiniteInt(raw.z)) return undefined
  if (raw.dim !== undefined && !isFiniteInt(raw.dim)) return undefined
  return { x: raw.x, y: raw.y, z: raw.z, ...(raw.dim !== undefined ? { dim: raw.dim } : {}) }
}

function parseTrigger(raw: unknown): WatcherTrigger | undefined {
  if (!isRecord(raw) || typeof raw.kind !== 'string') return undefined
  switch (raw.kind) {
    case 'time':
      return isFiniteNum(raw.dueAt) ? { kind: 'time', dueAt: raw.dueAt } : undefined
    case 'machine': {
      const at = parsePos(raw.at)
      if (!at || typeof raw.state !== 'string' || !MACHINE_STATES.has(raw.state)) return undefined
      const state = raw.state as MachineWatchState
      if (state === 'progress_gte' || state === 'progress_lte') {
        if (!isFiniteNum(raw.value) || raw.value < 0 || raw.value > 1) return undefined
        return { kind: 'machine', at, state, value: raw.value }
      }
      return { kind: 'machine', at, state }
    }
    case 'item_count': {
      const at = parsePos(raw.at)
      if (!at || typeof raw.op !== 'string' || !COMPARE_OPS.has(raw.op) || !isFiniteInt(raw.count) || raw.count < 0) return undefined
      const hasId = typeof raw.id === 'string' && raw.id.trim().length > 0
      const hasOre = typeof raw.ore === 'string' && raw.ore.trim().length > 0
      if (!hasId && !hasOre) return undefined
      if (raw.radius !== undefined && (!isFiniteNum(raw.radius) || raw.radius < 0 || raw.radius > 256)) return undefined
      if (raw.meta !== undefined && (!isFiniteInt(raw.meta) || raw.meta < 0)) return undefined
      return {
        kind: 'item_count',
        at,
        op: raw.op as CompareOp,
        count: raw.count,
        ...(raw.radius !== undefined ? { radius: raw.radius } : {}),
        ...(hasId ? { id: (raw.id as string).trim() } : {}),
        ...(raw.meta !== undefined ? { meta: raw.meta } : {}),
        ...(hasOre ? { ore: (raw.ore as string).trim() } : {}),
      }
    }
    case 'fluid_level': {
      const at = parsePos(raw.at)
      if (!at || typeof raw.op !== 'string' || !COMPARE_OPS.has(raw.op) || !isFiniteInt(raw.mb) || raw.mb < 0) return undefined
      const fluid = typeof raw.fluid === 'string' && raw.fluid.trim().length > 0 ? raw.fluid.trim() : undefined
      return { kind: 'fluid_level', at, op: raw.op as CompareOp, mb: raw.mb, ...(fluid !== undefined ? { fluid } : {}) }
    }
    case 'player_nearby': {
      const at = parsePos(raw.at)
      if (!at || !isFiniteNum(raw.radius) || raw.radius < 0 || raw.radius > 256) return undefined
      const player = typeof raw.player === 'string' && raw.player.trim().length > 0 ? raw.player.trim() : undefined
      const present = typeof raw.present === 'boolean' ? raw.present : undefined
      return { kind: 'player_nearby', at, radius: raw.radius, ...(player !== undefined ? { player } : {}), ...(present !== undefined ? { present } : {}) }
    }
    default:
      return undefined
  }
}

function numericSuffix(id: string): number {
  const m = /^[rw](\d+)$/.exec(id)
  return m ? Number(m[1]) : 0
}

function parseWatcher(raw: unknown): Watcher | undefined {
  if (!isRecord(raw) || typeof raw.id !== 'string' || typeof raw.note !== 'string') return undefined
  if (raw.line !== 'talk' && raw.line !== 'work') return undefined
  const trigger = parseTrigger(raw.trigger)
  if (!trigger) return undefined
  const mode: WatcherMode = raw.mode === 'edge' && trigger.kind !== 'time' ? 'edge' : 'once'
  const intervalMs = isFiniteNum(raw.intervalMs) ? Math.min(MAX_POLL_INTERVAL_MS, Math.max(1, Math.round(raw.intervalMs))) : DEFAULT_POLL_INTERVAL_MS
  const lastState: WatcherState | undefined = raw.lastState === 'true' || raw.lastState === 'false' || raw.lastState === 'unknown' ? raw.lastState : undefined
  return {
    id: raw.id,
    line: raw.line,
    note: raw.note,
    ...(typeof raw.label === 'string' && raw.label.trim().length > 0 ? { label: raw.label.trim() } : {}),
    mode,
    trigger,
    intervalMs,
    ...(isFiniteNum(raw.cooldownMs) && raw.cooldownMs >= 0 ? { cooldownMs: Math.round(raw.cooldownMs) } : {}),
    ...(isFiniteInt(raw.confirmPolls) && raw.confirmPolls >= 1 ? { confirmPolls: Math.min(MAX_CONFIRM_POLLS, raw.confirmPolls) } : {}),
    ...(isFiniteNum(raw.expiresAt) ? { expiresAt: raw.expiresAt } : {}),
    enabled: raw.enabled !== false,
    ...(lastState !== undefined ? { lastState } : {}),
    ...(isFiniteInt(raw.matchStreak) && raw.matchStreak >= 0 ? { matchStreak: raw.matchStreak } : {}),
    ...(isFiniteNum(raw.lastFiredAt) ? { lastFiredAt: raw.lastFiredAt } : {}),
    ...(isFiniteNum(raw.lastCheckedAt) ? { lastCheckedAt: raw.lastCheckedAt } : {}),
    ...(isFiniteInt(raw.errors) && raw.errors >= 0 ? { errors: raw.errors } : {}),
    ...(typeof raw.lastError === 'string' && raw.lastError.length > 0 ? { lastError: raw.lastError } : {}),
    createdAt: isFiniteNum(raw.createdAt) ? raw.createdAt : 0,
  }
}

export class WatcherStore {
  private readonly file: string
  private readonly minIntervalMs: number
  private items: Watcher[] = []
  private nextId = 1

  constructor(dataDir: string, opts: { minIntervalMs?: number } = {}) {
    this.file = path.join(dataDir, 'watchers.json')
    this.minIntervalMs = opts.minIntervalMs ?? MIN_POLL_INTERVAL_MS

    if (fs.existsSync(this.file)) {
      const raw = readJson(this.file)
      if (isRecord(raw) && Array.isArray(raw.watchers)) {
        for (const w of raw.watchers) {
          const parsed = parseWatcher(w)
          if (parsed) this.items.push(parsed)
        }
        if (isFiniteInt(raw.nextId) && raw.nextId >= 1) this.nextId = raw.nextId
      }
    } else {
      // Seamless migration from reminders.json without deleting it.
      const legacyFile = path.join(dataDir, 'reminders.json')
      const raw = readJson(legacyFile)
      if (isRecord(raw) && Array.isArray(raw.reminders)) {
        for (const r of raw.reminders) {
          if (isRecord(r) && typeof r.id === 'string' && isFiniteNum(r.dueAt) && typeof r.note === 'string') {
            this.items.push({
              id: r.id,
              line: r.line === 'work' ? 'work' : 'talk',
              note: r.note,
              mode: 'once',
              trigger: { kind: 'time', dueAt: r.dueAt },
              intervalMs: DEFAULT_POLL_INTERVAL_MS,
              enabled: true,
              createdAt: isFiniteNum(r.createdAt) ? r.createdAt : 0,
            })
          }
        }
        if (isFiniteInt(raw.nextId) && raw.nextId >= 1) this.nextId = raw.nextId
      }
    }

    // Ensure nextId never collides with existing or migrated ids.
    for (const item of this.items) {
      const n = numericSuffix(item.id)
      if (n >= this.nextId) this.nextId = n + 1
    }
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

  findByLabel(label: string): Watcher | undefined {
    const key = label.trim()
    if (key.length === 0) return undefined
    return this.items.find((w) => w.label === key)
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

    if (input.expiresAt !== undefined && !isFiniteNum(input.expiresAt)) {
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
    const before = this.items.length
    this.items = this.items.filter((w) => w.id !== id)
    if (this.items.length !== before) {
      this.save()
      return true
    }
    return false
  }

  removeByLabel(label: string): boolean {
    const key = label.trim()
    if (key.length === 0) return false
    const before = this.items.length
    this.items = this.items.filter((w) => w.label !== key)
    if (this.items.length !== before) {
      this.save()
      return true
    }
    return false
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
