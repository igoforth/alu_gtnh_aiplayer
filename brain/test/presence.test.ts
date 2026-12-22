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

describe('自动上下线', () => {
  it('开着的时候：服务器上没有真人、它手上也没事，满 5 分钟自己下线，日志里写明为什么下、什么时候会回来；不到 5 分钟不下', async () => {
    const s = setup()
    await s.presence.onReady()
    await s.after(0)
    await s.after(4.9)
    assert.deepEqual([s.calls, s.settings.away], [[], false])
    await s.after(0.1)
    assert.deepEqual([s.calls, s.world.online, s.settings.away], [['despawn'], false, true])
    assert.deepEqual(s.log, ['info: Alu 自动下线了：服务器上没有真人，它手上也没有事，已经 5 分钟。有真人进服、主人在面板上发指令、或者它定的提醒到点，它会自己再上来。'])
    // Once offline it doesn't go offline again
    await s.after(30)
    assert.deepEqual(s.calls, ['despawn'])
  })

  it('自己上来时把它穿的皮肤交给身体；没有皮肤就只给名字', async () => {
    const skin = { account: 'Notch', value: 'dmFsdWU=', signature: 'c2ln' }
    const s = setup({ away: true, skin })
    await s.presence.comeBack('test')
    const plain = setup({ away: true })
    await plain.presence.comeBack('test')
    assert.deepEqual([s.spawned, plain.spawned], [[{ name: 'Alu', skin: { value: 'dmFsdWU=', signature: 'c2ln' } }], [{ name: 'Alu' }]])
  })

  it('有真人在、它手上有事、身体还排着任务：都不下线，5 分钟从这些都没了以后重新数；别的 bot 在不算有人', async () => {
    const s = setup()
    s.world.players = [{ name: 'Steve' }, { name: 'Robo', isBot: true }]
    await s.presence.onReady()
    await s.after(0)
    await s.after(60)
    assert.deepEqual(s.calls, [], '有真人在')
    // The real person left and only another bot remains: the 5 minutes count from his leaving (however often it was
    // checked while he was there)
    await s.after(1)
    await s.after(3)
    s.event('player.leave', 'Steve')
    await s.after(0)
    await s.after(2)
    assert.deepEqual(s.calls, [], '人走了才 2 分钟')
    await s.after(2)
    // It gets busy (a line is in a turn, a task is being watched, a routine is running)
    s.world.busy = true
    await s.after(10)
    assert.deepEqual(s.calls, [], '手上有事')
    // After being busy it also counts from the beginning (however often it was checked while busy)
    await s.after(3)
    await s.after(2)
    s.world.busy = false
    await s.after(0)
    await s.after(3)
    assert.deepEqual(s.calls, [], '忙完才 3 分钟')
    await s.after(1.9)
    assert.deepEqual(s.calls, [], '忙完才 4.9 分钟')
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
    assert.deepEqual(s.calls, ['despawn', 'spawn'], '身体有任务：没有再下线')
    s.world.task = null
    await s.after(0)
    await s.after(5)
    assert.deepEqual(s.calls, ['despawn', 'spawn', 'despawn'])
  })

  it('进服的事件漏了一个（大脑以为服务器上没人）：下线前再问一遍身体，其实有人，就不下线', async () => {
    const s = setup()
    await s.presence.onReady()
    await s.after(0)
    // Alex joined, but the event didn't reach the brain
    s.world.players.push({ name: 'Alex' })
    await s.after(5)
    await s.after(5)
    assert.deepEqual([s.calls, s.settings.away], [[], false])
  })

  it('自动下线以后：有真人进服就上来，日志写明是谁；别的 bot 进服不算', async () => {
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
    assert.equal(s.log.at(-1), 'info: Alu 自动上线了：Steve 进了服务器。')
    // As long as someone is there, it stays
    await s.after(60)
    assert.deepEqual(s.calls, ['despawn', 'spawn'])
  })

  it('自动下线以后：主人从面板发指令、它定的提醒到点，先让它上来（日志写明原因）；它本来就在线时这一步什么都不做', async () => {
    const s = setup()
    await s.presence.onReady()
    await s.presence.comeBack('主人在面板上发了指令')
    assert.deepEqual([s.calls, s.log], [[], []])
    await s.after(0)
    await s.after(5)
    await s.presence.comeBack('它定的提醒到点了')
    assert.deepEqual([s.calls, s.world.online, s.settings.away], [['despawn', 'spawn'], true, false])
    assert.equal(s.log.at(-1), 'info: Alu 自动上线了：它定的提醒到点了。')
    // The matter is done and still nobody is there: offline again after another 5 minutes
    await s.after(0)
    await s.after(5)
    assert.deepEqual(s.calls, ['despawn', 'spawn', 'despawn'])
  })

  it('主人手动点的下线不算自动下线：有真人进服、发指令、提醒到点都不会把它叫上来', async () => {
    // "Go offline" was clicked on the panel: it isn't wanted online, and it isn't offline automatically either
    const s = setup({ wantOnline: false, away: false })
    await s.presence.onReady()
    s.event('player.join', 'Steve')
    await s.presence.comeBack('主人在面板上发了指令')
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

  it('默认是关的：没人没事多久都不下线。开着时自动下线了、主人把开关关掉：它上来', async () => {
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
    assert.equal(s.log.at(-1), 'info: Alu 自动上线了：自动上下线关掉了。')
  })

  it('大脑重启时它正自动下线：连上游戏后服务器上没有真人就还是下线；有真人就上来', async () => {
    const empty = setup({ away: true })
    await empty.presence.onReady()
    await empty.after(60)
    assert.deepEqual([empty.calls, empty.world.online, empty.settings.away], [[], false, true])
    const someone = setup({ away: true })
    someone.world.players = [{ name: 'Steve' }, { name: 'Alex' }]
    await someone.presence.onReady()
    assert.deepEqual([someone.calls, someone.world.online, someone.settings.away], [['spawn'], true, false])
    assert.equal(someone.log.at(-1), 'info: Alu 自动上线了：服务器上有真人（steve、alex）。')
  })

  it('和游戏断着的时候不数时间；上线、下线身体没答应：状态不乱，日志记下没成功，下一次有事再试', async () => {
    const s = setup()
    await s.presence.onReady()
    s.world.connected = false
    await s.after(0)
    await s.after(60)
    assert.deepEqual(s.calls, [], '断着不数')
    s.world.connected = true
    // Going offline failed: doesn't count as offline automatically
    s.world.refuse = true
    await s.after(0)
    await s.after(5)
    assert.deepEqual([s.calls, s.world.online, s.settings.away], [['despawn'], true, false])
    assert.equal(s.log.at(-1), 'error: 想让 Alu 自动下线但没成功：the bot is in a fight')
    s.world.refuse = false
    await s.after(0)
    await s.after(5)
    assert.deepEqual([s.world.online, s.settings.away], [false, true])
    // Coming online failed: still counts as offline automatically, and it is tried again the next time someone joins
    s.world.refuse = true
    s.event('player.join', 'Steve')
    await s.presence.tick()
    assert.deepEqual([s.world.online, s.settings.away], [false, true])
    assert.equal(s.log.at(-1), 'error: 想让 Alu 自动上线（Steve 进了服务器）但没成功：the server is full')
    s.world.refuse = false
    await s.presence.comeBack('主人在面板上发了指令')
    assert.deepEqual([s.world.online, s.settings.away], [true, false])
  })

  it('下线的请求发出去了、答复没回来（连接正好断了，或者大脑正好在停）：它其实下线了，就仍然算自动下线中；它其实还在线，下一次检查问过身体就不算了', async () => {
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
