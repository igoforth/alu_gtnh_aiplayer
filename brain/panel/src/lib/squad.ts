// The squad this panel's bot leads (GET /api/squad): who is in it, what each is doing, the jobs between them and what is
// claimed. Asked every two seconds, whichever bot is shown. A bot that leads no squad answers null once, and is not asked
// again; its panel shows nothing about squads.

import { N_, _, t } from '@/i18n'
import { api } from './api'
import { apiUrl, botHref, shownBot } from './bot'
import { taskName } from './game'
import { createStore } from './store'

export interface SquadBot {
  id: string
  name: string
  role: 'leader' | 'member'
  /** Whether its brain is running, and when it last showed a sign of life. */
  running: boolean
  seenAt: number
  doing: { state: 'idle' | 'thinking' | 'task' | 'routine' | 'offline' | 'stuck'; detail?: string }
}

export interface SquadJob {
  id: number
  codename: string
  /** The name of the member it was given to. */
  to: string
  text: string
  state: 'open' | 'done' | 'failed' | 'canceled'
  at: number
  last?: { kind: 'progress' | 'question' | 'done' | 'failed' | 'trouble' | string; text: string; at: number }
  /** The member asked the leader something and has no answer yet. */
  waiting: boolean
  endedAt?: number
}

export interface SquadClaim {
  what: string
  by: string
  job?: number
  note?: string
  at: number
}

export interface SquadView {
  members: SquadBot[]
  jobs: SquadJob[]
  ended: SquadJob[]
  claims: SquadClaim[]
}

/** The squad; null until the first answer, and for a bot that leads none. */
export const squadStore = createStore<SquadView | null>(null)
export const useSquad = (): SquadView | null => squadStore.use()

const POLL_MS = 2000
let timer: ReturnType<typeof setInterval> | undefined
let last = ''

export async function refreshSquad(): Promise<void> {
  try {
    const { squad } = await api<{ squad: SquadView | null }>('GET', '/squad')
    if (!squad) return stopSquad()
    const key = JSON.stringify(squad)
    if (key === last) return
    last = key
    squadStore.set(squad)
    // The address names a bot that is no longer in the squad: show the leader
    if (shownBot() !== null && !squad.members.some(isShown)) location.replace(botHref(null, location.hash))
  } catch (e) {
    // A brain without the endpoint; anything else (the leader is restarting) is asked again
    if ((e as { status?: number }).status === 404) stopSquad()
  }
}

export function startSquad(): void {
  if (timer !== undefined) return
  timer = setInterval(() => !document.hidden && void refreshSquad(), POLL_MS)
  void refreshSquad()
}

export function stopSquad(): void {
  clearInterval(timer)
  timer = undefined
  last = ''
  squadStore.set(null)
}

/** How a bot of the squad is addressed: null for the leader, whose panel this is. */
export const addressOf = (bot: SquadBot): string | null => (bot.role === 'leader' ? null : bot.id)

/** Whether the panel shows this bot now. */
export const isShown = (bot: SquadBot): boolean => addressOf(bot) === shownBot()

/** A bot's skin picture. Without a version in the address: the browser asks each time the page loads. */
export const skinOf = (bot: SquadBot): string => apiUrl('/bot/skin.png', addressOf(bot))

export const jobsOf = (squad: SquadView, bot: SquadBot): SquadJob[] => squad.jobs.filter((j) => j.to.toLowerCase() === bot.name.toLowerCase())

const DOING: Record<SquadBot['doing']['state'], { tone: string; text: string }> = {
  idle: { tone: 'ok', text: N_('Idle') },
  thinking: { tone: 'think', text: N_('Thinking now') },
  task: { tone: 'body', text: N_('On a task') },
  routine: { tone: 'routine', text: N_('Running a routine') },
  offline: { tone: 'idle', text: N_('Not in the game') },
  stuck: { tone: 'bad', text: N_('API outage') },
}

/** What a bot is doing, in a few words; hint has the rest of it. */
export function doingOf(bot: SquadBot): { tone: string; text: string; hint?: string } {
  if (!bot.running) return { tone: 'bad', text: _('Its brain is not running') }
  const { state, detail } = bot.doing
  const known = DOING[state] ?? DOING.idle
  if (detail && state === 'task') return { tone: known.tone, text: taskName(detail) }
  if (detail && state === 'routine') return { tone: known.tone, text: detail }
  return { tone: known.tone, text: t(known.text), ...(detail ? { hint: detail } : {}) }
}

/** Whether there is something to stop. */
export const isBusy = (bot: SquadBot): boolean => bot.running && ['thinking', 'task', 'routine'].includes(bot.doing.state)
