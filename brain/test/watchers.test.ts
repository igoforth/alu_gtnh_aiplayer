import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { buildSnapshot } from '../src/agent/context.ts'
import { describeEvent } from '../src/agent/events.ts'
import { VOLLEY_MAX, lineOf } from '../src/agent/lines.ts'
import { DEFAULT_WAKE_TUNING, decideWake } from '../src/agent/wake.ts'
import type { WakePolicy, WakeState } from '../src/agent/wake.ts'
import { WatcherScheduler, watcherEvent } from '../src/agent/watchers.ts'
import type { WatcherFireMeta } from '../src/agent/watchers.ts'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import { ActivityLog } from '../src/store/activity-log.ts'
import { ConfigStore } from '../src/store/config.ts'
import { FeedbackStore } from '../src/store/feedback.ts'
import { HistoryStore } from '../src/store/history.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { UsageStore } from '../src/store/usage.ts'
import { MAX_WATCHERS, WatcherStore } from '../src/store/watchers.ts'
import type { Watcher } from '../src/store/watchers.ts'
import { PanelServer } from '../src/panel/server.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { PictureStore } from '../src/store/pictures.ts'
import { otherLine, runTool } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/index.ts'
import { watch } from '../src/tools/watchers.ts'
import { DEFAULT_MANUALS_DIR, FakeGame, makeAgent, reply } from './agent-harness.ts'
import { sleep, tmpDir, waitFor } from './helpers.ts'

const NOW = 1_800_000_000_000
const PANEL_FIXTURE = path.join(import.meta.dirname, 'fixtures', 'panel-export')

function makeWakePolicy(): WakePolicy {
  return {
    botName: 'Alu',
    aliases: [],
    owners: [],
    mode: 'mention',
    conversationWindowMs: 60_000,
    ...DEFAULT_WAKE_TUNING,
  }
}

function makeWakeState(): WakeState {
  return { now: NOW, lastExchange: new Map(), lastHurtWake: 0, canceledBySelf: false, failureStreak: 0, botOnline: true }
}

