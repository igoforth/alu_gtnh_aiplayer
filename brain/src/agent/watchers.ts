// Read-only brain-side watcher scheduler: subsumes one-shot time reminders and pure predicate polling loops.
// Uses a single setTimeout loop armed to the earliest due time trigger, predicate poll, or expiry.

import type { BridgeApi } from '../bridge/api.ts'
import { BridgeError } from '../bridge/protocol.ts'
import type { Reminder } from '../store/reminders.ts'
import { MAX_WATCHER_ERRORS } from '../store/watchers.ts'
import type { AddWatcherInput, CompareOp, Watcher, WatcherLine, WatcherStore, WatcherTrigger } from '../store/watchers.ts'
import { errorText } from '../util.ts'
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

type EvalResult =
  | { kind: 'true'; summary: string }
  | { kind: 'false'; summary: string }
  | { kind: 'unknown'; summary: string }
  | { kind: 'transient'; summary: string }
  | { kind: 'error'; message: string }

const MAX_TIMER_MS = 2_000_000_000 // ~23.1 days, safely under setTimeout's 32-bit signed max
const DEFAULT_GLOBAL_MIN_POLL_GAP_MS = 1_000

const OP_SYMBOLS: Record<CompareOp, string> = { gte: '>=', lte: '<=', gt: '>', lt: '<' }

function compare(actual: number, op: CompareOp, target: number): boolean {
  switch (op) {
    case 'gte':
      return actual >= target
    case 'lte':
      return actual <= target
    case 'gt':
      return actual > target
    case 'lt':
      return actual < target
  }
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
    ...(meta.summary !== undefined ? { summary: meta.summary } : {}),
  }
}

