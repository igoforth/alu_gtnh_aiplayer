// The panel's live data: asks the brain on a timer, shapes the answers the way the pages use them, and lets the
// components that read it re-render when it changes.
//   status   what it is doing now: each line's model state, routine and body task. Asked every second.
//   overview connection, the providers and models, today's usage, unread feedback, reminders. Every four seconds.
//   live     it in the game: health, position, inventory, the open screen, players nearby. Every two seconds while the
//            "Now" page is open, every five otherwise; not asked while the page is in the background.
//   todo     the todo list the two lines and the owner share. With the overview, every four seconds; after an edit on
//            the panel, the list the edit returned.
// A brain without /api/status (404) gets one put together from /api/overview: busy / idle / outage, no step numbers.

import { useSyncExternalStore } from 'react'
import { N_, _, t } from '@/i18n'
import { api } from './api'
import { apiUrl } from './bot'
import { LINE_NAMES } from './logmodel'
import { aboutBot, createStore } from './store'
import type { AgentView, Live, Overview, Routine, StatusView, TodoList } from './types'

export interface PanelState {
  /** The shaped status; null until the first answer. */
  status: StatusView | null
  overview: Overview | null
  live: Live | null
  /** Why the last /api/live failed (null once it answers again). */
  liveError: string | null
  /** The todo list; null until the first answer. */
  todo: TodoList | null
  /** Why the brain could not be reached the last time; cleared once it answers. */
  error: string | null
  /** Since when (the brain's clock) it cannot be reached; null while it answers. What the pages show meanwhile is stale. */
  lostAt: number | null
  /** How far the browser's clock is from the brain's (ms): "for N seconds" is counted on the brain's clock. */
  skew: number
}

export const panelStore = createStore<PanelState>({ status: null, overview: null, live: null, liveError: null, todo: null, error: null, lostAt: null, skew: 0 })

const update = (patch: Partial<PanelState>) => panelStore.set((s) => ({ ...s, ...patch }))

/** The panel's live data in a component; it re-renders on every change. */
export const usePanel = (): PanelState => panelStore.use()

/** The time on the brain's side (for "thinking for N seconds", whatever the browser's clock says). */
export const serverNow = (): number => Date.now() + panelStore.get().skew

/** Where the bot's skin picture is: the address changes with the picture. Null when it has none to fetch. */
export function botSkin(overview: Overview | null | undefined): string | null {
  const hash = overview?.bot?.skinPicture
  return typeof hash === 'string' && hash !== '' ? apiUrl(`/bot/skin.png?v=${encodeURIComponent(hash)}`) : null
}

const currentBotSkin = (): string | null => botSkin(panelStore.get().overview)

/** botSkin in a component, which re-renders only when the picture changes. */
export const useBotSkin = (): string | null => useSyncExternalStore(panelStore.subscribe, currentBotSkin, currentBotSkin)

// The talk and work lines have the same names as the brain's titles (which are Chinese), so the panel names the lines
// it knows itself and uses the brain's title only for others.
const AGENT_LABELS: Record<string, string> = { ...LINE_NAMES, main: N_('Brain') }
const AGENT_HINTS: Record<string, string> = {
  talk: N_('Listens to people, replies and looks things up; does not operate the body'),
  helper: N_(
    "The part of the talk line's mind sent off to think about one thing: it only looks things up and changes nothing, then hands back to the talk line",
  ),
  work: N_('The line that operates the body: tasks and routines belong to it'),
  main: N_('Talking and working are one line for now'),
}

type AgentRef = AgentView | { agent?: string; title?: string; name?: string } | string | null | undefined
const agentKey = (a: AgentRef): string => (typeof a === 'string' ? a : String(a?.agent ?? ''))

/** A line's name for people: the panel's own for the lines it knows, the brain's title for others. */
export function agentLabel(a: AgentRef): string {
  const known = AGENT_LABELS[agentKey(a)]
  if (known) return t(known)
  if (typeof a === 'object' && a) return a.title || a.name || String(a.agent ?? '')
  return String(a ?? '')
}
export const agentHint = (a: AgentRef): string => {
  const hint = AGENT_HINTS[agentKey(a)]
  return hint ? t(hint) : ''
}

export type EnvTone = 'prod' | 'test' | 'other' | 'none'

