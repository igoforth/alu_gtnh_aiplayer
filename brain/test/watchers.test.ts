import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it as base, onTestFinished } from 'vitest'
import { buildSnapshot } from '../src/agent/context.ts'
import { describeEvent } from '../src/agent/events.ts'
import { VOLLEY_MAX, lineOf } from '../src/agent/lines.ts'
import { DEFAULT_WAKE_TUNING, decideWake } from '../src/agent/wake.ts'
import type { WakePolicy, WakeState } from '../src/agent/wake.ts'
import { WatcherScheduler, watcherEvent } from '../src/agent/watchers.ts'
import type { WatcherFireMeta } from '../src/agent/watchers.ts'
import { BridgeApi } from '../src/bridge/api.ts'
import { ConfigStore } from '../src/store/config.ts'
import { MAX_WATCHERS, WatcherStore } from '../src/store/watchers.ts'
import type { Watcher, WatcherTrigger } from '../src/store/watchers.ts'
import { otherLine, runTool } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/index.ts'
import { watch } from '../src/tools/watchers.ts'
import { FakeGame, makeAgent, reply } from './agent-harness.ts'
import { sleep, tmpDir, waitFor } from './helpers.ts'
import { panelClient, panelDeps, startPanel } from './panel-harness.ts'
import { fails, hears, NOW, ok, toolContext } from './tool-harness.ts'

const it = base.extend('tmp', () => tmpDir())

function makeWakePolicy(): WakePolicy {
  return {
    botName: 'Alu',
    aliases: [],
    owners: [],
    mode: 'mention',
    ...DEFAULT_WAKE_TUNING,
  }
}

function makeWakeState(): WakeState {
  return { now: NOW, listening: new Map(), lastHurtWake: 0, canceledBySelf: false, failureStreak: 0, botOnline: true }
}

