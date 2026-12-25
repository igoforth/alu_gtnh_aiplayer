// Builds the user message for each turn: events to handle + background + a snapshot of the current state.

import type { BridgeApi } from '../bridge/api.ts'
import { BridgeError } from '../bridge/protocol.ts'
import { N_, _, t } from '../i18n/agent.ts'
import type { Message } from '../llm/index.ts'
import type { PlannerStore } from '../planner/store.ts'
import { manualInText, manualVersion } from '../store/manuals.ts'
import type { Manual } from '../store/manuals.ts'
import { formatServerInfo, formatStatus } from '../tools/format.ts'
import { eventLine } from './events.ts'
import type { AgentEvent } from './events.ts'
import { atMost, errorText, joined, localDateKey } from '../util.ts'

export interface Snapshot {
  text: string
  /** Whether the bot is online; undefined when the bridge is down. */
  online: boolean | undefined
  /** This snapshot confirms that the body is online with no running or queued task. */
  bodyIdle: boolean
}

export interface PendingReminder {
  dueAt: number
  note: string
  /** Which line set it (the talk line when absent). */
  line?: 'talk' | 'work'
}

export interface ActiveWatcherSummary {
  id: string
  note: string
  mode: 'once' | 'edge'
  kind: string
  label?: string
}

const WEEKDAYS = [N_('Sunday'), N_('Monday'), N_('Tuesday'), N_('Wednesday'), N_('Thursday'), N_('Friday'), N_('Saturday')]

const pad = (n: number): string => String(n).padStart(2, '0')

