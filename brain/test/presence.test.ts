// Automatic login and logout (src/agent/presence.ts): with no real people on the server and nothing to do, it goes
// offline by itself after some minutes, and comes back when a real person joins, a command is sent on the panel or a
// reminder comes due.
// A fake body (which knows who is online, whether it is online and whether it has tasks) and a clock set by hand
// drive the module's entry points directly:
// events pushed by the body (onEvent), the check every while (tick), connecting to the game (onReady), "something
// needs it back" (comeBack).
// How it is connected to the rest of the brain (panel commands, reminders, restarts, being kicked) is in
// e2e.test.ts's test on automatic login and logout, with the real process.

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { Presence } from '../src/agent/presence.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import type { PresenceSettings } from '../src/agent/presence.ts'

const MIN = 60_000

function setup(init: Partial<PresenceSettings> = {}) {
  const settings: PresenceSettings = { botName: 'Alu', skin: null, wantOnline: true, enabled: true, idleMinutes: 5, away: false, ...init }
  const world = {
    now: 1_000_000,
    connected: true,
    online: !settings.away && settings.wantOnline,
    busy: false,
    players: [] as { name: string; isBot?: boolean }[],
    task: null as { id: string } | null,
    queue: [] as { id: string }[],
    /** This time the body refuses to come online or go offline. */
    refuse: false,
    /**
     * The request to come online or go offline was sent and the body did it, but the answer didn't come back (the
     * connection broke).
     */
    lost: false,
  }
  const calls: string[] = []
  /** The parameters given to the body when coming online. */
  const spawned: unknown[] = []
  const log: string[] = []
  const presence = new Presence({
    settings: () => ({ ...settings }),
    setAway: (away) => {
      settings.away = away
    },
    bridge: {
      serverInfo: async () => ({ players: [...world.players, ...(world.online ? [{ name: 'Alu', isBot: true }] : [])] }),
      taskList: async () => ({ active: world.task as never, queue: world.queue as never }),
      botStatus: async () => ({ online: world.online }),
      botSpawn: async (p) => {
        calls.push('spawn')
        spawned.push(p)
        if (world.refuse) throw new BridgeError('bad_request', 'the server is full')
        world.online = true
        return {}
      },
      botDespawn: async () => {
        calls.push('despawn')
        if (world.refuse) throw new BridgeError('bad_request', 'the bot is in a fight')
        world.online = false
        if (world.lost) throw new BridgeError('disconnected', 'connection to the game server was lost')
        return {}
      },
    },
    connected: () => world.connected,
    online: () => world.online,
    busy: () => world.busy,
    log: (entry) => log.push(`${entry.kind}: ${entry.text}`),
    now: () => world.now,
  })
  const event = (name: 'player.join' | 'player.leave', player: string, extra: Record<string, unknown> = {}) => {
    if (name === 'player.join') world.players.push({ name: player, ...(extra.isBot === true ? { isBot: true } : {}) })
    else world.players = world.players.filter((p) => p.name !== player)
    presence.onEvent({ seq: 1, time: world.now, event: name, data: { player, uuid: 'u', ...extra } })
  }
  /** Moves the clock forward by this many minutes and checks once. */
  const after = async (minutes: number) => {
    world.now += minutes * MIN
    await presence.tick()
  }
  return { settings, world, calls, spawned, log, presence, event, after }
}