describe('WatcherStore', () => {
  it('persists watchers atomically across reloads with mode 600', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const store = new WatcherStore(tmp.dir, { minIntervalMs: 10 })
    const { watcher } = store.add({
      line: 'work',
      note: 'EBF finished',
      label: 'ebf',
      mode: 'edge',
      trigger: { kind: 'machine', at: { x: 10, y: 64, z: 20, dim: 0 }, state: 'idle' },
      intervalMs: 15_000,
      cooldownMs: 60_000,
      confirmPolls: 2,
      expiresAt: NOW + 3_600_000,
      now: NOW,
    })
    assert.match(watcher.id, /^w\d+$/)
    const file = path.join(tmp.dir, 'watchers.json')
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)

    const reloaded = new WatcherStore(tmp.dir, { minIntervalMs: 10 })
    assert.deepEqual(reloaded.list(), [watcher])
  })

  it('migrates reminders.json seamlessly without deleting it or colliding IDs', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const [r1, r2, r3] = [
      { id: 'r1', dueAt: NOW + 60_000, note: 'Talk reminder', createdAt: NOW, line: 'talk' },
      { id: 'r2', dueAt: NOW + 120_000, note: 'Work reminder', createdAt: NOW, line: 'work' },
      { id: 'r3', dueAt: NOW + 180_000, note: 'Legacy no line', createdAt: NOW },
    ]
    const legacyFile = path.join(tmp.dir, 'reminders.json')
    fs.writeFileSync(legacyFile, JSON.stringify({ nextId: 4, reminders: [r1, r2, r3] }))
    assert.equal(fs.existsSync(path.join(tmp.dir, 'watchers.json')), false)

    const store = new WatcherStore(tmp.dir)
    assert.equal(fs.existsSync(legacyFile), true)
    const reminders = store.listReminders()
    assert.deepEqual(
      reminders.map((r) => [r.id, r.note, r.line, r.dueAt, r.createdAt]),
      [
        [r1.id, 'Talk reminder', 'talk', NOW + 60_000, NOW],
        [r2.id, 'Work reminder', 'work', NOW + 120_000, NOW],
        [r3.id, 'Legacy no line', 'talk', NOW + 180_000, NOW],
      ],
    )
    // Adding a new watcher must not collide with migrated IDs (r1..r3).
    const added = store.addTime(NOW + 240_000, 'New reminder', 'work', NOW)
    assert.equal(added.id, 'r4')

    // Once watchers.json exists, reminders.json must NOT be re-migrated.
    store.remove(r1.id)
    const reloaded = new WatcherStore(tmp.dir)
    assert.equal(reloaded.get(r1.id), undefined)
    assert.ok(reloaded.get(r2.id))
  })

  it('enforces MAX_WATCHERS cap and supports label dedupe/replace even at capacity', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const store = new WatcherStore(tmp.dir, { minIntervalMs: 10 })
    for (let i = 0; i < MAX_WATCHERS; i++) {
      store.add({
        line: 'work',
        note: `w${i}`,
        ...(i === 0 ? { label: 'replaceable' } : {}),
        trigger: { kind: 'time', dueAt: NOW + i * 1000 },
        now: NOW,
      })
    }
    assert.throws(() => {
      store.add({ line: 'work', note: 'overflow', trigger: { kind: 'time', dueAt: NOW + 999_999 }, now: NOW })
    }, /too many active watchers/)

    // Replacing an existing label succeeds even when at MAX_WATCHERS.
    const replaced = store.add({
      line: 'talk',
      note: 'replaced note',
      label: 'replaceable',
      trigger: { kind: 'time', dueAt: NOW + 50_000 },
      now: NOW,
    })
    assert.ok(replaced.replacedId)
    assert.equal(store.list().length, MAX_WATCHERS)
    assert.equal(store.list().find((w) => w.label === 'replaceable')?.note, 'replaced note')
    assert.equal(store.list().find((w) => w.label === 'replaceable')?.line, 'talk')
  })

  it('validates invalid notes, modes, and triggers', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const store = new WatcherStore(tmp.dir)
    assert.throws(() => store.add({ line: 'talk', note: '   ', trigger: { kind: 'time', dueAt: NOW } }), /empty/)
    assert.throws(() => store.add({ line: 'talk', note: 'x'.repeat(301), trigger: { kind: 'time', dueAt: NOW } }), /too long/)
    assert.throws(() => store.add({ line: 'talk', note: 'bad mode', mode: 'edge', trigger: { kind: 'time', dueAt: NOW } }), /mode "once"/)
    assert.throws(() => store.add({ line: 'work', note: 'missing value', trigger: { kind: 'machine', at: { x: 0, y: 64, z: 0 }, state: 'progress_gte' } }), /invalid watcher trigger/)
  })
})

