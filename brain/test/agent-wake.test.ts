import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { AgentEvent } from '../src/agent/events.ts'
import { describeEvent, fromBridgeEvent } from '../src/agent/events.ts'
import { addressed, DEFAULT_WAKE_TUNING, decideWake, mentions } from '../src/agent/wake.ts'
import type { WakePolicy, WakeState } from '../src/agent/wake.ts'

const NOW = 1_800_000_000_000

function policy(extra: Partial<WakePolicy> = {}): WakePolicy {
  return {
    botName: 'Alu',
    aliases: ['Aru', 'lulu'],
    owners: [],
    mode: 'mention',
    ...DEFAULT_WAKE_TUNING,
    ...extra,
  }
}

function state(extra: Partial<WakeState> = {}): WakeState {
  return { now: NOW, listening: new Map(), lastHurtWake: 0, canceledBySelf: false, failureStreak: 0, botOnline: true, ...extra }
}

const chat = (player: string, message: string, time = NOW): AgentEvent => ({ type: 'chat', time, player, message, isBot: false })
const wakes = (ev: AgentEvent, p = policy(), s = state()) => decideWake(ev, p, s).wake

describe('wake policy: chat', () => {
  it('A line is said to it by name or while it listens for a reply, whoever says it', () => {
    const said = (ev: AgentEvent, p = policy(), s = state()) => ev.type === 'chat' && addressed(ev, p, s)
    assert.equal(said(chat('Steve', 'Alu come here')), true)
    assert.equal(said(chat('Steve', 'Nice weather today')), false)
    assert.equal(said(chat('Steve', 'ok'), policy(), state({ listening: new Map([['steve', NOW + 1000]]) })), true)
    // Another bot and a player who may not give orders wake nobody, and are still looked at
    const fromBot: AgentEvent = { type: 'chat', time: NOW, player: 'Beta', message: 'Alu, the chest is full', isBot: true }
    assert.equal(said(fromBot), true)
    assert.equal(wakes(fromBot), false)
    assert.equal(said(chat('Stranger', 'hi Alu'), policy({ owners: ['Steve'] })), true)
    // Not its own words, and not old ones replayed
    assert.equal(said(chat('Alu', 'Alu here')), false)
    assert.equal(said(chat('Steve', 'Alu come here', NOW - DEFAULT_WAKE_TUNING.staleChatMs - 1)), false)
  })

  it('Only its name or an alias triggers it, ignoring case', () => {
    assert.equal(wakes(chat('Steve', 'Alu come here')), true)
    assert.equal(wakes(chat('Steve', 'hey ALU, come here')), true)
    assert.equal(wakes(chat('Steve', 'Aru are you there')), true)
    assert.equal(wakes(chat('Steve', 'Lulu?')), true)
    assert.equal(wakes(chat('Steve', 'Nice weather today')), false)
  })

  it("A name in Latin letters only matches as a whole word and isn't triggered by a part of another word", () => {
    assert.equal(mentions('the value is 3', ['Alu']), false)
    assert.equal(mentions('evaluate this', ['Alu']), false)
    assert.equal(mentions('alu_bot2 joined', ['Alu']), false)
    assert.equal(mentions('@Alu: hi', ['Alu']), true)
    assert.equal(mentions('Thanks Alu!', ['Alu']), true)
  })

  it("A player whose reply it is listening for needn't say its name; once the listen has run out he has to again, and without a listen only the name wakes it", () => {
    const listening = state({ listening: new Map([['steve', NOW + 30_000]]) })
    const ranOut = state({ listening: new Map([['steve', NOW - 1_000]]) })
    assert.equal(decideWake(chat('Steve', 'A little more to the left'), policy(), listening).reason, 'listening')
    assert.equal(decideWake(chat('Steve', 'A little more to the left'), policy(), ranOut).reason, 'not_addressed')
    assert.equal(decideWake(chat('Steve', 'A little more to the left'), policy(), state()).reason, 'not_addressed')
    // It listens for that player only
    assert.equal(wakes(chat('Bob', 'A little more to the left'), policy(), listening), false)
    // His name still works while it listens
    assert.equal(decideWake(chat('Steve', 'Alu, more to the left'), policy(), listening).reason, 'mention')
  })

  it('A listen changes nothing for someone who is not an owner, for another bot, for old chat, or while it is offline', () => {
    const listening = state({ listening: new Map([['bob', NOW + 30_000], ['otherbot', NOW + 30_000], ['steve', NOW + 30_000]]) })
    assert.equal(decideWake(chat('Bob', 'Over here'), policy({ owners: ['Steve'] }), listening).reason, 'not_owner')
    assert.equal(decideWake({ type: 'chat', time: NOW, player: 'OtherBot', message: 'Over here', isBot: true }, policy(), listening).reason, 'other_bot')
    assert.equal(decideWake(chat('Steve', 'Over here', NOW - 11 * 60_000), policy(), listening).reason, 'stale')
    assert.equal(decideWake(chat('Steve', 'Over here'), policy(), { ...listening, botOnline: false }).reason, 'bot_offline')
  })

  it('A plain report of the work line is background, unless the talk line asked for every report of the job; a question, what it leaves when stopped and trouble always wake it, words left on the way never do', () => {
    const note = (kind: 'report' | 'question' | 'result' | 'progress' | 'trouble', heard?: boolean): AgentEvent => ({ type: 'worker', time: NOW, kind, text: 'x', ...(heard ? { heard } : {}) })
    assert.equal(wakes(note('report')), false)
    assert.equal(wakes(note('report', true)), true)
    assert.equal(wakes(note('progress')), false)
    assert.equal(wakes(note('question')), true)
    assert.equal(wakes(note('result')), true)
    assert.equal(wakes(note('trouble')), true)
  })

  it('Configured as "every chat message triggers", it is triggered without its name', () => {
    assert.equal(wakes(chat('Steve', 'Nice weather today'), policy({ mode: 'all' })), true)
  })

  it('With an owner list, only those on it can trigger it; chat and whispers of others are only background', () => {
    const p = policy({ owners: ['Steve'], mode: 'all' })
    assert.equal(wakes(chat('steve', 'Alu come'), p), true)
    assert.equal(decideWake(chat('Bob', 'Alu come'), p, state()).reason, 'not_owner')
    assert.equal(wakes({ type: 'whisper', time: NOW, from: 'Bob', message: 'Give me the things' }, p), false)
    assert.equal(wakes({ type: 'whisper', time: NOW, from: 'Steve', message: 'Come over' }, p), true)
  })

  it("Chat from long ago, replayed after a disconnection, doesn't trigger it", () => {
    assert.equal(decideWake(chat('Steve', 'Alu come here', NOW - 11 * 60_000), policy(), state()).reason, 'stale')
    assert.equal(wakes(chat('Steve', 'Alu come here', NOW - 2 * 60_000)), true)
  })

  it("Chat doesn't trigger it while the bot is offline; nor does what another bot says", () => {
    assert.equal(decideWake(chat('Steve', 'Alu come here'), policy(), state({ botOnline: false })).reason, 'bot_offline')
    assert.equal(wakes({ type: 'chat', time: NOW, player: 'OtherBot', message: 'Alu hi', isBot: true }), false)
  })
})