/**
 * Which server this panel is connected to: { name, rules, tone }. The owner may have two panels open (test and
 * production) and must not mix them up, so the name is at the top of the status area and in the tab's title and icon;
 * production is a striking red. tone: prod (the name says 正式, 生产, 主服, prod, live…), test (测试, 开发, test, dev…),
 * other, or none (not named yet).
 */
export function environmentOf(status: StatusView | null = panelStore.get().status): { name: string; rules: string; tone: EnvTone } {
  const env = status?.environment
  const name = typeof env?.name === 'string' ? env.name.trim() : ''
  return { name, rules: typeof env?.rules === 'string' ? env.rules : '', tone: envTone(name) }
}

/**
 * What to call the loaded world where the panel says whose a store is: the owner's name for it, else the save's name,
 * else the start of its id. null when the game's mod does not report its world.
 */
export function worldLabel(status: StatusView | null = panelStore.get().status): string | null {
  const world = status?.world
  if (!world) return null
  return environmentOf(status).name || world.name?.trim() || world.id.slice(0, 8)
}

export function envTone(name: string): EnvTone {
  if (!name) return 'none'
  if (/正式|生产|主服|线上|prod|live|main/i.test(name)) return 'prod'
  if (/测试|开发|试验|实验|本地|test|dev|staging|local/i.test(name)) return 'test'
  return 'other'
}

/**
 * Whether it is in the game, and why not: { online, why }. why: 'idle' nobody is around and it left by itself (it comes
 * back when someone does); 'owner' the owner took it offline; 'gone' the owner wants it online but it is not (kicked,
 * dropped, just connected and not called in yet); null while online.
 */
export function presenceOf(s: PanelState = panelStore.get()): { online: boolean; why: 'idle' | 'owner' | 'gone' | null } {
  const online = s.live?.online === true || s.overview?.bot?.status?.online === true
  if (online) return { online, why: null }
  if (bodyAgent(s.status)?.body?.awayIdle === true) return { online, why: 'idle' }
  if (s.overview?.bot?.wantOnline === false) return { online, why: 'owner' }
  return { online, why: 'gone' }
}

/** The line that has the body (routines and tasks hang under it): the one with a body, otherwise the last one. */
export function bodyAgent(status: StatusView | null | undefined): AgentView | undefined {
  const agents = status?.agents ?? []
  return agents.find((a) => a.body !== undefined && a.body !== null) ?? agents[agents.length - 1]
}

interface LegacyRoutine {
  id: string
  name?: string
  status?: string
  startedAt: number
  endedAt?: number
  calls?: number
  actions?: number
  recent?: { ok?: boolean }[]
  current?: { tool: string; input?: string; since?: number }
  ending?: unknown
  endingText?: string
  logs?: unknown[]
}

function routineFromLegacy(r: LegacyRoutine | undefined): Routine | null {
  if (!r) return null
  return {
    id: r.id,
    ...(r.name !== undefined ? { name: r.name } : {}),
    ...(r.status !== undefined ? { status: r.status } : {}),
    startedAt: r.startedAt,
    ...(r.endedAt !== undefined ? { endedAt: r.endedAt } : {}),
    calls: r.calls ?? 0,
    tasks: r.actions ?? 0,
    errors: (r.recent ?? []).filter((c) => !c.ok).length,
    ...(r.current ? { waiting: `${r.current.tool} ${r.current.input ?? ''}`.trim() } : {}),
    ...(r.current?.since !== undefined ? { waitingSince: r.current.since } : {}),
    ending: r.ending,
    ...(r.endingText !== undefined ? { endingText: r.endingText } : {}),
    recent: r.recent ?? [],
    logs: r.logs ?? [],
  }
}

/** A brain without /api/status: put one together from the overview. */
function statusFromOverview(o: Overview): StatusView {
  const a = (o.agent ?? {}) as { outage?: AgentView['model']['outage']; busy?: boolean; lastCall?: unknown; pending?: number; routine?: LegacyRoutine }
  const routine = routineFromLegacy(a.routine)
  const running = routine?.status === 'running'
  const model: AgentView['model'] = {
    state: a.outage ? 'outage' : a.busy ? 'thinking' : 'idle',
    provider: o.provider?.label ?? null,
    model: o.provider?.modelLabel ?? null,
  }
  if (a.outage) model.outage = a.outage
  if (a.lastCall) model.lastCall = a.lastCall
  const connected = o.bridge?.state === 'connected'
  const online = o.bot?.status?.online === true
  return {
    time: o.time ?? Date.now(),
    source: 'overview',
    agents: [
      {
        agent: 'main',
        name: o.bot?.name ?? '',
        model,
        turn: null,
        pending: a.pending ?? 0,
        routine: running ? routine : null,
        lastRoutine: running ? null : routine,
        body: {
          online,
          task: o.tasks?.active ?? null,
          queue: o.tasks?.queue ?? [],
          ...(connected ? (online ? {} : { error: o.bot?.error ?? _('It is not online') }) : { error: _('Not connected to the game') }),
        },
      },
    ],
  }
}