describe('WatcherScheduler', () => {
  function setupScheduler(t: { onTestFinished(fn: () => void | Promise<void>): void }, opts: { globalMinPollGapMs?: number; maxConsecutiveErrors?: number; realClock?: boolean } = {}) {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const game = new FakeGame()
    const bridge = new BridgeApi(game)
    const store = new WatcherStore(tmp.dir, { minIntervalMs: 15 })
    const fired: { watcher: Watcher; meta: WatcherFireMeta }[] = []
    const logs: { kind: 'info' | 'error'; text: string }[] = []
    let now = NOW
    const conn = { connected: true, online: true as boolean | undefined }
    const scheduler = new WatcherScheduler({
      store,
      bridge,
      botName: () => 'Alu',
      isConnected: () => conn.connected,
      isBotOnline: () => conn.online,
      onFire: (watcher, meta) => fired.push({ watcher, meta }),
      log: (entry) => logs.push(entry),
      now: opts.realClock ? () => Date.now() : () => now,
      globalMinPollGapMs: opts.globalMinPollGapMs ?? 0,
      maxConsecutiveErrors: opts.maxConsecutiveErrors ?? 3,
    })
    t.onTestFinished(() => scheduler.stop())
    return { tmp, game, bridge, store, fired, logs, conn, scheduler, setNow: (v: number) => { now = v }, getNow: () => now }
  }

  it('fires time triggers once and removes them (including overdue on restart)', async (t) => {
    const s = setupScheduler(t)
    s.store.addTime(NOW - 500, 'Overdue reminder', 'work', NOW - 1000)
    s.store.addTime(NOW + 60_000, 'Future reminder', 'talk', NOW)
    s.scheduler.start()
    await waitFor('overdue fired', () => s.fired.length === 1)
    assert.equal(s.fired[0]!.watcher.note, 'Overdue reminder')
    assert.deepEqual(watcherEvent(s.fired[0]!.watcher, NOW, s.fired[0]!.meta), { type: 'reminder', time: NOW, note: 'Overdue reminder', line: 'work' })
    assert.deepEqual(s.store.listReminders().map((r) => r.note), ['Future reminder'])
  })

  it('evaluates machine predicate (idle, busy, progress_gte, unformed, switched_off) and removes once-watchers on fire', async (t) => {
    const s = setupScheduler(t)
    let active = true
    let progress = 40
    s.game.handlers['world.machines'] = () => ({
      machines: [{ x: 1, y: 64, z: 2, active, progress, maxProgress: 100, formed: true, switchedOff: false }],
    })
    s.scheduler.addWatcher({
      line: 'work',
      note: 'Machine done',
      mode: 'once',
      trigger: { kind: 'machine', at: { x: 1, y: 64, z: 2 }, state: 'idle' },
      intervalMs: 20,
    })
    s.scheduler.start()
    await sleep(60)
    assert.equal(s.fired.length, 0)
    assert.equal(s.store.listActive()[0]?.lastState, 'false')

    active = false
    progress = 100
    s.setNow(NOW + 50)
    await waitFor('machine idle fired', () => s.fired.length === 1)
    assert.equal(s.fired[0]!.meta.reason, 'triggered')
    assert.match(s.fired[0]!.meta.summary ?? '', /idle/)
    assert.equal(s.store.listActive().length, 0)
  })

  it('handles edge mode with confirmPolls debounce, cooldownMs, and restart persistence', async (t) => {
    const s = setupScheduler(t)
    let count = 10
    s.game.handlers['world.containers'] = () => ({
      containers: [{ x: 5, y: 64, z: 5, id: 'minecraft:chest', items: [{ id: 'minecraft:iron_ingot', meta: 0, count }] }],
    })
    const { watcher } = s.scheduler.addWatcher({
      line: 'work',
      note: 'Iron stocked',
      mode: 'edge',
      confirmPolls: 2,
      cooldownMs: 200,
      trigger: { kind: 'item_count', at: { x: 5, y: 64, z: 5 }, id: 'minecraft:iron_ingot', meta: 0, op: 'gte', count: 64 },
      intervalMs: 20,
    })
    s.scheduler.start()
    // 1st true poll: streak 1 < 2 -> must NOT fire
    count = 64
    await waitFor('streak 1 recorded', () => s.store.get(watcher.id)?.matchStreak === 1)
    assert.equal(s.fired.length, 0)

    // 2nd true poll: streak 2 >= 2 -> fires!
    s.setNow(NOW + 25)
    await waitFor('edge fired after confirmPolls', () => s.fired.length === 1)
    assert.equal(s.store.get(watcher.id)?.lastState, 'true')
    assert.equal(s.store.get(watcher.id)?.matchStreak, 0)

    // Restart with new WatcherStore/WatcherScheduler while condition stays true: must NOT re-fire!
    s.scheduler.stop()
    const firedAfterRestart: Watcher[] = []
    const restarted = new WatcherScheduler({
      store: new WatcherStore(s.tmp.dir, { minIntervalMs: 15 }),
      bridge: s.bridge,
      botName: () => 'Alu',
      isConnected: () => true,
      isBotOnline: () => true,
      onFire: (w) => firedAfterRestart.push(w),
      now: s.getNow,
      globalMinPollGapMs: 0,
    })
    t.onTestFinished(() => restarted.stop())
    s.setNow(NOW + 500)
    restarted.start()
    await waitFor('polled after restart', () => (new WatcherStore(s.tmp.dir, { minIntervalMs: 15 }).get(watcher.id)?.lastCheckedAt ?? 0) >= NOW + 500)
    assert.equal(firedAfterRestart.length, 0)
  })

  it('evaluates fluid_level and player_nearby predicates', async (t) => {
    const s = setupScheduler(t)
    s.game.handlers['world.block'] = () => ({
      x: 2, y: 64, z: 3, id: 'gregtech:gt.blockmachines', loaded: true,
      tanks: [{ fluid: 'water', amount: 4000, capacity: 8000 }],
    })
    s.game.handlers['server.info'] = () => ({
      players: [
        { name: 'Alu', dim: 0, pos: { x: 0, y: 64, z: 0 }, isBot: true },
        { name: 'Steve', dim: 0, pos: { x: 5, y: 64, z: 0 }, isBot: false },
      ],
    })
    s.scheduler.addWatcher({
      line: 'work',
      note: 'Water tank ready',
      trigger: { kind: 'fluid_level', at: { x: 2, y: 64, z: 3 }, fluid: 'water', op: 'gte', mb: 4000 },
      intervalMs: 20,
    })
    s.scheduler.addWatcher({
      line: 'talk',
      note: 'Steve arrived',
      trigger: { kind: 'player_nearby', at: { x: 0, y: 64, z: 0, dim: 0 }, radius: 10, player: 'Steve', present: true },
      intervalMs: 20,
    })
    s.scheduler.start()
    await waitFor('both predicates fired', () => s.fired.length === 2)
    assert.deepEqual(s.fired.map((f) => f.watcher.note).sort(), ['Steve arrived', 'Water tank ready'])
  })

  it('pauses predicate polls when disconnected or bot offline without incrementing errors', async (t) => {
    const s = setupScheduler(t)
    let calls = 0
    s.game.handlers['world.block'] = () => {
      calls++
      return { x: 0, y: 64, z: 0, tanks: [{ fluid: 'water', amount: 0 }] }
    }
    const { watcher } = s.scheduler.addWatcher({
      line: 'work',
      note: 'Check tank',
      trigger: { kind: 'fluid_level', at: { x: 0, y: 64, z: 0 }, op: 'gte', mb: 1000 },
      intervalMs: 20,
    })
    s.conn.connected = false
    s.scheduler.start()
    await sleep(60)
    assert.equal(calls, 0)
    assert.equal(s.store.get(watcher.id)?.errors ?? 0, 0)

    s.conn.connected = true
    s.conn.online = false
    s.scheduler.notifyOnline()
    await sleep(60)
    assert.equal(calls, 0)
    assert.equal(s.store.get(watcher.id)?.errors ?? 0, 0)

    s.conn.online = true
    s.scheduler.notifyOnline()
    await waitFor('poll resumed when online', () => calls >= 1)
  })

  it('treats unloaded chunks and transient BridgeErrors as unknown/backoff, NOT hard errors', async (t) => {
    const s = setupScheduler(t, { maxConsecutiveErrors: 2 })
    s.game.handlers['world.machines'] = () => ({ machines: [] })
    s.game.handlers['world.block'] = () => ({ x: 9, y: 64, z: 9, loaded: false })
    const { watcher } = s.scheduler.addWatcher({
      line: 'work',
      note: 'Unloaded machine',
      trigger: { kind: 'machine', at: { x: 9, y: 64, z: 9 }, state: 'idle' },
      intervalMs: 20,
    })
    s.scheduler.start()
    await waitFor('polled unloaded chunk', () => s.store.get(watcher.id)?.lastState === 'unknown')
    assert.equal(s.store.get(watcher.id)?.enabled, true)
    assert.equal(s.store.get(watcher.id)?.errors ?? 0, 0)
    assert.equal(s.fired.length, 0)

    // Transient timeout must not increment errors either.
    s.game.handlers['world.machines'] = () => {
      throw new BridgeError('timeout', 'server lagged')
    }
    s.setNow(NOW + 100)
    await waitFor('retried after timeout', () => (s.store.get(watcher.id)?.lastCheckedAt ?? 0) >= NOW + 100)
    assert.equal(s.store.get(watcher.id)?.enabled, true)
    assert.equal(s.store.get(watcher.id)?.errors ?? 0, 0)
    assert.equal(s.fired.length, 0)
  })

  it('auto-disables watcher after N consecutive genuine hard errors and emits disabled notice', async (t) => {
    const s = setupScheduler(t, { maxConsecutiveErrors: 2 })
    s.game.handlers['world.block'] = () => {
      throw new BridgeError('bad_request', 'invalid coords')
    }
    const { watcher } = s.scheduler.addWatcher({
      line: 'work',
      note: 'Broken target',
      trigger: { kind: 'fluid_level', at: { x: 1, y: 64, z: 1 }, op: 'gte', mb: 100 },
      intervalMs: 20,
    })
    s.scheduler.start()
    await waitFor('1st error recorded', () => s.store.get(watcher.id)?.errors === 1)
    assert.equal(s.store.get(watcher.id)?.enabled, true)
    assert.equal(s.fired.length, 0)

    s.setNow(NOW + 50)
    await waitFor('auto-disabled after 2nd error', () => s.fired.length === 1)
    const after = s.store.get(watcher.id)
    assert.equal(after?.enabled, false)
    assert.equal(after?.errors, 2)
    assert.match(after?.lastError ?? '', /bad_request/)
    assert.equal(s.fired[0]!.meta.reason, 'disabled')
    const ev = watcherEvent(s.fired[0]!.watcher, NOW + 50, s.fired[0]!.meta)
    assert.equal(ev.type, 'watcher')
    assert.equal(lineOf(ev), 'work')
    assert.match(describeEvent(ev), /bad_request/)
  })

  it('expires watchers at expiresAt without firing', async (t) => {
    const s = setupScheduler(t)
    const { watcher } = s.scheduler.addWatcher({
      line: 'work',
      note: 'Temporary watch',
      trigger: { kind: 'fluid_level', at: { x: 0, y: 64, z: 0 }, op: 'gte', mb: 100 },
      intervalMs: 60_000,
      expiresAt: NOW + 30,
    })
    s.scheduler.start()
    s.setNow(NOW + 50)
    await waitFor('watcher expired', () => s.store.get(watcher.id)?.enabled === false)
    assert.equal(s.fired.length, 0)
  })

  it('enforces global poll rate cap across multiple watchers', async (t) => {
    const s = setupScheduler(t, { globalMinPollGapMs: 80, realClock: true })
    const timestamps: number[] = []
    s.game.handlers['world.block'] = () => {
      timestamps.push(Date.now())
      return { x: 0, y: 64, z: 0, tanks: [{ fluid: 'water', amount: 0 }] }
    }
    s.scheduler.addWatcher({ line: 'work', note: 'A', trigger: { kind: 'fluid_level', at: { x: 0, y: 64, z: 0 }, op: 'gte', mb: 1000 }, intervalMs: 20 })
    s.scheduler.addWatcher({ line: 'work', note: 'B', trigger: { kind: 'fluid_level', at: { x: 0, y: 64, z: 0 }, op: 'gte', mb: 1000 }, intervalMs: 20 })
    s.scheduler.start()
    await waitFor('two polls happened', () => timestamps.length >= 2)
    assert.ok(timestamps[1]! - timestamps[0]! >= 60, `gap was only ${timestamps[1]! - timestamps[0]!}ms`)
  })
})