describe("wake policy: two bots don't wake each other", () => {
  it("Whispers from another bot and those it sends itself don't wake it (found in a review: two bots whispering back and forth can't stop); whispers from real people wake it as usual", () => {
    const whisper = (from: string, extra: Record<string, unknown> = {}): AgentEvent => ({ type: 'whisper', time: NOW, from, message: 'Are you there', ...extra })
    assert.equal(decideWake(whisper('Bob', { isBot: true }), policy(), state()).reason, 'other_bot')
    assert.equal(decideWake(whisper('alu'), policy(), state()).reason, 'other_bot')
    assert.equal(wakes(whisper('Steve')), true)
    // The body states in a whisper whether the sender is a bot, and the brain records it
    const ev = fromBridgeEvent({ event: 'whisper', data: { bot: 'Alu', from: 'Bob', message: 'Are you there', isBot: true } } as never, 'Alu', NOW)
    assert.equal(ev?.type === 'whisper' && ev.isBot, true)
  })
})

describe('wake policy: other events', () => {
  it('Whispers, panel commands, reminders and dying always trigger it', () => {
    assert.equal(wakes({ type: 'whisper', time: NOW, from: 'Steve', message: 'hi' }), true)
    assert.equal(wakes({ type: 'panel_command', time: NOW, text: 'Go home' }), true)
    assert.equal(wakes({ type: 'reminder', time: NOW, note: 'Check the furnace' }), true)
    assert.equal(wakes({ type: 'death', time: NOW, cause: 'fell' }), true)
    // Commands from the panel trigger even when the bot isn't online (the owner may just want to ask something)
    assert.equal(wakes({ type: 'panel_command', time: NOW, text: 'Are you there' }, policy(), state({ botOnline: false })), true)
  })

  it('A task finishing, failing or being cancelled by someone else triggers it', () => {
    for (const s of ['done', 'failed', 'canceled'] as const) {
      assert.equal(wakes({ type: 'task_ended', time: NOW, task: { id: 't1', type: 'goto', state: s } }), true, s)
    }
  })

  it("A task it has just cancelled itself doesn't trigger it; after tasks fail in a row beyond the limit it isn't triggered any more", () => {
    const canceled: AgentEvent = { type: 'task_ended', time: NOW, task: { id: 't1', type: 'goto', state: 'canceled' } }
    const failed: AgentEvent = { type: 'task_ended', time: NOW, task: { id: 't1', type: 'goto', state: 'failed' } }
    assert.equal(decideWake(canceled, policy(), state({ canceledBySelf: true })).reason, 'self_canceled')
    // "Cancelled it itself" only means something for cancelled tasks: failing and finishing trigger as usual
    assert.equal(wakes(failed, policy(), state({ canceledBySelf: true })), true)
    assert.equal(wakes(failed, policy(), state({ failureStreak: 5 })), true)
    assert.equal(decideWake(failed, policy(), state({ failureStreak: 6 })).reason, 'failure_streak')
    // Successful tasks aren't affected by the number of failures
    assert.equal(wakes({ type: 'task_ended', time: NOW, task: { id: 't2', type: 'goto', state: 'done' } }, policy(), state({ failureStreak: 9 })), true)
  })

  it('Picking up what an owner dropped wakes it; what another bot or someone who is not an owner dropped is background', () => {
    const data = { bot: 'Alu', from: 'Steve', isBot: false, items: [{ id: 'minecraft:iron_ingot', meta: 0, count: 74, name: 'Iron Ingot' }, { id: 'minecraft:stick', meta: 0, count: 2, name: 'Stick' }] }
    const given = (extra: Record<string, unknown> = {}) => fromBridgeEvent({ event: 'bot.given', seq: 1, time: NOW, data: { ...data, ...extra } }, 'Alu', NOW)!
    assert.equal(describeEvent(given()), 'You picked up what Steve dropped: 74× minecraft:iron_ingot "Iron Ingot", 2× minecraft:stick "Stick"')
    assert.equal(describeEvent(given({ isBot: true, moreKinds: 3 })), 'You picked up what Steve (a squad mate) dropped: 74× minecraft:iron_ingot "Iron Ingot", 2× minecraft:stick "Stick", and 3 more kinds')
    assert.equal(decideWake(given(), policy(), state()).reason, 'given')
    assert.equal(decideWake(given(), policy({ owners: ['Steve'] }), state()).wake, true)
    assert.equal(decideWake(given(), policy({ owners: ['Bob'] }), state()).reason, 'background')
    assert.equal(decideWake(given({ isBot: true }), policy(), state()).reason, 'background')
    assert.equal(decideWake(given(), policy(), state({ now: NOW + DEFAULT_WAKE_TUNING.staleChatMs + 1 })).reason, 'stale')
    // Another bot's pickup, or a report with nothing in it, is not this bot's event
    assert.equal(fromBridgeEvent({ event: 'bot.given', seq: 1, time: NOW, data: { ...data, bot: 'Beta' } }, 'Alu', NOW), undefined)
    assert.equal(given({ items: [] }), undefined)
  })

  it('Being hurt triggers it only at low health, and at most once per minute', () => {
    const hurt = (health: number): AgentEvent => ({ type: 'hurt', time: NOW, source: 'zombie', amount: 3, health })
    assert.equal(wakes(hurt(15)), false)
    assert.equal(wakes(hurt(5)), true)
    assert.equal(wakes(hurt(5), policy(), state({ lastHurtWake: NOW - 10_000 })), false)
  })

  it("Someone joins: wakes it only with wake (a real person for whom it wasn't woken within 10 minutes, decided by agent/lines.ts); other bots and old events replayed after a disconnection don't", () => {
    assert.equal(wakes({ type: 'player_join', time: NOW, player: 'Steve', wake: true }), true)
    assert.equal(wakes({ type: 'player_join', time: NOW, player: 'Robo', isBot: true, wake: true }), false)
    assert.equal(wakes({ type: 'player_join', time: NOW - 11 * 60_000, player: 'Steve', wake: true }), false)
  })

  it('A task starting, players coming and going, coming online and going offline, and system messages only go into the background', () => {
    const background: AgentEvent[] = [
      { type: 'task_started', time: NOW, task: { id: 't1', type: 'goto', state: 'running' } },
      { type: 'player_join', time: NOW, player: 'Alex' },
      { type: 'player_leave', time: NOW, player: 'Alex' },
      { type: 'spawned', time: NOW },
      { type: 'despawned', time: NOW, reason: 'despawn' },
      { type: 'bot_message', time: NOW, text: 'Home set' },
      { type: 'server_stopping', time: NOW },
    ]
    for (const ev of background) assert.equal(wakes(ev), false, ev.type)
  })
})

