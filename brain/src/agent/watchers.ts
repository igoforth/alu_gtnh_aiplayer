// Read-only brain-side watcher scheduler: subsumes one-shot time reminders and pure predicate polling loops.
// Uses a single setTimeout loop armed to the earliest due time trigger, predicate poll, or expiry.

import type { BridgeApi } from '../bridge/api.ts'
import { BridgeError } from '../bridge/protocol.ts'
import type { Reminder } from '../store/watchers.ts'
import { MAX_WATCHER_ERRORS } from '../store/watchers.ts'
import type { AddWatcherInput, CompareOp, Watcher, WatcherLine, WatcherStore, WatcherTrigger } from '../store/watchers.ts'
import { anyMetaKey, itemKey } from '../tools/format.ts'
import { defined, errorText } from '../util.ts'
import type { AgentEvent } from './events.ts'

export type WatcherFireReason = 'triggered' | 'disabled'

export interface WatcherFireMeta {
  reason: WatcherFireReason
  summary?: string
}

export interface WatcherSchedulerDeps {
  store: WatcherStore
  bridge: BridgeApi
  botName: () => string
  /** True when the bridge TCP/JSON connection to the game server is up. */
  isConnected: () => boolean
  /** Bot online status (false pauses predicate polling without incrementing errors). */
  isBotOnline: () => boolean | undefined
  onFire: (watcher: Watcher, meta: WatcherFireMeta) => void
  log?: (entry: { kind: 'info' | 'error'; text: string }) => void
  now?: () => number
  /** Aggregate global minimum gap between predicate polls across all watchers. Default 1000ms. */
  globalMinPollGapMs?: number
  /** Consecutive genuine hard errors before auto-disabling a watcher. Default 5. */
  maxConsecutiveErrors?: number
}

/** transient: the body could not be asked right now; unknown: it answered, but what is asked for can't be told. */
type EvalResult = { kind: 'true' | 'false' | 'unknown' | 'transient' | 'error'; summary: string }
type PredicateTrigger = Exclude<WatcherTrigger, { kind: 'time' }>
type TriggerOf<K extends PredicateTrigger['kind']> = Extract<PredicateTrigger, { kind: K }>

const MAX_TIMER_MS = 2_000_000_000 // ~23.1 days, safely under setTimeout's 32-bit signed max
const DEFAULT_GLOBAL_MIN_POLL_GAP_MS = 1_000

const OPERATORS: Record<CompareOp, { symbol: string; holds(actual: number, target: number): boolean }> = {
  gte: { symbol: '>=', holds: (actual, target) => actual >= target },
  lte: { symbol: '<=', holds: (actual, target) => actual <= target },
  gt: { symbol: '>', holds: (actual, target) => actual > target },
  lt: { symbol: '<', holds: (actual, target) => actual < target },
}

function posText(pos: { x: number; y: number; z: number; dim?: number }): string {
  return pos.dim !== undefined ? `(${pos.x},${pos.y},${pos.z}) dim ${pos.dim}` : `(${pos.x},${pos.y},${pos.z})`
}

/** Convert a fired watcher into the AgentEvent delivered to the owning line. */
export function watcherEvent(w: Watcher, time: number, meta: WatcherFireMeta = { reason: 'triggered' }): AgentEvent {
  if (w.trigger.kind === 'time' && meta.reason === 'triggered') {
    return { type: 'reminder', time, note: w.note, line: w.line }
  }
  return {
    type: 'watcher',
    time,
    id: w.id,
    note: w.note,
    line: w.line,
    reason: meta.reason,
    ...defined({ summary: meta.summary }),
  }
}

const unknown = (summary: string): EvalResult => ({ kind: 'unknown', summary })
const answer = (matched: boolean, yes: string, no = yes): EvalResult => ({ kind: matched ? 'true' : 'false', summary: matched ? yes : no })

