// Wake policy: whether an event should trigger a turn. A pure function that touches no outside state.
// Events that don't trigger one are put into "what happened recently" by the caller and shown to the model with the
// next turn.

import { THREAT_LASTING_S } from './events.ts'
import type { AgentEvent } from './events.ts'

export interface WakePolicy {
  botName: string
  aliases: string[]
  /** Owner list. When not empty, only players on it can give orders, and what others say is background only. */
  owners: string[]
  /**
   * mention: chat triggers only when its name is mentioned, or the talk line is listening for that player's reply;
   * all: every chat message triggers.
   */
  mode: 'mention' | 'all'
  /** Chat and whispers older than this (old messages replayed after a disconnect) are background only. */
  staleChatMs: number
  /** Being hurt triggers only when health afterwards is at most this value. */
  hurtWakeHealth: number
  /** Minimum interval between two triggers by being hurt. */
  hurtCooldownMs: number
  /** When nobody steps in, tasks failing more than this many times in a row no longer trigger by themselves. */
  maxFailureStreak: number
}

export const DEFAULT_WAKE_TUNING = {
  staleChatMs: 10 * 60_000,
  hurtWakeHealth: 6,
  hurtCooldownMs: 60_000,
  maxFailureStreak: 5,
} as const

export interface WakeState {
  now: number
  /**
   * Player name (lower case) → until when the talk line listens for their reply without its name (it asked to, when
   * it said or whispered something to them). An entry past its time counts for nothing.
   */
  listening: ReadonlyMap<string, number>
  /** When being hurt last triggered a turn; 0 if never. */
  lastHurtWake: number
  /**
   * Whether the bot (or the panel) caused this event itself by canceling a task. Only meaningful for "task canceled".
   */
  canceledBySelf: boolean
  /** How many times in a row tasks have failed up to this event (this one included). */
  failureStreak: number
  /** Whether the bot is online; undefined when unknown. */
  botOnline: boolean | undefined
}

export interface WakeDecision {
  wake: boolean
  /** The reason, for logs and tests. */
  reason:
    | 'mention'
    | 'listening'
    | 'all_chat'
    | 'whisper'
    | 'task_ended'
    | 'panel'
    | 'reminder'
    | 'watcher'
    | 'death'
    | 'low_health'
    | 'threat'
    | 'notice'
    | 'told'
    | 'worker'
    | 'todo'
    | 'helper'
    | 'player_join'
    | 'given'
    | 'not_owner'
    | 'not_addressed'
    | 'other_bot'
    | 'stale'
    | 'bot_offline'
    | 'self_canceled'
    | 'failure_streak'
    | 'background'
}

const yes = (reason: WakeDecision['reason']): WakeDecision => ({ wake: true, reason })
const no = (reason: WakeDecision['reason']): WakeDecision => ({ wake: false, reason })