async function evaluatePredicate(bridge: BridgeApi, trigger: Exclude<WatcherTrigger, { kind: 'time' }>, botName: string): Promise<EvalResult> {
  try {
    switch (trigger.kind) {
      case 'machine': {
        const { x, y, z, dim } = trigger.at
        const center = { x, y, z, ...(dim !== undefined ? { dim } : {}) }
        // BridgeApi enforces radius >= 1 on world.machines, so query radius 1 and match exact coordinates.
        const res = await bridge.worldMachines(center, { radius: 1, limit: 20 })
        const machine = (res.machines ?? []).find((m) => m.x === x && m.y === y && m.z === z)
        if (!machine) {
          const blk = await bridge.worldBlock(center)
          if (blk.loaded === false) return { kind: 'unknown', summary: `chunk not loaded at ${posText(trigger.at)}` }
          return { kind: 'unknown', summary: `no machine at ${posText(trigger.at)}` }
        }
        if (machine.unreadable === true) {
          return { kind: 'unknown', summary: `machine unreadable at ${posText(trigger.at)}` }
        }
        switch (trigger.state) {
          case 'idle':
            if (typeof machine.active !== 'boolean') return { kind: 'unknown', summary: `machine activity unavailable at ${posText(trigger.at)}` }
            return machine.active === false
              ? { kind: 'true', summary: `machine is idle at ${posText(trigger.at)}` }
              : { kind: 'false', summary: `machine is busy at ${posText(trigger.at)}` }
          case 'busy':
            if (typeof machine.active !== 'boolean') return { kind: 'unknown', summary: `machine activity unavailable at ${posText(trigger.at)}` }
            return machine.active === true
              ? { kind: 'true', summary: `machine is busy at ${posText(trigger.at)}` }
              : { kind: 'false', summary: `machine is idle at ${posText(trigger.at)}` }
          case 'unformed':
            if (typeof machine.formed !== 'boolean') return { kind: 'unknown', summary: `multiblock form state unavailable at ${posText(trigger.at)}` }
            return machine.formed === false
              ? { kind: 'true', summary: `multiblock is unformed at ${posText(trigger.at)}` }
              : { kind: 'false', summary: `multiblock is formed at ${posText(trigger.at)}` }
          case 'switched_off':
            if (typeof machine.switchedOff !== 'boolean') return { kind: 'unknown', summary: `machine switch state unavailable at ${posText(trigger.at)}` }
            return machine.switchedOff === true
              ? { kind: 'true', summary: `machine is switched off at ${posText(trigger.at)}` }
              : { kind: 'false', summary: `machine is switched on at ${posText(trigger.at)}` }
          case 'progress_gte':
          case 'progress_lte': {
            if (typeof machine.progress !== 'number' || typeof machine.maxProgress !== 'number' || machine.maxProgress <= 0) {
              return { kind: 'unknown', summary: `machine has no active recipe progress at ${posText(trigger.at)}` }
            }
            const frac = Math.max(0, Math.min(1, machine.progress / machine.maxProgress))
            const target = trigger.value ?? 1
            const op: CompareOp = trigger.state === 'progress_gte' ? 'gte' : 'lte'
            const pct = Math.round(frac * 100)
            const targetPct = Math.round(target * 100)
            const matched = compare(frac, op, target)
            return matched
              ? { kind: 'true', summary: `machine progress is ${pct}% (${OP_SYMBOLS[op]} ${targetPct}%)` }
              : { kind: 'false', summary: `machine progress is ${pct}% (target ${OP_SYMBOLS[op]} ${targetPct}%)` }
          }
        }
      }

      case 'item_count': {
        const { x, y, z, dim } = trigger.at
        const center = { x, y, z, ...(dim !== undefined ? { dim } : {}) }
        const radius = trigger.radius ?? 0
        const useStock = trigger.ore !== undefined || radius > 0
        if (useStock) {
          const query = trigger.ore !== undefined
            ? { ore: trigger.ore }
            : { id: trigger.id!, ...(trigger.meta !== undefined ? { meta: trigger.meta } : {}) }
          const res = await bridge.worldStock(center, { items: [query], radius })
          if ((res.containersLookedInto ?? 0) === 0) {
            const blk = await bridge.worldBlock(center)
            if (blk.loaded === false) return { kind: 'unknown', summary: `chunk not loaded at ${posText(trigger.at)}` }
            if (radius === 0) return { kind: 'unknown', summary: `no container at ${posText(trigger.at)}` }
          }
          const total = res.items?.[0]?.total ?? 0
          const what = trigger.ore ?? (trigger.meta !== undefined ? `${trigger.id}/${trigger.meta}` : trigger.id!)
          const matched = compare(total, trigger.op, trigger.count)
          return matched
            ? { kind: 'true', summary: `${what} count is ${total} (${OP_SYMBOLS[trigger.op]} ${trigger.count})` }
            : { kind: 'false', summary: `${what} count is ${total} (target ${OP_SYMBOLS[trigger.op]} ${trigger.count})` }
        }
        const res = await bridge.worldContainers(center, { radius: 0, offset: 0, limit: 1, kinds: 2000 })
        const container = (res.containers ?? []).find((c) => c.x === x && c.y === y && c.z === z) ?? res.containers?.[0]
        if (!container) {
          const blk = await bridge.worldBlock(center)
          if (blk.loaded === false) return { kind: 'unknown', summary: `chunk not loaded at ${posText(trigger.at)}` }
          return { kind: 'unknown', summary: `no container at ${posText(trigger.at)}` }
        }
        if (container.kind === 'me_terminal' && container.online === false) {
          return { kind: 'unknown', summary: `ME terminal offline at ${posText(trigger.at)}` }
        }
        let total = 0
        let foundAny = false
        for (const it of container.items ?? []) {
          if (it.id === trigger.id && (trigger.meta === undefined || (it.meta ?? 0) === trigger.meta)) {
            total += it.count
            foundAny = true
          }
        }
        if (!foundAny && (container.moreKinds ?? 0) > 0) {
          return { kind: 'unknown', summary: `container listing truncated at ${posText(trigger.at)}` }
        }
        const what = trigger.meta !== undefined ? `${trigger.id}/${trigger.meta}` : trigger.id!
        const matched = compare(total, trigger.op, trigger.count)
        return matched
          ? { kind: 'true', summary: `${what} count is ${total} (${OP_SYMBOLS[trigger.op]} ${trigger.count})` }
          : { kind: 'false', summary: `${what} count is ${total} (target ${OP_SYMBOLS[trigger.op]} ${trigger.count})` }
      }

      case 'fluid_level': {
        const { x, y, z, dim } = trigger.at
        const blk = await bridge.worldBlock({ x, y, z, ...(dim !== undefined ? { dim } : {}) })
        if (blk.loaded === false) return { kind: 'unknown', summary: `chunk not loaded at ${posText(trigger.at)}` }
        if (!Array.isArray(blk.tanks) || blk.tanks.length === 0) {
          return { kind: 'unknown', summary: `no readable fluid tanks at ${posText(trigger.at)}` }
        }
        const wanted = trigger.fluid?.toLowerCase()
        let amount = 0
        for (const tank of blk.tanks) {
          if (wanted !== undefined && tank.fluid?.toLowerCase() !== wanted) continue
          if (typeof tank.amount === 'number') amount += tank.amount
        }
        const what = trigger.fluid ?? 'fluid'
        const matched = compare(amount, trigger.op, trigger.mb)
        return matched
          ? { kind: 'true', summary: `${what} level is ${amount} mB (${OP_SYMBOLS[trigger.op]} ${trigger.mb} mB)` }
          : { kind: 'false', summary: `${what} level is ${amount} mB (target ${OP_SYMBOLS[trigger.op]} ${trigger.mb} mB)` }
      }

      case 'player_nearby': {
        const info = await bridge.serverInfo()
        const me = botName.toLowerCase()
        const targetPlayer = trigger.player?.toLowerCase()
        const players = (info.players ?? []).filter((p) => {
          const lower = p.name.toLowerCase()
          if (lower === me) return false
          if (targetPlayer !== undefined) return lower === targetPlayer
          return p.isBot !== true
        })
        let foundName: string | undefined
        for (const p of players) {
          if (trigger.at.dim !== undefined && p.dim !== undefined && p.dim !== trigger.at.dim) continue
          if (!p.pos || (trigger.at.dim !== undefined && p.dim === undefined)) {
            if (targetPlayer !== undefined) {
              return { kind: 'unknown', summary: `position unavailable for player ${p.name}` }
            }
            continue
          }
          const dx = p.pos.x - trigger.at.x
          const dy = p.pos.y - trigger.at.y
          const dz = p.pos.z - trigger.at.z
          if (Math.hypot(dx, dy, dz) <= trigger.radius) {
            foundName = p.name
            break
          }
        }
        const wantPresent = trigger.present ?? true
        const matched = wantPresent ? foundName !== undefined : foundName === undefined
        const who = trigger.player ?? 'a player'
        if (foundName !== undefined) {
          return { kind: matched ? 'true' : 'false', summary: `${foundName} is within ${trigger.radius} blocks of ${posText(trigger.at)}` }
        }
        return { kind: matched ? 'true' : 'false', summary: `${who} is not within ${trigger.radius} blocks of ${posText(trigger.at)}` }
      }
    }
  } catch (e) {
    if (e instanceof BridgeError) {
      if (e.code === 'disconnected' || e.code === 'offline' || e.code === 'timeout' || e.code === 'busy') {
        return { kind: 'transient', summary: `${e.code}: ${e.message}` }
      }
      if (e.code === 'not_found') {
        return { kind: 'unknown', summary: e.message }
      }
      return { kind: 'error', message: `${e.code}: ${e.message}` }
    }
    return { kind: 'error', message: errorText(e) }
  }
}