/** Compares a number that was read with the one the watcher waits for; show writes either of them. */
function compared(what: string, actual: number, op: CompareOp, target: number, show: (n: number) => string = String): EvalResult {
  const { symbol, holds } = OPERATORS[op]
  const limit = `${symbol} ${show(target)}`
  return answer(holds(actual, target), `${what} is ${show(actual)} (${limit})`, `${what} is ${show(actual)} (target ${limit})`)
}

/** Nothing was found at a position: the reason, when that is only that its chunk isn't loaded. */
async function unloaded(bridge: BridgeApi, at: Position): Promise<EvalResult | undefined> {
  const block = await bridge.worldBlock(center(at))
  return block.loaded === false ? unknown(`chunk not loaded at ${posText(at)}`) : undefined
}

type Position = PredicateTrigger['at']
const center = ({ x, y, z, dim }: Position) => ({ x, y, z, ...defined({ dim }) })
const isAt = (at: Position) => (thing: { x: number; y: number; z: number }): boolean => thing.x === at.x && thing.y === at.y && thing.z === at.z

/** What a machine's states are read from: the flag, the value it is to have, and how to say each outcome. */
const MACHINE_STATES = {
  idle: { flag: 'active', wanted: false, absentWhenFalse: false, yes: 'machine is idle', no: 'machine is busy', missing: 'machine activity unavailable' },
  busy: { flag: 'active', wanted: true, absentWhenFalse: false, yes: 'machine is busy', no: 'machine is idle', missing: 'machine activity unavailable' },
  unformed: { flag: 'formed', wanted: false, absentWhenFalse: false, yes: 'multiblock is unformed', no: 'multiblock is formed', missing: 'multiblock form state unavailable' },
  switched_off: { flag: 'switchedOff', wanted: true, absentWhenFalse: true, yes: 'machine is switched off', no: 'machine is switched on', missing: 'machine switch state unavailable' },
  powerfail: { flag: 'powerfail', wanted: true, absentWhenFalse: true, yes: 'machine lost power', no: 'machine has no powerfail', missing: 'machine powerfail state unavailable' },
} as const

async function readMachine(bridge: BridgeApi, { at, state, value = 1 }: TriggerOf<'machine'>): Promise<EvalResult> {
  const where = `at ${posText(at)}`
  // BridgeApi enforces radius >= 1 on world.machines, so query radius 1 and match exact coordinates.
  const res = await bridge.worldMachines(center(at), { radius: 1, limit: 20 })
  const machine = (res.machines ?? []).find(isAt(at))
  if (!machine) return (await unloaded(bridge, at)) ?? unknown(`no machine ${where}`)
  if (machine.unreadable === true) return unknown(`machine unreadable ${where}`)
  if (state === 'progress_gte' || state === 'progress_lte') {
    const { progress, maxProgress } = machine
    if (typeof progress !== 'number' || typeof maxProgress !== 'number' || maxProgress <= 0) return unknown(`machine has no active recipe progress ${where}`)
    const share = Math.max(0, Math.min(1, progress / maxProgress))
    return compared('machine progress', share, state === 'progress_gte' ? 'gte' : 'lte', value, (n) => `${Math.round(n * 100)}%`)
  }
  const { flag, wanted, absentWhenFalse, yes, no, missing } = MACHINE_STATES[state]
  const raw = machine[flag]
  // The body omits switchedOff and powerfail when false; a readable machine (active is boolean) is in the non-fault state.
  const now = typeof raw === 'boolean' ? raw : absentWhenFalse && typeof machine.active === 'boolean' ? false : undefined
  const detail = (state === 'switched_off' || state === 'powerfail') && machine.shutdownReason ? ` (${machine.shutdownReason})` : ''
  return typeof now === 'boolean' ? answer(now === wanted, `${yes}${detail} ${where}`, `${no} ${where}`) : unknown(`${missing} ${where}`)
}