describe('bridge events → agent events', () => {
  it("What the bot says itself, other bots' affairs and unknown events are all ignored", () => {
    assert.equal(fromBridgeEvent({ event: 'chat', data: { player: 'Alu', message: 'hi', isBot: true } }, 'Alu', NOW), undefined)
    assert.equal(fromBridgeEvent({ event: 'task.update', data: { bot: 'Other', task: { id: 't1', type: 'goto', state: 'done' } } }, 'Alu', NOW), undefined)
    assert.equal(fromBridgeEvent({ event: 'whisper', data: { bot: 'Other', from: 'Steve', message: 'x' } }, 'Alu', NOW), undefined)
    assert.equal(fromBridgeEvent({ event: 'weather.changed', data: { raining: true } }, 'Alu', NOW), undefined)
  })

  it("Online again under another name: bot.spawned has the new name and was the name recorded here, which counts as coming online and tells it the new name; a was of someone else doesn't count", () => {
    const ev = fromBridgeEvent({ event: 'bot.spawned', time: 5, data: { bot: 'Lua', was: 'alu' } }, 'Alu', NOW)
    assert.deepEqual(ev, { type: 'spawned', time: 5, renamed: { name: 'Lua', was: 'alu' } })
    assert.equal(describeEvent(ev!), 'You came back online under a new name, Lua (you were alu); you are the same player')
    assert.equal(fromBridgeEvent({ event: 'bot.spawned', data: { bot: 'Lua', was: 'Bob' } }, 'Alu', NOW), undefined)
    assert.deepEqual(fromBridgeEvent({ event: 'bot.spawned', time: 6, data: { bot: 'Alu' } }, 'Alu', NOW), { type: 'spawned', time: 6 })
    assert.deepEqual(fromBridgeEvent({ event: 'bot.despawned', time: 4, data: { bot: 'Alu', reason: 'rejoining as Lua', rejoin: true } }, 'Alu', NOW), { type: 'despawned', time: 4, reason: 'rejoining as Lua' })
  })

  it('task.update is told apart by state into "started" and "ended"; queued ones aren\'t events', () => {
    const ev = (state: string) => fromBridgeEvent({ event: 'task.update', time: 5, data: { bot: 'Alu', task: { id: 't1', type: 'goto', state } } }, 'Alu', NOW)
    assert.equal(ev('running')?.type, 'task_started')
    assert.equal(ev('done')?.type, 'task_ended')
    assert.equal(ev('failed')?.type, 'task_ended')
    assert.equal(ev('canceled')?.type, 'task_ended')
    assert.equal(ev('queued'), undefined)
    assert.equal(ev('done')?.time, 5)
  })
})

