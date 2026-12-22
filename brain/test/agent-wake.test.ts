import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { AgentEvent } from '../src/agent/events.ts'
import { describeEvent, fromBridgeEvent } from '../src/agent/events.ts'
import { DEFAULT_WAKE_TUNING, decideWake, mentions } from '../src/agent/wake.ts'
import type { WakePolicy, WakeState } from '../src/agent/wake.ts'

const NOW = 1_800_000_000_000

function policy(extra: Partial<WakePolicy> = {}): WakePolicy {
  return {
    botName: 'Alu',
    aliases: ['Aru', 'lulu'],
    owners: [],
    mode: 'mention',
    conversationWindowMs: 60_000,
    ...DEFAULT_WAKE_TUNING,
    ...extra,
  }
}

function state(extra: Partial<WakeState> = {}): WakeState {
  return { now: NOW, lastExchange: new Map(), lastHurtWake: 0, canceledBySelf: false, failureStreak: 0, botOnline: true, ...extra }
}

const chat = (player: string, message: string, time = NOW): AgentEvent => ({ type: 'chat', time, player, message, isBot: false })
const wakes = (ev: AgentEvent, p = policy(), s = state()) => decideWake(ev, p, s).wake

describe('wake policy: chat', () => {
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

  it("A player it has just talked with needn't say its name within the window; after the window he has to again", () => {
    const recent = state({ lastExchange: new Map([['steve', NOW - 30_000]]) })
    const old = state({ lastExchange: new Map([['steve', NOW - 61_000]]) })
    assert.equal(decideWake(chat('Steve', 'A little more to the left'), policy(), recent).reason, 'conversation')
    assert.equal(wakes(chat('Steve', 'A little more to the left'), policy(), old), false)
    // The window applies only to that player
    assert.equal(wakes(chat('Bob', 'A little more to the left'), policy(), recent), false)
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