interface RawStatus {
  time: number
  environment?: StatusView['environment']
  world?: StatusView['world']
  helpers?: StatusView['helpers']
  agents?: (Partial<AgentView> & { agent: string })[]
}

function normalizeStatus(raw: RawStatus): StatusView {
  return {
    time: raw.time,
    source: 'status',
    // Which world this brain is in (the name and rules the owner gave it; the save's name while the owner gave none)
    environment: raw.environment ?? null,
    world: raw.world ?? null,
    // Helpers the talk line sent off: thinking, recently ended, the model they use (null on brains without helpers)
    helpers: raw.helpers ?? null,
    agents: (raw.agents ?? []).map((a) => ({ ...a, model: a.model ?? { state: 'idle' }, turn: a.turn ?? null, pending: a.pending ?? 0 })),
  }
}

function reached(): void {
  if (panelStore.get().lostAt !== null || panelStore.get().error !== null) update({ error: null, lostAt: null })
}

function failed(e: unknown): void {
  const err = e as { status?: number; message?: string }
  if (err.status === 401) return
  const s = panelStore.get()
  update({ error: err.message ?? String(e), lostAt: s.lostAt ?? serverNow() })
}

let statusSupported = true
let timers: ReturnType<typeof setInterval>[] = []
let running = false

async function pollStatus(): Promise<void> {
  if (!running) return
  try {
    if (statusSupported) {
      try {
        const raw = await api<RawStatus>('GET', '/status')
        const skew = typeof raw.time === 'number' ? raw.time - Date.now() : panelStore.get().skew
        update({ skew, status: normalizeStatus(raw) })
        reached()
        return
      } catch (e) {
        if ((e as { status?: number }).status !== 404) throw e
        // This brain has no /api/status yet: from now on, put it together from the overview
        statusSupported = false
      }
    }
    const overview = panelStore.get().overview
    if (overview) update({ status: statusFromOverview(overview) })
  } catch (e) {
    failed(e)
  }
}

async function pollOverview(): Promise<void> {
  if (!running) return
  try {
    const o = await api<Overview>('GET', '/overview')
    const s = panelStore.get()
    const patch: Partial<PanelState> = { overview: o }
    if ((!statusSupported || s.status === null) && typeof o.time === 'number') patch.skew = o.time - Date.now()
    if (!statusSupported) patch.status = statusFromOverview(o)
    update(patch)
    reached()
  } catch (e) {
    failed(e)
  }
}

async function pollTodo(): Promise<void> {
  if (!running || document.hidden) return
  try {
    setTodo(await api<TodoList>('GET', '/todo'))
  } catch (e) {
    // This brain has no todo list (404): treat it as empty
    if ((e as { status?: number }).status === 404) setTodo({ available: false, counts: { open: 0, waiting: 0, done: 0 }, items: [] })
  }
}

let todoKey = ''
/** Takes a new todo list; one equal to the last is ignored (a form being filled in is not re-rendered for nothing). */
export function setTodo(data: TodoList): void {
  const key = JSON.stringify(data)
  if (key === todoKey) return
  todoKey = key
  update({ todo: data })
}

/** Edits the todo list (an edit on the panel is the owner's): POST /api/todo returns the whole list after it. */
export async function editTodo<T extends { counts: TodoList['counts']; items: TodoList['items'] }>(edit: Record<string, unknown>): Promise<T> {
  const res = await api<T>('POST', '/todo', edit)
  setTodo({ available: true, counts: res.counts, items: res.items })
  return res
}

/** Asks for the todo list again now (after an edit was refused: most likely it just changed elsewhere). */
export const refreshTodo = (): Promise<void> => pollTodo()