/** The host clock's zone as an offset from UTC: "UTC", "UTC+02:00", "UTC-03:30". */
function zoneLabel(d: Date): string {
  const east = -d.getTimezoneOffset()
  const abs = Math.abs(east)
  return east === 0 ? 'UTC' : `UTC${east > 0 ? '+' : '-'}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

/** The host's local date and time with its zone, so the model can tell a person which clock it reads. */
export function realTime(now: number): string {
  const d = new Date(now)
  const time = `${localDateKey(now)} ${pad(d.getHours())}:${pad(d.getMinutes())} ${zoneLabel(d)}`
  return _('{{time}} ({{weekday}})', { time, weekday: t(WEEKDAYS[d.getDay()]!) })
}

/**
 * Snapshot of the current state: position, health, inventory summary, current task and queue, online players,
 * reminders, to-do list, time. Parts that couldn't be obtained are stated as such.
 */
export async function buildSnapshot(
  bridge: BridgeApi,
  botName: string,
  reminders: readonly PendingReminder[],
  now: number,
  /** The to-do list lines (todoText in shown.ts); left out when it is an empty string. */
  todo = '',
  activeWatchers: readonly ActiveWatcherSummary[] = [],
): Promise<Snapshot> {
  const [status, info] = await Promise.allSettled([bridge.botStatus(botName), bridge.serverInfo()])
  const body = status.status === 'fulfilled' ? status.value : undefined
  const failure: unknown = status.status === 'rejected' ? status.reason : undefined
  const code = failure instanceof BridgeError ? failure.code : ''
  const notInGame = code === 'not_found' || code === 'offline'
  const online = body ? body.online === true : notInGame ? false : undefined
  const text = joined('\n', [
    body
      ? formatStatus({ ...body, name: body.name ?? botName })
      : code === 'disconnected'
        ? _('The brain is not connected to the game server right now (the bridge is down). Nothing in the game can be done and nothing can be said until it reconnects.')
        : notInGame
          ? `${botName}: OFFLINE (not in the game world; nothing can be done until it is brought online)`
          : _('Could not get your own status: {{error}}', { error: errorText(failure) }),
    (info.status === 'fulfilled' && formatServerInfo(info.value, botName, body?.dim)) || undefined,
    firstFive('Pending reminders', reminders, (r) => _('"{{note}}" in {{minutes}} min', { note: r.note, minutes: Math.max(0, Math.round((r.dueAt - now) / 60_000)) })),
    firstFive('Active watchers', activeWatchers, (w) => `${w.id}${w.label ? ` [${w.label}]` : ''} (${w.kind}/${w.mode}): "${w.note}"`),
    todo || undefined,
    `Real time: ${realTime(now)}`,
  ])
  return { text, online, bodyIdle: body !== undefined && online === true && !body.task && !body.queue?.length }
}

/** One line naming the first five of a list, and how many there are in all when that isn't all of them. */
function firstFive<T>(title: string, list: readonly T[], text: (item: T) => string): string | undefined {
  if (list.length === 0) return undefined
  return `${title}: ${list.slice(0, 5).map(text).join(_('; '))}${list.length > 5 ? _(' ({{count}} in all)', { count: list.length }) : ''}`
}

/** When there are too many background events, keep only this many of the most recent. */
export const BACKGROUND_SHOWN = 30

/**
 * The last sentence of the talk line's message each turn: who spoke to it in this turn and where, and who can see the
 * text it writes. Placed last, closest to where it starts writing, so even a small model gets it right
 * (the text it writes doesn't enter the game and is only for the owner on the panel; speaking in the game takes say
 * or whisper).
 */
export function talkClosing(events: readonly AgentEvent[]): string {
  const unique = (names: string[]): string[] => [...new Map(names.map((n) => [n.toLowerCase(), n])).values()]
  const chatters = unique(events.flatMap((e) => (e.type === 'chat' ? [e.player] : [])))
  const whisperers = unique(events.flatMap((e) => (e.type === 'whisper' ? [e.from] : [])))
  const panel = events.some((e) => e.type === 'panel_command')
  const inGame = [
    chatters.length > 1 && _('{{names}} spoke to you in the game chat. To answer them, use say (everyone sees it) or whisper (only that person sees it); they cannot see text you only write.', { names: chatters.join(_(', ')) }),
    chatters.length === 1 && _('{{name}} spoke to you in the game chat. To answer them, use say (everyone sees it) or whisper (only that person sees it); they cannot see text you only write.', { name: chatters[0]! }),
    whisperers.length > 1 && _('{{names}} whispered to you in the game. To answer them, use whisper or say; they cannot see text you only write.', { names: whisperers.join(_(', ')) }),
    whisperers.length === 1 && _('{{name}} whispered to you in the game. To answer them, use whisper or say; they cannot see text you only write.', { name: whisperers[0]! }),
  ]
  const nobody = chatters.length + whisperers.length === 0
  return joined(' ', [
    _('[Who is talking to you]'),
    ...inGame,
    panel && (nobody ? _('Your owner said this on the panel and can see the text you write.') : _('The message on the panel is from your owner, who can see the text you write.')),
    nobody && !panel && _('No one spoke to you this turn. Only your owner, on the panel, sees the text you write; people in the game do not. To speak in the game, use say or whisper.'),
  ])
}

/**
 * closing: the sentence placed last (the talk line's talkClosing). changes: what changed later in memory, manuals and
 * base methods (shown.ts), placed before the state: old state gets removed, and this must not go with it.
 */
export function composeTurnMessage(
  triggers: readonly AgentEvent[],
  background: readonly AgentEvent[],
  snapshot: string,
  now: number,
  closing?: string,
  changes?: string,
): string {
  const linesOf = (events: readonly AgentEvent[]): string[] => events.map((e) => eventLine(e, now))
  const skipped = background.length - BACKGROUND_SHOWN
  return joined('\n\n', [
    `${_('[For you to handle]')}\n${linesOf(triggers).join('\n')}`,
    background.length > 0 &&
      joined('\n', [
        _('[Recent events (background only; no response needed)]'),
        skipped > 0 && (skipped === 1 ? _('(1 earlier one left out)') : _('({{count}} earlier ones left out)', { count: skipped })),
        linesOf(background.slice(-BACKGROUND_SHOWN)),
      ]),
    changes,
    `${_('[Current state]')}\n${snapshot}`,
    closing,
  ])
}

/**
 * Events that arrive halfway through a turn (someone spoke, a task ended, a routine has a result: those that would
 * otherwise start another turn): joined after the tool results just completed, so the model sees them within this
 * turn. Same format as "things you need to handle" at the start (with where the speaker stands and what they point
 * at).
 */
export function composeArrivals(events: readonly AgentEvent[], now: number, closing?: string): string {
  return `${_('[For you to handle (arrived while you were on your last step)]')}\n${events.map((e) => eventLine(e, now)).join('\n')}${closing !== undefined ? `\n\n${closing}` : ''}`
}

/**
 * Which manuals' original text is still complete in this conversation.
 * Only complete ones in read_manual results count: those shortened by history compaction don't, and neither do those
 * the owner changed later (version mismatch). In both cases the model has no usable text and has to read the manual
 * again.
 */
export function manualsInContext(messages: readonly Message[], manuals: readonly Manual[]): string[] {
  const current = new Map(manuals.map((m) => [m.name, manualVersion(m)]))
  const found = new Set(
    messages
      .flatMap((m) => (m.role === 'user' ? m.content : []))
      .map((part) => (part.type === 'tool_result' && !part.isError ? manualInText(part.content) : undefined))
      .filter((seen) => seen !== undefined && current.get(seen.name) === seen.version)
      .map((seen) => seen?.name),
  )
  return manuals.filter((m) => found.has(m.name)).map((m) => m.name)
}

/**
 * The line about manuals in "current state". Returns an empty string when there are no manuals.
 * The talk line doesn't do the work itself and needs no "read before you act": it is only mentioned when one it read
 * is still there.
 */
export function manualStatusLine(manuals: readonly Manual[], inContext: readonly string[], line: 'talk' | 'work' = 'work'): string {
  if (manuals.length === 0) return ''
  const names = inContext.join(_(', '))
  if (line === 'talk') return inContext.length > 0 ? _('Manuals: the text of {{names}} is still in this conversation.', { names }) : ''
  if (inContext.length === 0) return _("Manuals: no manual's text is in this conversation right now; read_manual before you start a kind of job.")
  if (inContext.length === manuals.length) return _('Manuals: the text of every manual is still in this conversation; no need to read them again.')
  return _('Manuals: the text of {{names}} is still in this conversation, so no need to read it again; read_manual the others before you use them.', { names })
}

/** How many saved plans "current state" names, and how much of each name. */
export const SAVED_PLAN_NAMES = 6
export const SAVED_PLAN_NAME_CHARS = 40
/** How long a turn waits for the plan folder to be read; past that it shows what the last read found. */
const SAVED_PLANS_WAIT_MS = 300

/**
 * The line about saved production plans in "current state": how many calculated analyses there are and the names
 * of the newest. Empty when there are none, when there is no planner, or when the folder cannot be read.
 */
export async function savedPlansLine(store: Pick<PlannerStore, 'summaries' | 'latestSummaries'> | undefined, waitMs = SAVED_PLANS_WAIT_MS): Promise<string> {
  if (!store) return ''
  try {
    const all = (await atMost(waitMs, store.summaries())) ?? store.latestSummaries()
    const plans = all.filter((plan) => plan.outcome === 'calculated')
    const count = plans.length
    if (count === 0) return ''
    // A name is whatever the project's author typed: keep it on one line and inside its quotes
    const whole = plans.map((plan) => (plan.namePreview ?? '').replace(/[\s\p{Cc}]+/gu, ' ').replaceAll('"', "'").trim())
    const cut = whole.map((name) => (name.length > SAVED_PLAN_NAME_CHARS ? `${name.slice(0, SAVED_PLAN_NAME_CHARS - 1)}…` : name))
    const names = [...new Set(cut.filter((name) => name.length > 0))].slice(0, SAVED_PLAN_NAMES)
    if (names.length === 0) return _('Saved production plans: {{count}}. planner list shows them all with ids, read opens one.', { count })
    return _('Saved production plans: {{count}}. Newest: {{names}}. planner list shows them all with ids, read opens one.', { count, names: names.map((name) => `"${name}"`).join(_(', ')) })
  } catch {
    return ''
  }
}