describe('Events, Wake, Routing & Volley Safety', () => {
  it('routes watcher events to ev.line and wakes with reason "watcher"', () => {
    const workEv = { type: 'watcher' as const, time: NOW, id: 'w1', note: 'done', line: 'work' as const, reason: 'triggered' as const, summary: 'machine idle' }
    const talkEv = { type: 'watcher' as const, time: NOW, id: 'w2', note: 'hi', line: 'talk' as const, reason: 'triggered' as const }
    assert.equal(lineOf(workEv), 'work')
    assert.equal(lineOf(talkEv), 'talk')
    assert.deepEqual(decideWake(workEv, makeWakePolicy(), makeWakeState()), { wake: true, reason: 'watcher' })
    assert.deepEqual(decideWake(talkEv, makeWakePolicy(), makeWakeState()), { wake: true, reason: 'watcher' })
  })

  it('does NOT reset VOLLEY_MAX counter when watcher events fire', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // Interleave a watcher event between each talk <-> work volley step.
    let step = 0
    h.talk.auto = (seen) => {
      if (step >= VOLLEY_MAX) return undefined
      if (/The work line has stopped|Watcher/.test(seen) && !/Handed to the worker|Delivered, but/.test(seen)) {
        step++
        // Fire a watcher event mid-volley: it must NOT reset the volley counter.
        h.agent.handleEvent({ type: 'watcher', time: Date.now(), id: 'w1', note: `mid ${step}`, line: 'work', reason: 'triggered' })
        return reply('', [{ name: 'tell_worker', input: { text: `ping ${step}` } }])
      }
      return undefined
    }
    h.llm.auto = (seen) => {
      if (/From the talk line/.test(seen.split('\n\n[')[0]!)) {
        return reply(`pong ${step}`)
      }
      return undefined
    }
    // Kick off with a watcher event (NOT chat, which resets volley).
    h.agent.handleEvent({ type: 'watcher', time: Date.now(), id: 'w1', note: 'tick 0', line: 'talk', reason: 'triggered' })
    await h.agent.whenIdle()
    const entries = h.log.recent(0, 300).filter((e) => e.kind === 'relay')
    assert.ok(entries.some((e) => e.text.includes('background only')), `expected volley limit to trip; got: ${entries.map((e) => e.text).join(' | ')}`)
  })

  it('lists active watchers in buildSnapshot without mutating system prompt', async () => {
    const game = new FakeGame()
    const snap = await buildSnapshot(
      new BridgeApi(game),
      'Alu',
      [{ dueAt: NOW + 120_000, note: 'check the furnace', line: 'work' }],
      NOW,
      '',
      [{ id: 'w3', note: 'EBF ready', mode: 'edge', kind: 'machine', label: 'ebf' }],
    )
    assert.match(snap.text, /Active watchers: w3 \[ebf\] \(machine\/edge\): "EBF ready"/)
  })
})