export class WatcherScheduler {
  private readonly store: WatcherStore
  private readonly bridge: BridgeApi
  private readonly botName: () => string
  private readonly isConnected: () => boolean
  private readonly isBotOnline: () => boolean | undefined
  private readonly onFire: (watcher: Watcher, meta: WatcherFireMeta) => void
  private readonly log: ((entry: { kind: 'info' | 'error'; text: string }) => void) | undefined
  private readonly now: () => number
  private readonly globalMinPollGapMs: number
  private readonly maxConsecutiveErrors: number

  private timer: NodeJS.Timeout | undefined
  private started = false
  private polling = false
  private lastGlobalPollAt = 0

  constructor(deps: WatcherSchedulerDeps) {
    this.store = deps.store
    this.bridge = deps.bridge
    this.botName = deps.botName
    this.isConnected = deps.isConnected
    this.isBotOnline = deps.isBotOnline
    this.onFire = deps.onFire
    this.log = deps.log
    this.now = deps.now ?? Date.now
    this.globalMinPollGapMs = deps.globalMinPollGapMs ?? DEFAULT_GLOBAL_MIN_POLL_GAP_MS
    this.maxConsecutiveErrors = deps.maxConsecutiveErrors ?? MAX_WATCHER_ERRORS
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
    if (this.started && !this.polling) this.arm()
  }