describe('going online and offline automatically', () => {
  it("While switched on: with no real players on the server and nothing on its hands, it goes offline by itself after 5 minutes, and the log says why and when it will come back; before 5 minutes it doesn't", async () => {
    const s = setup()
    await s.presence.onReady()
    await s.after(0)
    await s.after(4.9)
    assert.deepEqual([s.calls, s.settings.away], [[], false])
    await s.after(0.1)
    assert.deepEqual([s.calls, s.world.online, s.settings.away], [['despawn'], false, true])
    assert.deepEqual(s.log, ['info: Alu went offline by itself: no real players on the server and nothing on its hands for 5 minutes. It comes back by itself when a real player joins, the owner sends an instruction from the panel, or one of its reminders is due.'])
    // Once offline it doesn't go offline again
    await s.after(30)
    assert.deepEqual(s.calls, ['despawn'])
  })

  it('When it comes up by itself, the skin it wears is handed to the body; without a skin only the name is given', async () => {
    const skin = { account: 'Notch', value: 'dmFsdWU=', signature: 'c2ln' }
    const s = setup({ away: true, skin })
    await s.presence.comeBack('test')
    const plain = setup({ away: true })
    await plain.presence.comeBack('test')
    assert.deepEqual([s.spawned, plain.spawned], [[{ name: 'Alu', skin: { value: 'dmFsdWU=', signature: 'c2ln' } }], [{ name: 'Alu' }]])
  })

  it("With a real person there, something on its hands or tasks queued on the body it doesn't go offline, and the 5 minutes are counted anew once all of that is gone; another bot being there doesn't count as someone", async () => {
    const s = setup()
    s.world.players = [{ name: 'Steve' }, { name: 'Robo', isBot: true }]
    await s.presence.onReady()
    await s.after(0)
    await s.after(60)
    assert.deepEqual(s.calls, [], 'a real player is there')
    // The real person left and only another bot remains: the 5 minutes count from his leaving (however often it was
    // checked while he was there)
    await s.after(1)
    await s.after(3)
    s.event('player.leave', 'Steve')
    await s.after(0)
    await s.after(2)
    assert.deepEqual(s.calls, [], 'only 2 minutes since they left')
    await s.after(2)
    // It gets busy (a line is in a turn, a task is being watched, a routine is running)
    s.world.busy = true
    await s.after(10)
    assert.deepEqual(s.calls, [], 'something on its hands')
    // After being busy it also counts from the beginning (however often it was checked while busy)
    await s.after(3)
    await s.after(2)
    s.world.busy = false
    await s.after(0)
    await s.after(3)
    assert.deepEqual(s.calls, [], 'only 3 minutes since it got done')
    await s.after(1.9)
    assert.deepEqual(s.calls, [], 'only 4.9 minutes since it got done')
    await s.after(0.1)
    assert.deepEqual(s.calls, ['despawn'])
    s.event('player.join', 'Steve')
    await s.presence.tick()
    s.event('player.leave', 'Steve')
    await s.after(0)
    await s.after(4)
    // A task the brain isn't watching but the body has queued (started on the panel) counts as something to do as
    // well: only asking the body when the time comes shows it
    s.world.task = { id: 't9' }
    await s.after(1)
    assert.deepEqual(s.calls, ['despawn', 'spawn'], 'the body has a task: it did not go offline again')
    s.world.task = null
    await s.after(0)
    await s.after(5)
    assert.deepEqual(s.calls, ['despawn', 'spawn', 'despawn'])
  })

  it('One join event was missed (the brain thinks that nobody is on the server): before going offline it asks the body once more, someone is there after all, and it stays', async () => {
    const s = setup()
    await s.presence.onReady()
    await s.after(0)
    // Alex joined, but the event didn't reach the brain
    s.world.players.push({ name: 'Alex' })
    await s.after(5)
    await s.after(5)
    assert.deepEqual([s.calls, s.settings.away], [[], false])
  })

  it("After going offline automatically: when a real person joins it comes up, and the log says who; another bot joining doesn't count", async () => {
    const s = setup()
    await s.presence.onReady()
    await s.after(0)
    await s.after(5)
    assert.equal(s.world.online, false)
    s.event('player.join', 'Robo', { isBot: true })
    await s.presence.tick()
    assert.deepEqual([s.world.online, s.settings.away], [false, true])
    s.event('player.join', 'Steve')
    await s.presence.tick()
    assert.deepEqual([s.calls, s.world.online, s.settings.away], [['despawn', 'spawn'], true, false])
    assert.equal(s.log.at(-1), 'info: Alu came online by itself: Steve joined the server.')
    // As long as someone is there, it stays
    await s.after(60)
    assert.deepEqual(s.calls, ['despawn', 'spawn'])
  })

  it('After going offline automatically: when the owner sends an instruction from the panel or a reminder it set is due, it is brought up first (the log says why); when it is online already this step does nothing', async () => {
    const s = setup()
    await s.presence.onReady()
    await s.presence.comeBack('The owner sent an instruction from the panel')
    assert.deepEqual([s.calls, s.log], [[], []])
    await s.after(0)
    await s.after(5)
    await s.presence.comeBack('A reminder it set is due')
    assert.deepEqual([s.calls, s.world.online, s.settings.away], [['despawn', 'spawn'], true, false])
    assert.equal(s.log.at(-1), 'info: Alu came online by itself: A reminder it set is due.')
    // The matter is done and still nobody is there: offline again after another 5 minutes
    await s.after(0)
    await s.after(5)
    assert.deepEqual(s.calls, ['despawn', 'spawn', 'despawn'])
  })

  it("Taken offline by the owner by hand doesn't count as going offline automatically: neither a real person joining, nor an instruction, nor a due reminder brings it up", async () => {
    // "Go offline" was clicked on the panel: it isn't wanted online, and it isn't offline automatically either
    const s = setup({ wantOnline: false, away: false })
    await s.presence.onReady()
    s.event('player.join', 'Steve')
    await s.presence.comeBack('The owner sent an instruction from the panel')
    await s.after(60)
    assert.deepEqual([s.calls, s.world.online, s.log], [[], false, []])
    // Offline automatically, and the owner clicked "Go offline" on top (the panel changed both): it doesn't come
    // online when someone joins afterwards
    const t = setup()
    await t.presence.onReady()
    await t.after(0)
    await t.after(5)
    t.settings.wantOnline = false
    t.settings.away = false
    t.event('player.join', 'Steve')
    await t.presence.tick()
    assert.deepEqual([t.calls, t.world.online], [['despawn'], false])
  })

  it('Off by default: with nobody there and nothing to do it never goes offline. When it went offline automatically while this was on and the owner switches it off, it comes up', async () => {
    const off = setup({ enabled: false })
    await off.presence.onReady()
    await off.after(0)
    await off.after(600)
    assert.deepEqual(off.calls, [])
    const s = setup()
    await s.presence.onReady()
    await s.after(0)
    await s.after(5)
    s.settings.enabled = false
    await s.presence.tick()
    assert.deepEqual([s.calls, s.world.online, s.settings.away], [['despawn', 'spawn'], true, false])
    assert.equal(s.log.at(-1), 'info: Alu came online by itself: Automatic presence was turned off.')
  })

  it('The brain restarts while it is offline automatically: when connected to the game and no real people are on the server it stays offline; with a real person it comes up', async () => {
    const empty = setup({ away: true })
    await empty.presence.onReady()
    await empty.after(60)
    assert.deepEqual([empty.calls, empty.world.online, empty.settings.away], [[], false, true])
    const someone = setup({ away: true })
    someone.world.players = [{ name: 'Steve' }, { name: 'Alex' }]
    await someone.presence.onReady()
    assert.deepEqual([someone.calls, someone.world.online, someone.settings.away], [['spawn'], true, false])
    assert.equal(someone.log.at(-1), 'info: Alu came online by itself: Real players are on the server (steve, alex).')
  })

  it("Time isn't counted while disconnected from the game; when the body refuses to go online or offline the state stays right, the log notes that it failed, and it tries again the next time something happens", async () => {
    const s = setup()
    await s.presence.onReady()
    s.world.connected = false
    await s.after(0)
    await s.after(60)
    assert.deepEqual(s.calls, [], 'time while disconnected does not count')
    s.world.connected = true
    // Going offline failed: doesn't count as offline automatically
    s.world.refuse = true
    await s.after(0)
    await s.after(5)
    assert.deepEqual([s.calls, s.world.online, s.settings.away], [['despawn'], true, false])
    assert.equal(s.log.at(-1), 'error: Tried to take Alu offline by itself, but it failed: the bot is in a fight')
    s.world.refuse = false
    await s.after(0)
    await s.after(5)
    assert.deepEqual([s.world.online, s.settings.away], [false, true])
    // Coming online failed: still counts as offline automatically, and it is tried again the next time someone joins
    s.world.refuse = true
    s.event('player.join', 'Steve')
    await s.presence.tick()
    assert.deepEqual([s.world.online, s.settings.away], [false, true])
    assert.equal(s.log.at(-1), 'error: Tried to bring Alu online by itself (Steve joined the server), but it failed: the server is full')
    s.world.refuse = false
    await s.presence.comeBack('The owner sent an instruction from the panel')
    assert.deepEqual([s.world.online, s.settings.away], [true, false])
  })

  it('The request to go offline went out and no answer came back (the connection broke just then, or the brain was just stopping): when it did go offline it still counts as offline automatically; when it is in fact online, the next check asks the body and it no longer counts', async () => {
    // The body did it, and the answer was lost
    const s = setup()
    await s.presence.onReady()
    await s.after(0)
    s.world.lost = true
    await s.after(5)
    assert.deepEqual([s.world.online, s.settings.away], [false, true])
    await s.after(60)
    assert.deepEqual([s.calls, s.settings.away], [['despawn'], true])
    // "Offline automatically" is recorded, but it is online (someone brought it online from elsewhere): having asked
    // the body it no longer counts as offline automatically, and with nobody there and nothing to do the 5 minutes
    // count from the beginning
    s.world.lost = false
    s.world.online = true
    await s.after(0)
    assert.equal(s.settings.away, false)
    await s.after(0)
    await s.after(5)
    assert.deepEqual(s.calls, ['despawn', 'despawn'])
  })
})