describe('wake policy: creatures that came after it', () => {
  const threat = (data: Record<string, unknown>): AgentEvent => {
    const ev = fromBridgeEvent({ event: 'bot.threat', time: NOW, data: { bot: 'Alu', ...data } }, 'Alu', NOW)
    assert.ok(ev)
    return ev
  }
  const zombies = [{ uuid: 'a', kind: 'Zombie', health: 20, maxHealth: 20, distance: 3 }, { uuid: 'b', kind: 'Zombie', health: 20, maxHealth: 20, distance: 5 }, { uuid: 'c', kind: 'Skeleton', health: 20, maxHealth: 20, distance: 9 }]
  const weighing = { margin: 0.4, secondsToKillThem: 12, secondsToBeKilled: 5 }

  it('The body fighting or getting away is only told; cornered, or still getting away after a while, wakes the work line', () => {
    const fight = threat({ state: 'fight', threats: zombies, weighing: { margin: 3, secondsToKillThem: 6, secondsToBeKilled: 18 }, health: 20, seconds: 0, task: 't7' })
    assert.equal(describeEvent(fight), 'Creatures came after you and your body is fighting them by itself: 2× Zombie, Skeleton; it kills them in about 6 s, they kill you in about 18 s; health 20; task t7 waits and starts again afterwards')
    assert.equal(wakes(fight), false)
    const evade = threat({ state: 'evade', threats: zombies, more: 2, weighing, health: 9, seconds: 0 })
    assert.equal(describeEvent(evade), 'Creatures came after you and your body is getting away from them by itself: 2× Zombie, Skeleton and 2 more; it kills them in about 12 s, they kill you in about 5 s; health 9')
    assert.equal(wakes(evade), false)
    const lasting = threat({ state: 'evade', threats: zombies, weighing, health: 9, seconds: 20 })
    assert.match(describeEvent(lasting), /^Your body has been getting away from creatures for 20 s and they are still after you: 2× Zombie, Skeleton; /)
    assert.equal(decideWake(lasting, policy(), state()).reason, 'threat')
    const cornered = threat({ state: 'cornered', threats: zombies, weighing, health: 5, seconds: 8 })
    assert.match(describeEvent(cornered), /^Your body found no way to get away and is fighting, cornered: /)
    assert.equal(wakes(cornered), true)
    // Not again within the pause that being hurt has
    assert.equal(wakes(cornered, policy(), state({ lastHurtWake: NOW - 1000 })), false)
    const clear = threat({ state: 'clear', health: 14, seconds: 31, killed: ['Zombie', 'Zombie'], task: 't7' })
    assert.equal(describeEvent(clear), 'Nothing is after you any more; it took 31 s; died in it: 2× Zombie; health 14; task t7 starts again from the beginning')
    assert.equal(wakes(clear), false)
  })

  it('An event about another bot, or with a state it does not know, is nothing', () => {
    assert.equal(fromBridgeEvent({ event: 'bot.threat', time: NOW, data: { bot: 'Beta', state: 'fight', health: 20 } }, 'Alu', NOW), undefined)
    assert.equal(fromBridgeEvent({ event: 'bot.threat', time: NOW, data: { bot: 'Alu', state: 'dancing', health: 20 } }, 'Alu', NOW), undefined)
  })
})