  /** Compatibility helper matching ReminderAccess.add(). */
  add(dueAt: number, note: string, line?: WatcherLine): Watcher {
    const w = this.store.addTime(dueAt, note, line ?? 'talk', this.now())
    if (this.started && !this.polling) this.arm()
    return w
  }

  addWatcher(input: AddWatcherInput): { watcher: Watcher; replacedId?: string } {
    const res = this.store.add({ ...input, now: input.now ?? this.now() })
    if (this.started && !this.polling) this.arm()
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
    if (removed && this.started && !this.polling) this.arm()
    return removed
  }

  removeByLabel(label: string): boolean {
    const removed = this.store.removeByLabel(label)
    if (removed && this.started && !this.polling) this.arm()
    return removed
  }

  private canPoll(): boolean {
    return this.isConnected() && this.isBotOnline() !== false
  }

  private arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (!this.started) return

    const now = this.now()
    let earliest: number | undefined
    const consider = (at: number) => {
      if (earliest === undefined || at < earliest) earliest = at
    }

    const canPoll = this.canPoll()
    const globalNext = this.lastGlobalPollAt > 0 ? this.lastGlobalPollAt + this.globalMinPollGapMs : 0

    for (const w of this.store.list()) {
      if (!w.enabled) continue
      if (w.expiresAt !== undefined) consider(w.expiresAt)
      if (w.trigger.kind === 'time') {
        consider(w.trigger.dueAt)
      } else if (canPoll) {
        const ownNext = w.lastCheckedAt !== undefined ? w.lastCheckedAt + w.intervalMs : 0
        consider(Math.max(ownNext, globalNext))
      }
    }