async function readItemCount(bridge: BridgeApi, trigger: TriggerOf<'item_count'>): Promise<EvalResult> {
  const { at, ore, id, meta, radius = 0 } = trigger
  const where = `at ${posText(at)}`
  const what = ore ?? (meta !== undefined ? itemKey({ id: id!, meta }) : anyMetaKey(id!))
  const counted = (total: number) => compared(`${what} count`, total, trigger.op, trigger.count)
  if (ore !== undefined || radius > 0) {
    const res = await bridge.worldStock(center(at), { items: [ore !== undefined ? { ore } : { id: id!, ...defined({ meta }) }], radius })
    if ((res.containersLookedInto ?? 0) === 0) {
      const nothing = (await unloaded(bridge, at)) ?? (radius === 0 ? unknown(`no container ${where}`) : undefined)
      if (nothing) return nothing
    }
    return counted(res.items?.[0]?.total ?? 0)
  }
  const { containers = [] } = await bridge.worldContainers(center(at), { radius: 0, offset: 0, limit: 1, kinds: 2000 })
  const container = containers.find(isAt(at)) ?? containers[0]
  if (!container) return (await unloaded(bridge, at)) ?? unknown(`no container ${where}`)
  if (container.kind === 'me_terminal' && container.online === false) return unknown(`ME terminal offline ${where}`)
  const found = (container.items ?? []).filter((item) => item.id === id && (meta === undefined || (item.meta ?? 0) === meta))
  if (found.length === 0 && (container.moreKinds ?? 0) > 0) return unknown(`container listing truncated ${where}`)
  return counted(found.reduce((sum, item) => sum + item.count, 0))
}

async function readFluidLevel(bridge: BridgeApi, { at, fluid, op, mb }: TriggerOf<'fluid_level'>): Promise<EvalResult> {
  const block = await bridge.worldBlock(center(at))
  if (block.loaded === false) return unknown(`chunk not loaded at ${posText(at)}`)
  if (!Array.isArray(block.tanks) || block.tanks.length === 0) return unknown(`no readable fluid tanks at ${posText(at)}`)
  const wanted = fluid?.toLowerCase()
  const tanks = block.tanks.filter((tank) => wanted === undefined || tank.fluid?.toLowerCase() === wanted)
  const amount = tanks.reduce((sum, tank) => sum + (typeof tank.amount === 'number' ? tank.amount : 0), 0)
  return compared(`${fluid ?? 'fluid'} level`, amount, op, mb, (n) => `${n} mB`)
}

async function readPlayerNearby(bridge: BridgeApi, { at, player, radius, present = true }: TriggerOf<'player_nearby'>, botName: string): Promise<EvalResult> {
  const info = await bridge.serverInfo()
  const wanted = player?.toLowerCase()
  const range = `within ${radius} blocks of ${posText(at)}`
  for (const p of info.players ?? []) {
    const name = p.name.toLowerCase()
    if (name === botName.toLowerCase() || (wanted !== undefined ? name !== wanted : p.isBot === true)) continue
    if (at.dim !== undefined && p.dim !== undefined && p.dim !== at.dim) continue
    if (!p.pos || (at.dim !== undefined && p.dim === undefined)) {
      if (wanted !== undefined) return unknown(`position unavailable for player ${p.name}`)
    } else if (Math.hypot(p.pos.x - at.x, p.pos.y - at.y, p.pos.z - at.z) <= radius) return answer(present, `${p.name} is ${range}`)
  }
  return answer(!present, `${player ?? 'a player'} is not ${range}`)
}

function readPredicate(bridge: BridgeApi, trigger: PredicateTrigger, botName: string): Promise<EvalResult> {
  switch (trigger.kind) {
    case 'machine':
      return readMachine(bridge, trigger)
    case 'item_count':
      return readItemCount(bridge, trigger)
    case 'fluid_level':
      return readFluidLevel(bridge, trigger)
    case 'player_nearby':
      return readPlayerNearby(bridge, trigger, botName)
  }
}