/** With an empty owner list everyone counts; otherwise the name has to match (ignoring case). */
export function isOwner(player: string, owners: readonly string[]): boolean {
  if (owners.length === 0) return true
  const p = player.toLowerCase()
  return owners.some((o) => o.toLowerCase() === p)
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Whether this message mentions the bot. Names made of Latin letters and digits have to appear as a whole word ("Alu"
 * doesn't match "value"); other names, such as Chinese ones, match as substrings. Case is ignored in both.
 */
export function mentions(message: string, names: readonly string[]): boolean {
  for (const raw of names) {
    const name = raw.trim()
    if (name.length === 0) continue
    if (/^[A-Za-z0-9_]+$/.test(name)) {
      if (new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(name)}(?![A-Za-z0-9_])`, 'i').test(message)) return true
    } else if (message.toLowerCase().includes(name.toLowerCase())) {
      return true
    }
  }
  return false
}

type ChatEvent = Extract<AgentEvent, { type: 'chat' }>

/** Why a line of public chat counts as said to this bot, or null when it does not. */
function addressedBy(ev: ChatEvent, policy: WakePolicy, state: WakeState): 'all_chat' | 'mention' | 'listening' | null {
  if (policy.mode === 'all') return 'all_chat'
  if (mentions(ev.message, [policy.botName, ...policy.aliases])) return 'mention'
  const until = state.listening.get(ev.player.toLowerCase())
  if (until !== undefined && state.now <= until) return 'listening'
  return null
}

/**
 * Whether a line of public chat that was just said is said to this bot, whoever said it: a player who may not give it
 * orders and another bot count too. This is what the body turns to look at; whether to take a turn is decideWake's.
 */
export function addressed(ev: ChatEvent, policy: WakePolicy, state: WakeState): boolean {
  if (ev.player.toLowerCase() === policy.botName.toLowerCase()) return false
  if (state.botOnline === false || state.now - ev.time > policy.staleChatMs) return false
  return addressedBy(ev, policy, state) !== null
}

export function decideWake(ev: AgentEvent, policy: WakePolicy, state: WakeState): WakeDecision {
  switch (ev.type) {
    case 'chat': {
      if (ev.isBot) return no('other_bot')
      if (!isOwner(ev.player, policy.owners)) return no('not_owner')
      if (state.botOnline === false) return no('bot_offline')
      if (state.now - ev.time > policy.staleChatMs) return no('stale')
      const why = addressedBy(ev, policy, state)
      return why === null ? no('not_addressed') : yes(why)
    }
    case 'whisper': {
      // A whisper from another bot (or from itself) doesn't wake it: two bots whispering to each other would go back
      // and forth without end
      if (ev.mate) return state.botOnline === false ? no('bot_offline') : ev.wake ? yes('whisper') : no('background')
      if (ev.isBot === true || ev.from.toLowerCase() === policy.botName.toLowerCase()) return no('other_bot')
      if (!isOwner(ev.from, policy.owners)) return no('not_owner')
      if (state.botOnline === false) return no('bot_offline')
      if (state.now - ev.time > policy.staleChatMs) return no('stale')
      return yes('whisper')
    }
    case 'task_ended': {
      if (ev.task.state === 'canceled' && state.canceledBySelf) return no('self_canceled')
      if (ev.task.state === 'failed' && state.failureStreak > policy.maxFailureStreak) return no('failure_streak')
      return yes('task_ended')
    }
    case 'panel_command':
      return yes('panel')
    case 'reminder':
      return yes('reminder')
    case 'watcher':
      return yes('watcher')
    case 'death':
      return yes('death')
    case 'hurt': {
      if (ev.health > policy.hurtWakeHealth) return no('background')
      if (state.now - state.lastHurtWake < policy.hurtCooldownMs) return no('background')
      return yes('low_health')
    }
    // The body deals with what comes after it by itself. The work line is woken where that is not working out:
    // cornered, or still getting away after a while (both under the same pause as being hurt)
    case 'threat': {
      const stuck = ev.state === 'cornered' || (ev.state === 'evade' && (ev.seconds ?? 0) >= THREAT_LASTING_S)
      if (!stuck || state.now - state.lastHurtWake < policy.hurtCooldownMs) return no('background')
      return yes('threat')
    }
    case 'notice':
      return ev.wake ? yes('notice') : no('background')
    // Exchanges between the two lines: jobs, reports and questions all have to be handled; "you were stopped" is only
    // for its information and gets no turn of its own
    case 'told':
      return yes('told')
    // Words the work line leaves while still waiting for its own task or routine are background only: they wait for
    // no reply (it carries on by itself when the task ends), so the talk line needn't spend a turn on them. So is an
    // ordinary report midway, unless the talk line asked for every report of this job when it handed it over (heard,
    // set by agent/lines.ts). What always wakes the talk line is a question, the words it leaves when it stops, and
    // trouble
    case 'worker':
      return ev.kind === 'progress' || (ev.kind === 'report' && ev.heard !== true) ? no('background') : yes('worker')
    case 'halted':
      return no('background')
    // The to-do list still has open items: the program wakes the work line (sent only when it has stopped)
    case 'todo':
      return yes('todo')
    // From another bot of the squad: what needs an answer or a decision wakes the line it is for (store/squad.ts decides)
    // A helper has finished: the line that sent it has to decide what to do with what it handed back
    case 'helper':
      return yes('helper')
    // Someone joined: a real person wakes the talk line once (whether to say hello is up to it). agent/lines.ts has
    // already decided whether to wake and written it in wake: not for another bot, not when the same person rejoins
    // within 10 minutes, and when the body is offline automatically the event is handed over only once it is online.
    // Old events replayed after a disconnect don't wake it either
    case 'player_join':
      if (ev.isBot === true || ev.wake !== true) return no('background')
      if (state.now - ev.time > policy.staleChatMs) return no('stale')
      return yes('player_join')
    // Someone handed it things: the talk line decides what they are for, as it does when the same person speaks
    case 'given':
      if (ev.isBot === true || !isOwner(ev.from, policy.owners)) return no('background')
      if (state.now - ev.time > policy.staleChatMs) return no('stale')
      return yes('given')
    // The batch that was dropped off and left is done and the circuit was changed back (or wasn't): she only needs to
    // know, there is nothing for her to do
    case 'machine_circuit':
    case 'task_started':
    case 'bot_message':
    case 'spawned':
    case 'despawned':
    case 'player_leave':
    case 'server_stopping':
      return no('background')
  }
}
