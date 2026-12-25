// What the Chat page remembers outside its components, so it survives a redraw and moving to another page and back:
// which turns and folds are open, the one 3D preview that is open, how far each program run's records have been read,
// the level chosen and the text half typed in the box. And what the timeline needs from the status to draw a row.

import type { Scene } from '@/components/viewer3d'
import { LEVEL, type Level, type Timeline, type WorkItem } from '@/lib/logmodel'
import { aboutBot, createStore } from '@/lib/store'
import type { AgentView, Routine, StatusView } from '@/lib/types'

// ── Open and closed ──

/** key → whether it is open. One nobody has opened or closed takes its default. */
const openState = new Map<string, boolean>()

/** Bumped when a turn opens or closes: turns are drawn from the timeline, so the timeline draws again. */
export const openVersion = createStore(0)

export const isOpen = (key: string, fallback: boolean): boolean => openState.get(key) ?? fallback

/** A fold or a tool call opened or closed by hand (the element itself shows it; nothing else is redrawn). */
export const rememberOpen = (key: string, open: boolean): void => {
  openState.set(key, open)
}

/** Turns opened or closed by hand: their rows draw again. */
export function setTurnsOpen(keys: readonly string[], open: boolean): void {
  if (keys.length === 0) return
  for (const key of keys) openState.set(`turn:${key}`, open)
  openVersion.set((n) => n + 1)
}

// ── What the timeline needs from the status ──

export interface ViewContext {
  /** The turns being worked on now (a turn's number, a helper's h:h3). */
  liveTurns: Set<number | string>
  /** The newest turn of each lane (its key). */
  latestTurns: Set<string>
  level: Level
  /** The routine running now (id/file), '' when none: a run's row draws again when it changes. */
  runningRoutine: string
  agents: readonly AgentView[]
}

const turnOfModel = (a: AgentView): unknown => (a.model as { turn?: unknown } | undefined)?.turn
const fileOf = (r: Routine | null | undefined): string | undefined => (typeof r?.file === 'string' ? r.file : undefined)

export function viewContext(timeline: Timeline, status: StatusView | null, level: Level): ViewContext {
  const agents = status?.agents ?? []
  const liveTurns = new Set<number | string>()
  for (const a of agents) {
    const model = turnOfModel(a)
    if (a.turn?.id !== undefined) liveTurns.add(a.turn.id)
    else if (typeof model === 'number' || typeof model === 'string') liveTurns.add(model)
  }
  // A helper thinking: its stretch is numbered h:h3
  for (const r of status?.helpers?.running ?? []) liveTurns.add(`h:${r.id}`)
  // A brain that does not say which turn runs: while it is busy, the last turn with no end is the one
  const busy = agents.some((a) => a.model?.state === 'thinking' || a.model?.state === 'tools')
  const latestTurns = new Set<string>()
  const seenLanes = new Set<string>()
  for (let i = timeline.items.length - 1; i >= 0 && seenLanes.size < 2; i--) {
    const item = timeline.items[i]
    if (item?.type !== 'work' || seenLanes.has(item.lane)) continue
    seenLanes.add(item.lane)
    latestTurns.add(item.turn.key)
    if (busy && liveTurns.size === 0 && item.turn.open) liveTurns.add(item.turn.id)
  }
  const routine = agents.map((a) => a.routine).find((r) => r && r.status === 'running')
  return { liveTurns, latestTurns, level, runningRoutine: routine ? `${routine.id}/${fileOf(routine) ?? ''}` : '', agents }
}

/** Whether a routine with this id (and file, when both say) is running now. */
export const routineRunning = (ctx: ViewContext, id: string, file: string | undefined): boolean =>
  ctx.agents.some((a) => {
    const r = a.routine
    if (!r || r.id !== id || r.status !== 'running') return false
    const running = fileOf(r)
    return running === undefined || file === undefined || running === file
  })

/**
 * Whether a turn nobody opened or closed is open: the work lane's newest turn is (you see it work step by step); the
 * talk lane's only while it runs (its result is the sentence below it, nothing to unfold).
 */
export function defaultOpen(item: WorkItem, ctx: ViewContext): boolean {
  const turn = item.turn
  if (item.lane === 'talk') return ctx.liveTurns.has(turn.id) && turn.open
  return ctx.latestTurns.has(turn.key)
}

export const turnOpen = (item: WorkItem, ctx: ViewContext): boolean => isOpen(`turn:${item.turn.key}`, defaultOpen(item, ctx))

// ── The one 3D preview open in the log (a browser gives a page only so many WebGL canvases) ──

export const logViewer = createStore<{ id: string; scene: Scene } | null>(null)

// ── A program run's records (/api/runs/records): how far each has been read ──

/** One record of a run, as /api/runs/records gives it. */
export interface RunRecord {
  t: string
  n?: number
  tool?: string
  input?: unknown
  text?: string
  ok?: boolean
  ms?: number
  task?: string
  status?: string
  ending?: string
  value?: unknown
}

/** rows are records `from` to `next`; `total` is undefined until the first page came. */
export interface RunRecords {
  from: number
  next: number
  total: number | undefined
  rows: RunRecord[]
  error: string | null
  /** A page is on its way. */
  busy: boolean
  /** The list goes down to its end when it draws next. */
  stick: boolean
}

const runRecords = new Map<string, RunRecords>()

aboutBot(() => {
  openState.clear()
  runRecords.clear()
})

export function recordsOf(id: string): RunRecords {
  let data = runRecords.get(id)
  if (!data) {
    data = { from: 0, next: 0, total: undefined, rows: [], error: null, busy: false, stick: false }
    runRecords.set(id, data)
  }
  return data
}

// ── The level and the box ──

const LEVEL_KEY = 'aiplayer.chat.level'

export function savedLevel(): Level {
  try {
    const v = Number(localStorage.getItem(LEVEL_KEY))
    if (v === LEVEL.talk || v === LEVEL.work || v === LEVEL.all) return v
  } catch {
    /* storage blocked: the default */
  }
  return LEVEL.work
}

export function saveLevel(level: Level): void {
  try {
    localStorage.setItem(LEVEL_KEY, String(level))
  } catch {
    /* storage blocked: only this visit remembers it */
  }
}

/** What is typed in the box and not sent yet. */
export const chatDraft = { text: '' }