describe('watch tool & compatibility', () => {
  it('supports add (all kinds + label replace), list, remove, and blocks helpers', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const store = new WatcherStore(tmp.dir, { minIntervalMs: 10 })
    const game = new FakeGame()
    const ctx: ToolContext = {
      botName: 'Alu',
      line: 'work',
      bridge: new BridgeApi(game),
      memory: new MemoryStore(tmp.dir, () => 2000),
      manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals')),
      reminders: { add: (dueAt, note, line) => { const w = store.addTime(dueAt, note, line, NOW); return { id: w.id, dueAt } } },
      watchers: {
        addWatcher: (input) => store.add(input),
        list: () => store.list(),
        remove: (id) => store.remove(id),
        removeByLabel: (label) => store.removeByLabel(label),
      },
      hooks: {},
      now: () => NOW,
    }

    const r1 = await runTool([watch], ctx, 'watch', {
      action: 'add',
      label: 'ebf',
      note: 'EBF idle',
      mode: 'edge',
      trigger: { kind: 'machine', at: { x: 1, y: 64, z: 2 }, state: 'idle' },
    })
    assert.equal(r1.isError, undefined)
    assert.match(r1.content, /Watcher w1 added/)

    const r2 = await runTool([watch], ctx, 'watch', {
      action: 'add',
      label: 'ebf',
      note: 'EBF 50%',
      trigger: { kind: 'machine', at: { x: 1, y: 64, z: 2 }, state: 'progress_gte', value: 0.5 },
    })
    assert.match(r2.content, /replaced w1/)

    const bad = await runTool([watch], ctx, 'watch', {
      action: 'add',
      note: 'Missing id',
      trigger: { kind: 'item_count', at: { x: 1, y: 64, z: 2 }, op: 'gte', count: 10 },
    })
    assert.equal(bad.isError, true)

    // Set in the Nether without a dimension: it keeps looking there wherever the body goes; one that is named stays
    game.handlers['bot.status'] = () => ({ name: 'Alu', online: true, dim: -1 })
    for (const [label, at, dim] of [['nether', { x: 5, y: 64, z: 6 }, -1], ['home', { x: 5, y: 64, z: 6, dim: 0 }, 0]] as const) {
      await runTool([watch], ctx, 'watch', { action: 'add', label, note: label, trigger: { kind: 'machine', at, state: 'idle' } })
      const { trigger } = store.list().find((w) => w.label === label)!
      assert.deepEqual('at' in trigger && trigger.at, { x: 5, y: 64, z: 6, dim })
      store.removeByLabel(label)
    }

    const listed = await runTool([watch], ctx, 'watch', { action: 'list' })
    assert.match(listed.content, /1 watcher\(s\)/)
    assert.match(listed.content, /EBF 50%/)

    const removed = await runTool([watch], ctx, 'watch', { action: 'remove', label: 'ebf' })
    assert.equal(removed.isError, undefined)
    assert.equal(store.list().length, 0)

    // Helpers cannot mutate watchers.
    assert.match(otherLine('helper', 'watch') ?? '', /records something/)
  })

  it('keeps panel reminders & watchers API working against WatcherStore', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const config = new ConfigStore(tmp.dir)
    const store = new WatcherStore(tmp.dir, { minIntervalMs: 10 })
    const r = store.addTime(NOW + 60_000, 'Panel reminder', 'talk', NOW)
    const { watcher: w } = store.add({ line: 'work', note: 'Panel watcher', trigger: { kind: 'fluid_level', at: { x: 0, y: 64, z: 0 }, op: 'gte', mb: 500 }, now: NOW })
    const panel = new PanelServer({
      panelDir: PANEL_FIXTURE,
      config,
      memory: new MemoryStore(tmp.dir, () => 2000),
      usage: new UsageStore(tmp.dir),
      log: new ActivityLog(),
      history: new HistoryStore(tmp.dir),
      manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals')),
      design: new DesignWorkspace({ dataDir: tmp.dir }),
      feedback: new FeedbackStore(tmp.dir),
      pictures: new PictureStore(tmp.dir),
      icons: false,
      bridge: new BridgeApi(new FakeGame()),
      bridgeStatus: () => ({ state: 'connected', address: '127.0.0.1:1' }),
      agent: { handleEvent: () => {}, status: () => ({ busy: false, pending: 0, background: 0, botOnline: true, trackedTasks: [] }), ownCancel: async (fn) => fn() },
      reminders: { list: () => store.listReminders(), remove: (id) => store.remove(id) },
      watchers: { list: () => store.list(), remove: (id) => store.remove(id) },
      testConnection: async () => ({ ok: true, durationMs: 1, model: 'm', reply: 'ok' }),
      listModels: async () => ({ ok: true, models: [] }),
    })
    const { port } = await panel.listen('127.0.0.1', 0)
    t.onTestFinished(() => panel.close())
    const base = `http://127.0.0.1:${port}`
    const login = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ password: config.get().panel.password }),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!
    const ov = (await (await fetch(`${base}/api/overview`, { headers: { cookie } })).json()) as { reminders: { id: string }[] }
    assert.deepEqual(ov.reminders.map((x) => x.id), [r.id])
    const wl = (await (await fetch(`${base}/api/watchers`, { headers: { cookie } })).json()) as { watchers: { id: string }[] }
    assert.deepEqual(wl.watchers.map((x) => x.id).sort(), [r.id, w.id].sort())
    const del = (await (await fetch(`${base}/api/watchers`, {
      method: 'DELETE',
      headers: { cookie, origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ id: w.id }),
    })).json()) as { removed: boolean }
    assert.equal(del.removed, true)
    assert.equal(store.get(w.id), undefined)
  })
})