export async function removeTodo(id: number): Promise<unknown> {
  const res = await api('DELETE', '/todo', { id })
  await pollTodo()
  return res
}

/** While the "Now" page is open the game view is asked every two seconds; elsewhere only the status area uses it. */
let liveEveryMs = 5000
let lastLiveAt = 0

async function pollLive(): Promise<void> {
  if (!running || document.hidden) return
  lastLiveAt = Date.now()
  try {
    update({ live: await api<Live>('GET', '/live'), liveError: null })
  } catch (e) {
    const err = e as { status?: number; message?: string }
    if (err.status === 401) return
    update({ liveError: err.message ?? String(e) })
  }
}

/** After doing something that changes the state, ask again right away instead of waiting for the next tick. */
export async function refresh(): Promise<void> {
  await Promise.all([pollOverview(), pollLive(), pollTodo()])
  await pollStatus()
}

export function watchLiveClosely(on: boolean): void {
  liveEveryMs = on ? 2000 : 5000
  if (on && running) void pollLive()
}

function onVisible(): void {
  if (!document.hidden && running) void refresh()
}

export function startPolling(): void {
  if (running) return
  running = true
  void refresh()
  timers = [
    setInterval(() => !document.hidden && void pollStatus(), 1000),
    setInterval(() => {
      if (document.hidden) return
      void pollOverview()
      void pollTodo()
    }, 4000),
    setInterval(() => Date.now() - lastLiveAt >= liveEveryMs - 100 && void pollLive(), 1000),
  ]
  document.addEventListener('visibilitychange', onVisible)
}

export function stopPolling(): void {
  running = false
  for (const timer of timers) clearInterval(timer)
  timers = []
  document.removeEventListener('visibilitychange', onVisible)
}

// Another bot is shown: what was learned about the one before goes, and the asking starts over for this one
aboutBot(() => {
  const was = running
  stopPolling()
  statusSupported = true
  todoKey = ''
  lastLiveAt = 0
  if (was) startPolling()
})

/** What /api/work/stop did, or the routine and tasks stopped one by one on brains without it. */
export interface StopAllResult {
  turn: boolean
  /** The routine it stopped: its id, true when the brain did not say which, null when none ran. */
  routine: string | true | null
  tasks: number
  helpers: number
  whole: boolean
}

// ── Stepping in: stop the routine, cancel tasks, stop everything, online and offline, switch models ──

export const actions = {
  stopRoutine: () => api('POST', '/routine/stop', {}),
  cancelTask: (id?: string) => api('POST', '/tasks/cancel', id ? { id } : {}),
  /**
   * Stop everything: interrupt the step the work line is thinking about, stop the routine, cancel what the body is doing
   * and has queued. Brains without the endpoint (404): stop the routine and cancel the tasks one by one (the step being
   * thought about cannot be interrupted there).
   */
  async stopAll(): Promise<StopAllResult> {
    try {
      const res = await api<{ turn?: boolean; routine?: string; tasks?: number; helpers?: number }>('POST', '/work/stop', {
        reason: _('The owner clicked "Stop everything" on the panel'),
      })
      return { turn: res.turn === true, routine: res.routine || null, tasks: res.tasks ?? 0, helpers: res.helpers ?? 0, whole: true }
    } catch (e) {
      if ((e as { status?: number }).status !== 404) throw e
    }
    const routine = await api<{ stopped?: boolean }>('POST', '/routine/stop', {})
    const tasks = await api<{ canceled?: number }>('POST', '/tasks/cancel', {})
    return { turn: false, routine: routine?.stopped === true ? true : null, tasks: tasks?.canceled ?? 0, helpers: 0, whole: false }
  },
  spawn: () => api('POST', '/bot/spawn', {}),
  despawn: () => api('POST', '/bot/despawn', {}),
  /**
   * Switch the model a line uses: line is talk, work or helper; without one, all of them (also on one-line brains).
   * For the helper an empty providerId means "the same as the talk line".
   */
  switchModel: (agent: string, providerId: string, modelId: string) =>
    api('POST', '/models/use', { providerId, modelId, ...(agent === 'talk' || agent === 'work' || agent === 'helper' ? { line: agent } : {}) }),
  /** Stop a helper that is thinking: what it has worked out so far is still handed back to the talk line. */
  stopHelper: (id: string) => api('POST', '/helpers/stop', { id }),
  command: (text: string) => api('POST', '/command', { text }),
}