async function evaluatePredicate(bridge: BridgeApi, trigger: PredicateTrigger, botName: string): Promise<EvalResult> {
  try {
    return await readPredicate(bridge, trigger, botName)
  } catch (e) {
    if (!(e instanceof BridgeError)) return { kind: 'error', summary: errorText(e) }
    if (e.code === 'not_found') return unknown(e.message)
    return { kind: ['disconnected', 'offline', 'timeout', 'busy'].includes(e.code) ? 'transient' : 'error', summary: `${e.code}: ${e.message}` }
  }
}

/** When a watcher may be polled next. */
const nextPoll = (w: Watcher): number => (w.lastCheckedAt !== undefined ? w.lastCheckedAt + w.intervalMs : 0)

export class WatcherScheduler {
  private readonly deps: WatcherSchedulerDeps
  private readonly store: WatcherStore
  private readonly now: () => number

  private timer: NodeJS.Timeout | undefined
  private started = false
  private polling = false
  private lastGlobalPollAt = 0

  constructor(deps: WatcherSchedulerDeps) {
    this.deps = deps
    this.store = deps.store
    this.now = deps.now ?? Date.now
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

  /** Re-arm immediately when the bridge reconnects or the bot comes back online. */
  notifyOnline(): void {
    this.rearm()
  }

  /** The list or the connection changed: a tick in progress arms the timer itself when it is done. */
  private rearm(): void {
    if (this.started && !this.polling) this.arm()
  }

  /** Compatibility helper matching ReminderAccess.add(). */
  add(dueAt: number, note: string, line?: WatcherLine): Watcher {
    const w = this.store.addTime(dueAt, note, line ?? 'talk', this.now())
    this.rearm()
    return w
  }

  addWatcher(input: AddWatcherInput): { watcher: Watcher; replacedId?: string } {
    const res = this.store.add({ ...input, now: input.now ?? this.now() })
    this.rearm()
    return res
  }

  list(): Watcher[] {
    return this.store.list()
  }

  listReminders(): Reminder[] {
    return this.store.listReminders()
  }

  listActive(line?: WatcherLine): Watcher[] {
    return this.store.listActive(line)
  }

  remove(id: string): boolean {
    const removed = this.store.remove(id)
    if (removed) this.rearm()
    return removed
  }

  removeByLabel(label: string): boolean {
    const removed = this.store.removeByLabel(label)
    if (removed) this.rearm()
    return removed
  }

  private canPoll(): boolean {
    return this.deps.isConnected() && this.deps.isBotOnline() !== false
  }

  /** When the gap between any two polls allows the next one. */
  private globalNext(): number {
    return this.lastGlobalPollAt > 0 ? this.lastGlobalPollAt + (this.deps.globalMinPollGapMs ?? DEFAULT_GLOBAL_MIN_POLL_GAP_MS) : 0
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (!this.started) return

    const canPoll = this.canPoll()
    const enabled = this.store.list().filter((w) => w.enabled)
    const earliest = Math.min(
      ...enabled.flatMap((w) => [
        w.expiresAt ?? Infinity,
        w.trigger.kind === 'time' ? w.trigger.dueAt : canPoll ? Math.max(nextPoll(w), this.globalNext()) : Infinity,
      ]),
    )
    if (earliest === Infinity) return
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, earliest - this.now()))
    this.timer = setTimeout(() => void this.tick(), delay)
    this.timer.unref()
  }

  private async tick(): Promise<void> {
    this.timer = undefined
    if (!this.started || this.polling) return
    this.polling = true
    try {
      const now = this.now()

      // 1. Fire due time watchers first (fire-then-remove crash semantics).
      for (const w of this.store.list()) {
        if (!w.enabled || w.trigger.kind !== 'time') continue
        if (w.trigger.dueAt > now) break
        try {
          this.deps.onFire(w, { reason: 'triggered' })
        } finally {
          this.store.remove(w.id)
        }
      }

      // 2. Disable expired enabled watchers.
      for (const w of this.store.list()) {
        if (!w.enabled || w.expiresAt === undefined) continue
        if (now >= w.expiresAt) {
          this.store.updateRuntime(w.id, { enabled: false })
          this.deps.log?.({ kind: 'info', text: `Watcher ${w.id} expired and was disabled: ${w.note}` })
        }
      }

      // 3. Evaluate at most one eligible predicate watcher per tick to honor the global poll rate cap.
      if (!this.canPoll() || !this.started || now < this.globalNext()) return
      const [candidate] = this.store
        .listActive()
        .filter((w) => now >= nextPoll(w))
        .sort((a, b) => nextPoll(a) - nextPoll(b))
      if (!candidate || candidate.trigger.kind === 'time') return
      this.lastGlobalPollAt = now
      const result = await evaluatePredicate(this.deps.bridge, candidate.trigger, this.deps.botName())
      const checkedAt = this.now()
      this.lastGlobalPollAt = checkedAt

      // Re-fetch in case stop() / remove() / replace() happened while awaiting the bridge.
      const current = this.store.get(candidate.id)
      if (this.started && current?.enabled && current.trigger.kind !== 'time') this.applyResult(current, result, checkedAt)
    } finally {
      this.polling = false
      if (this.started) this.arm()
    }
  }

  private applyResult(w: Watcher, { kind, summary }: EvalResult, now: number): void {
    const record = (state: Partial<Watcher>) => this.store.updateRuntime(w.id, { lastCheckedAt: now, errors: 0, lastError: undefined, ...state })
    // Offline/disconnected/timeout/busy: back off without incrementing errors or dropping matchStreak.
    if (kind === 'transient') {
      this.store.updateRuntime(w.id, { lastCheckedAt: now })
      return
    }
    if (kind === 'error') {
      const errors = (w.errors ?? 0) + 1
      const giveUp = errors >= (this.deps.maxConsecutiveErrors ?? MAX_WATCHER_ERRORS)
      const updated = record({ ...(giveUp ? { enabled: false } : {}), lastState: 'unknown', matchStreak: 0, errors, lastError: summary })
      if (!giveUp) return
      this.deps.log?.({ kind: 'error', text: `Watcher ${w.id} auto-disabled after ${errors} consecutive errors: ${summary}` })
      if (updated) this.deps.onFire(updated, { reason: 'disabled', summary })
      return
    }
    // unknown (unloaded chunk / missing target / unreadable) is not false, nor an error toward auto-disable.
    if (kind !== 'true') {
      record({ lastState: kind, matchStreak: 0 })
      return
    }

    const matchStreak = (w.matchStreak ?? 0) + 1
    const confirmed = matchStreak >= (w.confirmPolls ?? 1)
    const inCooldown = w.cooldownMs !== undefined && w.lastFiredAt !== undefined && now - w.lastFiredAt < w.cooldownMs
    if (w.mode === 'once') {
      if (!confirmed || inCooldown) {
        record({ matchStreak })
        return
      }
      try {
        this.deps.onFire(w, { reason: 'triggered', summary })
      } finally {
        this.store.remove(w.id)
      }
      return
    }

    // Edge mode: fire only on transition into true (lastState !== 'true').
    const rising = w.lastState !== 'true'
    if (rising && !confirmed) {
      // Keep lastState non-true until debounce completes.
      record({ matchStreak })
      return
    }
    // A rising edge while cooling down is swallowed. Persist true state & lastFiredAt BEFORE calling onFire so a crash
    // never re-fires an already-true edge.
    const fires = rising && !inCooldown
    const updated = record({ lastState: 'true', matchStreak: 0, ...(fires ? { lastFiredAt: now } : {}) })
    if (fires) this.deps.onFire(updated ?? w, { reason: 'triggered', summary })
  }
}
