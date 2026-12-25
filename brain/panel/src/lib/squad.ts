// The squad this panel's bot leads (GET /api/squad): who is in it and what each is doing, and, when the game server runs
// the squad itself, every member it keeps, running or not. Asked every two seconds, whichever bot is shown. A bot that
// leads no squad answers null once, and is not asked again; its panel shows nothing about squads.

import { N_, _, t } from '@/i18n'
import { api } from './api'
import { apiUrl, shownBot, showBot } from './bot'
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
  /** Which of the game server's members it is (SquadIdentity.id); none for a brain someone started by hand. */
  identity?: string
}

/** A member the game server keeps: its brain is started and ended there (POST /api/squad/start, /api/squad/stop). */
export interface SquadIdentity {
  id: string
  name: string
  job?: string
  skin?: string
  state: 'stopped' | 'starting' | 'running' | 'restarting' | 'stopping' | 'failed'
  createdAt: number
  lastStartedAt?: number
  botOnline?: boolean
  error?: string
}

export interface SquadView {
  members: SquadBot[]
  /** Only when the game server runs the squad: how many members may run at once, how many do, and all it keeps. */
  managed?: { max: number; running: number; identities: SquadIdentity[] }
}

/** What a bot is doing, in a few words; hint has the rest of it. */
export interface BotDoing {
  tone: string
  text: string
  hint?: string
}

/** The squad; null until the first answer, and for a bot that leads none. */
export const squadStore = createStore<SquadView | null>(null, 'shared')
export const useSquad = (): SquadView | null => squadStore.use()

const POLL_MS = 2000
let timer: ReturnType<typeof setInterval> | undefined
let last = ''

export async function refreshSquad(): Promise<void> {
  try {
    const { squad } = await api<{ squad: SquadView | null }>('GET', '/squad')
    if (!squad) return stopSquad()
    const key = JSON.stringify(squad)
    if (key !== last) {
      last = key
      squadStore.set(squad)
    }
    // The address names a bot that is not in the squad (it left, or Back led to one that had): show the leader
    if (shownBot() !== null && !squad.members.some(isShown)) showBot(null, location.hash, 'replace')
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

const DOING: Record<SquadBot['doing']['state'], { tone: string; text: string }> = {
  idle: { tone: 'ok', text: N_('Idle') },
  thinking: { tone: 'think', text: N_('Thinking now') },
  task: { tone: 'body', text: N_('On a task') },
  routine: { tone: 'routine', text: N_('Running a routine') },
  offline: { tone: 'idle', text: N_('Not in the game') },
  stuck: { tone: 'bad', text: N_('API outage') },
}

export function doingOf(bot: SquadBot): BotDoing {
  if (!bot.running) return { tone: 'bad', text: _('Its brain is not running') }
  const { state, detail } = bot.doing
  const known = DOING[state] ?? DOING.idle
  if (detail && state === 'task') return { tone: known.tone, text: taskName(detail) }
  if (detail && state === 'routine') return { tone: known.tone, text: detail }
  return { tone: known.tone, text: t(known.text), ...(detail ? { hint: detail } : {}) }
}

/** The game server's entry for a bot of the squad; undefined for the leader and for a brain started by hand. */
export function identityOf(squad: SquadView, bot: SquadBot): SquadIdentity | undefined {
  if (bot.role === 'leader') return undefined
  const identities = squad.managed?.identities ?? []
  return (
    identities.find((m) => m.id === bot.identity) ??
    (bot.identity === undefined ? identities.find((m) => m.name.toLowerCase() === bot.name.toLowerCase()) : undefined)
  )
}

/** The members the game server keeps whose brain has never joined the squad: there is nothing of them to show yet but that they exist. */
export function unjoined(squad: SquadView): SquadIdentity[] {
  const joined = new Set(squad.members.map((bot) => identityOf(squad, bot)?.id))
  return (squad.managed?.identities ?? []).filter((m) => !joined.has(m.id))
}

/** Whether the game server has a process for it now. */
export const hasProcess = (m: SquadIdentity): boolean => m.state !== 'stopped' && m.state !== 'failed'

const PROCESS: Record<SquadIdentity['state'], { tone: string; text: string }> = {
  stopped: { tone: 'idle', text: N_('Not started') },
  starting: { tone: 'think', text: N_('Starting') },
  running: { tone: 'ok', text: N_('Running') },
  restarting: { tone: 'warn', text: N_('Restarting') },
  stopping: { tone: 'idle', text: N_('Stopping') },
  failed: { tone: 'bad', text: N_('Keeps failing to start') },
}

/** Whether a member's brain runs, in a few words; hint: why it failed. */
export function processOf(m: SquadIdentity): BotDoing {
  const known = PROCESS[m.state] ?? PROCESS.stopped
  return { tone: known.tone, text: t(known.text), ...(m.error ? { hint: m.error } : {}) }
}

/** Whether there is something to stop. */
export const isBusy = (bot: SquadBot): boolean => bot.running && ['thinking', 'task', 'routine'].includes(bot.doing.state)