    if (earliest === undefined) return
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, earliest - now))
    this.timer = setTimeout(() => void this.tick(), delay)
    this.timer.unref()
  }

  private async tick(): Promise<void> {
    this.timer = undefined
    if (!this.started || this.polling) return
    this.polling = true
    try {
      const now = this.now()

      // 1. Fire due time watchers first (fire-then-remove crash semantics matching ReminderScheduler).
      for (const w of this.store.list()) {
        if (!w.enabled || w.trigger.kind !== 'time') continue
        if (w.trigger.dueAt > now) break
        try {
          this.onFire(w, { reason: 'triggered' })
        } finally {
          this.store.remove(w.id)
        }
      }

      // 2. Disable expired enabled watchers.
      for (const w of this.store.list()) {
        if (!w.enabled || w.expiresAt === undefined) continue
        if (now >= w.expiresAt) {
          this.store.updateRuntime(w.id, { enabled: false })
          this.log?.({ kind: 'info', text: `Watcher ${w.id} expired and was disabled: ${w.note}` })
        }
      }

      // 3. Evaluate at most one eligible predicate watcher per tick to honor the global poll rate cap.
      if (this.canPoll() && this.started) {
        const globalNext = this.lastGlobalPollAt > 0 ? this.lastGlobalPollAt + this.globalMinPollGapMs : 0
        if (now >= globalNext) {
          const candidate = this.store
            .listActive()
            .map((w) => ({ w, dueAt: w.lastCheckedAt !== undefined ? w.lastCheckedAt + w.intervalMs : 0 }))
            .filter((entry) => now >= entry.dueAt)
            .sort((a, b) => a.dueAt - b.dueAt)[0]?.w

          if (candidate && candidate.trigger.kind !== 'time') {
            this.lastGlobalPollAt = now
            const result = await evaluatePredicate(this.bridge, candidate.trigger, this.botName())
            const checkedAt = this.now()
            this.lastGlobalPollAt = checkedAt

            // Re-fetch in case stop() / remove() / replace() happened while awaiting the bridge.
            const current = this.store.get(candidate.id)
            if (this.started && current && current.enabled && current.trigger.kind !== 'time') {
              this.applyResult(current, result, checkedAt)
            }
          }
        }
      }
    } finally {
      this.polling = false
      if (this.started) this.arm()
    }
  }

  private applyResult(w: Watcher, result: EvalResult, now: number): void {
    switch (result.kind) {
      case 'transient': {
        // Offline/disconnected/timeout/busy: back off without incrementing errors or dropping matchStreak.
        this.store.updateRuntime(w.id, { lastCheckedAt: now })
        return
      }
      case 'unknown': {
        // Unloaded chunk / missing target / unreadable: unknown, not false, not an error toward auto-disable.
        this.store.updateRuntime(w.id, {
          lastCheckedAt: now,
          lastState: 'unknown',
          matchStreak: 0,
          errors: 0,
          lastError: undefined,
        })
        return
      }
      case 'false': {
        this.store.updateRuntime(w.id, {
          lastCheckedAt: now,
          lastState: 'false',
          matchStreak: 0,
          errors: 0,
          lastError: undefined,
        })
        return
      }
      case 'error': {
        const errors = (w.errors ?? 0) + 1
        if (errors >= this.maxConsecutiveErrors) {
          const updated = this.store.updateRuntime(w.id, {
            enabled: false,
            lastCheckedAt: now,
            lastState: 'unknown',
            matchStreak: 0,
            errors,
            lastError: result.message,
          })
          this.log?.({ kind: 'error', text: `Watcher ${w.id} auto-disabled after ${errors} consecutive errors: ${result.message}` })
          if (updated) this.onFire(updated, { reason: 'disabled', summary: result.message })
        } else {
          this.store.updateRuntime(w.id, {
            lastCheckedAt: now,
            lastState: 'unknown',
            matchStreak: 0,
            errors,
            lastError: result.message,
          })
        }
        return
      }
      case 'true': {
        const streak = (w.matchStreak ?? 0) + 1
        const confirm = w.confirmPolls ?? 1
        const inCooldown = w.cooldownMs !== undefined && w.lastFiredAt !== undefined && now - w.lastFiredAt < w.cooldownMs

        if (w.mode === 'once') {
          if (streak >= confirm && !inCooldown) {
            try {
              this.onFire(w, { reason: 'triggered', summary: result.summary })
            } finally {
              this.store.remove(w.id)
            }
          } else {
            this.store.updateRuntime(w.id, {
              lastCheckedAt: now,
              matchStreak: streak,
              errors: 0,
              lastError: undefined,
            })
          }
          return
        }

        // Edge mode: fire only on transition into true (lastState !== 'true').
        if (w.lastState === 'true') {
          this.store.updateRuntime(w.id, {
            lastCheckedAt: now,
            lastState: 'true',
            matchStreak: 0,
            errors: 0,
            lastError: undefined,
          })
          return
        }
        if (streak < confirm) {
          // Keep lastState non-true until debounce completes.
          this.store.updateRuntime(w.id, {
            lastCheckedAt: now,
            matchStreak: streak,
            errors: 0,
            lastError: undefined,
          })
          return
        }
        if (inCooldown) {
          // Swallow rising edge while cooling down.
          this.store.updateRuntime(w.id, {
            lastCheckedAt: now,
            lastState: 'true',
            matchStreak: 0,
            errors: 0,
            lastError: undefined,
          })
          return
        }
        // Persist true state & lastFiredAt BEFORE calling onFire so a crash never re-fires an already-true edge.
        const updated = this.store.updateRuntime(w.id, {
          lastCheckedAt: now,
          lastState: 'true',
          lastFiredAt: now,
          matchStreak: 0,
          errors: 0,
          lastError: undefined,
        })
        this.onFire(updated ?? w, { reason: 'triggered', summary: result.summary })
      }
    }
  }
}