describe('WatcherStore', () => {
  it('persists watchers atomically across reloads with mode 600', ({ tmp }) => {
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

  it('migrates reminders.json seamlessly without deleting it or colliding IDs', ({ tmp }) => {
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

  it('enforces MAX_WATCHERS cap and supports label dedupe/replace even at capacity', ({ tmp }) => {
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

  it('validates invalid notes, modes, and triggers', ({ tmp }) => {
    const store = new WatcherStore(tmp.dir)
    assert.throws(() => store.add({ line: 'talk', note: '   ', trigger: { kind: 'time', dueAt: NOW } }), /empty/)
    assert.throws(() => store.add({ line: 'talk', note: 'x'.repeat(301), trigger: { kind: 'time', dueAt: NOW } }), /too long/)
    assert.throws(() => store.add({ line: 'talk', note: 'bad mode', mode: 'edge', trigger: { kind: 'time', dueAt: NOW } }), /mode "once"/)
    assert.throws(() => store.add({ line: 'work', note: 'missing value', trigger: { kind: 'machine', at: { x: 0, y: 64, z: 0 }, state: 'progress_gte' } }), /invalid watcher trigger/)
  })
})

describe('WatcherScheduler', () => {
  function setupScheduler(opts: { globalMinPollGapMs?: number; maxConsecutiveErrors?: number; realClock?: boolean } = {}) {
    const tmp = tmpDir()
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
    onTestFinished(() => scheduler.stop())
    /** A watcher of the work line, looked at every 20 ms; returns how it stands in the store, from then on. */
    const watches = (note: string, trigger: WatcherTrigger, more: Partial<Parameters<typeof scheduler.addWatcher>[0]> = {}): (() => Watcher | undefined) => {
      const { watcher } = scheduler.addWatcher({ line: 'work', note, trigger, intervalMs: 20, ...more })
      return () => store.get(watcher.id)
    }
    return { tmp, game, bridge, store, fired, logs, conn, scheduler, watches, setNow: (v: number) => { now = v }, getNow: () => now }
  }

  it('fires time triggers once and removes them (including overdue on restart)', async () => {
    const s = setupScheduler()
    s.store.addTime(NOW - 500, 'Overdue reminder', 'work', NOW - 1000)
    s.store.addTime(NOW + 60_000, 'Future reminder', 'talk', NOW)
    s.scheduler.start()
    await waitFor('overdue fired', () => s.fired.length >= 1)
    assert.equal(s.fired.length, 1)
    assert.equal(s.fired[0]!.watcher.note, 'Overdue reminder')
    assert.deepEqual(watcherEvent(s.fired[0]!.watcher, NOW, s.fired[0]!.meta), { type: 'reminder', time: NOW, note: 'Overdue reminder', line: 'work' })
    assert.deepEqual(s.store.listReminders().map((r) => r.note), ['Future reminder'])
  })

  it('evaluates machine predicate (idle, busy, progress_gte, unformed, switched_off) and removes once-watchers on fire', async () => {
    const s = setupScheduler()
    let active = true
    let progress = 40
    s.game.handlers['world.machines'] = () => ({
      machines: [{ x: 1, y: 64, z: 2, active, progress, maxProgress: 100, formed: true, switchedOff: false }],
    })
    s.watches('Machine done', { kind: 'machine', at: { x: 1, y: 64, z: 2 }, state: 'idle' }, { mode: 'once' })
    s.scheduler.start()
    await sleep(60)
    assert.equal(s.fired.length, 0)
    assert.equal(s.store.listActive()[0]?.lastState, 'false')

    active = false
    progress = 100
    s.setNow(NOW + 50)
    await waitFor('machine idle fired', () => s.fired.length >= 1)
    assert.equal(s.fired.length, 1)
    assert.equal(s.fired[0]!.meta.reason, 'triggered')
    assert.match(s.fired[0]!.meta.summary ?? '', /idle/)
    assert.equal(s.store.listActive().length, 0)
  })

  it('evaluates switched_off and powerfail watchers when the body omits false fault flags and reports shutdownReason on trip', async () => {
    const s = setupScheduler()
    let tripped = false
    s.game.handlers['world.machines'] = () => ({
      machines: [
        tripped
          ? {
              x: -5,
              y: 64,
              z: 9,
              kind: 'multiblock',
              formed: true,
              active: false,
              switchedOff: true,
              powerfail: true,
              shutdownReason: 'Shut down due to power loss.',
              idleReason: 'Shut down due to power loss.',
            }
          : { x: -5, y: 64, z: 9, kind: 'multiblock', formed: true, active: true, progress: 20, maxProgress: 100 },
      ],
    })
    const offWatch = s.watches('EBF switched off', { kind: 'machine', at: { x: -5, y: 64, z: 9 }, state: 'switched_off' }, { mode: 'edge' })
    const pfWatch = s.watches('EBF powerfail', { kind: 'machine', at: { x: -5, y: 64, z: 9 }, state: 'powerfail' }, { mode: 'once' })
    s.scheduler.start()
    await waitFor('both watchers polled healthy state', () => offWatch()?.lastState === 'false' && pfWatch()?.lastState === 'false')
    assert.equal(s.fired.length, 0)

    tripped = true
    s.setNow(NOW + 50)
    await waitFor('both powerfail and switched_off fired', () => s.fired.length >= 2)
    assert.equal(s.fired.length, 2)
    for (const f of s.fired) {
      assert.match(f.meta.summary ?? '', /Shut down due to power loss\./)
    }
  })

  it('handles edge mode with confirmPolls debounce, cooldownMs, and restart persistence', async () => {
    const s = setupScheduler()
    let count = 10
    s.game.handlers['world.containers'] = () => ({
      containers: [{ x: 5, y: 64, z: 5, id: 'minecraft:chest', items: [{ id: 'minecraft:iron_ingot', meta: 0, count }] }],
    })
    const watcher = s.watches('Iron stocked', { kind: 'item_count', at: { x: 5, y: 64, z: 5 }, id: 'minecraft:iron_ingot', meta: 0, op: 'gte', count: 64 }, { mode: 'edge', confirmPolls: 2, cooldownMs: 200 })
    s.scheduler.start()
    // 1st true poll: streak 1 < 2 -> must NOT fire
    count = 64
    await waitFor('streak 1 recorded', () => (watcher()?.matchStreak ?? 0) >= 1)
    assert.equal(watcher()?.matchStreak, 1)
    assert.equal(s.fired.length, 0)

    // 2nd true poll: streak 2 >= 2 -> fires!
    s.setNow(NOW + 25)
    await waitFor('edge fired after confirmPolls', () => s.fired.length >= 1)
    assert.equal(s.fired.length, 1)
    assert.equal(watcher()?.lastState, 'true')
    assert.equal(watcher()?.matchStreak, 0)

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
    onTestFinished(() => restarted.stop())
    s.setNow(NOW + 500)
    restarted.start()
    await waitFor('polled after restart', () => (new WatcherStore(s.tmp.dir, { minIntervalMs: 15 }).get(watcher()!.id)?.lastCheckedAt ?? 0) >= NOW + 500)
    assert.equal(firedAfterRestart.length, 0)
  })

  it('evaluates fluid_level and player_nearby predicates', async () => {
    const s = setupScheduler()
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
    s.watches('Water tank ready', { kind: 'fluid_level', at: { x: 2, y: 64, z: 3 }, fluid: 'water', op: 'gte', mb: 4000 })
    s.watches('Steve arrived', { kind: 'player_nearby', at: { x: 0, y: 64, z: 0, dim: 0 }, radius: 10, player: 'Steve', present: true }, { line: 'talk' })
    s.scheduler.start()
    await waitFor('both predicates fired', () => s.fired.length >= 2)
    assert.equal(s.fired.length, 2)
    assert.deepEqual(s.fired.map((f) => f.watcher.note).sort(), ['Steve arrived', 'Water tank ready'])
  })

  it('pauses predicate polls when disconnected or bot offline without incrementing errors', async () => {
    const s = setupScheduler()
    let calls = 0
    s.game.handlers['world.block'] = () => {
      calls++
      return { x: 0, y: 64, z: 0, tanks: [{ fluid: 'water', amount: 0 }] }
    }
    const watcher = s.watches('Check tank', { kind: 'fluid_level', at: { x: 0, y: 64, z: 0 }, op: 'gte', mb: 1000 })
    s.conn.connected = false
    s.scheduler.start()
    await sleep(60)
    assert.equal(calls, 0)
    assert.equal(watcher()?.errors ?? 0, 0)

    s.conn.connected = true
    s.conn.online = false
    s.scheduler.notifyOnline()
    await sleep(60)
    assert.equal(calls, 0)
    assert.equal(watcher()?.errors ?? 0, 0)

    s.conn.online = true
    s.scheduler.notifyOnline()
    await waitFor('poll resumed when online', () => calls >= 1)
  })

  it('treats unloaded chunks and transient BridgeErrors as unknown/backoff, NOT hard errors', async () => {
    const s = setupScheduler({ maxConsecutiveErrors: 2 })
    s.game.handlers['world.machines'] = () => ({ machines: [] })
    s.game.handlers['world.block'] = () => ({ x: 9, y: 64, z: 9, loaded: false })
    const watcher = s.watches('Unloaded machine', { kind: 'machine', at: { x: 9, y: 64, z: 9 }, state: 'idle' })
    s.scheduler.start()
    await waitFor('polled unloaded chunk', () => watcher()?.lastState === 'unknown')
    assert.deepEqual([watcher()?.enabled, watcher()?.errors ?? 0], [true, 0])
    assert.equal(s.fired.length, 0)

    // Transient timeout must not increment errors either.
    s.game.refuse('world.machines', 'timeout', 'server lagged')
    s.setNow(NOW + 100)
    await waitFor('retried after timeout', () => (watcher()?.lastCheckedAt ?? 0) >= NOW + 100)
    assert.deepEqual([watcher()?.enabled, watcher()?.errors ?? 0], [true, 0])
    assert.equal(s.fired.length, 0)
  })

  it('auto-disables watcher after N consecutive genuine hard errors and emits disabled notice', async () => {
    const s = setupScheduler({ maxConsecutiveErrors: 2 })
    s.game.refuse('world.block', 'bad_request', 'invalid coords')
    const watcher = s.watches('Broken target', { kind: 'fluid_level', at: { x: 1, y: 64, z: 1 }, op: 'gte', mb: 100 })
    s.scheduler.start()
    await waitFor('1st error recorded', () => (watcher()?.errors ?? 0) >= 1)
    assert.equal(watcher()?.errors, 1)
    assert.equal(watcher()?.enabled, true)
    assert.equal(s.fired.length, 0)

    s.setNow(NOW + 50)
    await waitFor('auto-disabled after 2nd error', () => s.fired.length >= 1)
    assert.equal(s.fired.length, 1)
    const after = watcher()
    assert.equal(after?.enabled, false)
    assert.equal(after?.errors, 2)
    assert.match(after?.lastError ?? '', /bad_request/)
    assert.equal(s.fired[0]!.meta.reason, 'disabled')
    const ev = watcherEvent(s.fired[0]!.watcher, NOW + 50, s.fired[0]!.meta)
    assert.equal(ev.type, 'watcher')
    assert.equal(lineOf(ev), 'work')
    assert.match(describeEvent(ev), /bad_request/)
  })

  it('expires watchers at expiresAt without firing', async () => {
    const s = setupScheduler()
    const watcher = s.watches('Temporary watch', { kind: 'fluid_level', at: { x: 0, y: 64, z: 0 }, op: 'gte', mb: 100 }, { intervalMs: 60_000, expiresAt: NOW + 30 })
    s.scheduler.start()
    s.setNow(NOW + 50)
    await waitFor('watcher expired', () => watcher()?.enabled === false)
    assert.equal(s.fired.length, 0)
  })

  it('enforces global poll rate cap across multiple watchers', async () => {
    const s = setupScheduler({ globalMinPollGapMs: 80, realClock: true })
    const timestamps: number[] = []
    s.game.handlers['world.block'] = () => {
      timestamps.push(Date.now())
      return { x: 0, y: 64, z: 0, tanks: [{ fluid: 'water', amount: 0 }] }
    }
    s.watches('A', { kind: 'fluid_level', at: { x: 0, y: 64, z: 0 }, op: 'gte', mb: 1000 })
    s.watches('B', { kind: 'fluid_level', at: { x: 0, y: 64, z: 0 }, op: 'gte', mb: 1000 })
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

  it('does NOT reset VOLLEY_MAX counter when watcher events fire', async () => {
    const h = makeAgent()
    // Interleave a watcher event between each talk <-> work volley step.
    let step = 0
    h.talk.auto = (seen) => {
      if (step >= VOLLEY_MAX) return undefined
      if (/The work line has stopped|Watcher/.test(seen) && !/Handed to the work line|Delivered, but/.test(seen)) {
        step++
        // Fire a watcher event mid-volley: it must NOT reset the volley counter.
        h.agent.handleEvent({ type: 'watcher', time: Date.now(), id: 'w1', note: `mid ${step}`, line: 'work', reason: 'triggered' })
        return reply('', [{ name: 'tell_work_line', input: { text: `ping ${step}` } }])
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
    await hears(h, { type: 'watcher', time: Date.now(), id: 'w1', note: 'tick 0', line: 'talk', reason: 'triggered' })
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
  it('supports add (all kinds + label replace), list, remove, and blocks helpers', async ({ tmp }) => {
    const store = new WatcherStore(tmp.dir, { minIntervalMs: 10 })
    const game = new FakeGame()
    const ctx: ToolContext = toolContext(game, tmp.dir, {
      line: 'work',
      reminders: { add: (dueAt, note, line) => { const w = store.addTime(dueAt, note, line, NOW); return { id: w.id, dueAt } } },
      watchers: {
        addWatcher: (input) => store.add(input),
        list: () => store.list(),
        remove: (id) => store.remove(id),
        removeByLabel: (label) => store.removeByLabel(label),
      },
    })

    const watching = (input: object) => runTool([watch], ctx, 'watch', input)
    await ok(watching({
      action: 'add',
      label: 'ebf',
      note: 'EBF idle',
      mode: 'edge',
      trigger: { kind: 'machine', at: { x: 1, y: 64, z: 2 }, state: 'idle' },
    }), /Watcher w1 added/)

    await ok(watching({
      action: 'add',
      label: 'ebf',
      note: 'EBF 50%',
      trigger: { kind: 'machine', at: { x: 1, y: 64, z: 2 }, state: 'progress_gte', value: 0.5 },
    }), /replaced w1/)

    await fails(watching({
      action: 'add',
      note: 'Missing id',
      trigger: { kind: 'item_count', at: { x: 1, y: 64, z: 2 }, op: 'gte', count: 10 },
    }))

    // Set in the Nether without a dimension: it keeps looking there wherever the body goes; one that is named stays
    game.handlers['bot.status'] = () => ({ name: 'Alu', online: true, dim: -1 })
    for (const [label, at, dim] of [['nether', { x: 5, y: 64, z: 6 }, -1], ['home', { x: 5, y: 64, z: 6, dim: 0 }, 0]] as const) {
      await watching({ action: 'add', label, note: label, trigger: { kind: 'machine', at, state: 'idle' } })
      const { trigger } = store.list().find((w) => w.label === label)!
      assert.deepEqual('at' in trigger && trigger.at, { x: 5, y: 64, z: 6, dim })
      store.removeByLabel(label)
    }

    await ok(watching({ action: 'list' }), /1 watcher\(s\)/, /EBF 50%/)

    await ok(watching({ action: 'remove', label: 'ebf' }))
    assert.equal(store.list().length, 0)

    // Helpers cannot mutate watchers.
    assert.match(otherLine('helper', 'watch') ?? '', /records something/)
  })

  it('keeps panel reminders & watchers API working against WatcherStore', async ({ tmp }) => {
    const config = new ConfigStore(tmp.dir)
    const store = new WatcherStore(tmp.dir, { minIntervalMs: 10 })
    const r = store.addTime(NOW + 60_000, 'Panel reminder', 'talk', NOW)
    const { watcher: w } = store.add({ line: 'work', note: 'Panel watcher', trigger: { kind: 'fluid_level', at: { x: 0, y: 64, z: 0 }, op: 'gte', mb: 500 }, now: NOW })
    const { origin } = await startPanel(panelDeps(tmp.dir, {
      config,
      reminders: { list: () => store.listReminders(), remove: (id) => store.remove(id) },
      watchers: { list: () => store.list(), remove: (id) => store.remove(id) },
    }))
    const { call, login } = panelClient(() => origin, () => config.get().panel.password)
    await login()
    const ids = (list: { id: string }[]) => list.map((x) => x.id).sort()
    assert.deepEqual(ids((await call('GET', '/api/overview')).json.reminders), [r.id])
    assert.deepEqual(ids((await call('GET', '/api/watchers')).json.watchers), [r.id, w.id].sort())
    assert.equal((await call('DELETE', '/api/watchers', { id: w.id })).json.removed, true)
    assert.equal(store.get(w.id), undefined)
  })
})
