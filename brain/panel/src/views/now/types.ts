// What the "Now" page reads of the brain's answers beyond lib/types.ts (docs/BRAIN_SPEC.md, "Panel data API").

import type { InventoryView, ScreenView } from '@/components/items'
import type { Pos } from '@/lib/game'
import type { AgentView, BodyTask, HelperRun, HelpersView, Live, Overview, Routine, TaskProgress } from '@/lib/types'

/** A line's last model call. */
export interface LastCall {
  time: number
  ok?: boolean
  errorKind?: string
  error?: string
  durationMs?: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
}

/** How much of its history a line remembers. */
export interface LineHistory {
  turns: number
  estimatedTokens: number
  threshold?: number
  hasSummary?: boolean
}

/** What the work line last sent to the talk line. */
export interface LastReport {
  time: number
  type: string
  text: string
}

export interface RoutineView extends Routine {
  waits?: number
  waitedMs?: number
}

export interface TaskView extends BodyTask {
  progress?: TaskProgress & { note?: string }
}

/** A line as the page reads it. */
export interface NowAgent extends AgentView {
  model: AgentView['model'] & { lastCall?: LastCall; turn?: number }
  routine?: RoutineView | null
  lastRoutine?: RoutineView | null
  body?: { online?: boolean; task?: TaskView | null; queue?: TaskView[]; error?: string; awayIdle?: boolean } | null
  history?: LineHistory
  lastReport?: LastReport | null
}

/** A finished body task (the overview's tasks.recent). */
export interface FinishedTask extends BodyTask {
  finishedAt?: number
  error?: { code: string; message?: string }
}

export interface NowOverview extends Overview {
  tasks?: { active?: BodyTask | null; queue?: BodyTask[]; recent?: FinishedTask[] }
}

/** A helper, running (thinkingSince, lastTool) or ended (status, endedAt, final). */
export interface HelperSummary extends HelperRun {
  status: string
  maxSteps: number
  endedAt?: number
  final?: string
  lastTool?: string
}

export interface HelpersStatus extends HelpersView {
  running?: HelperSummary[]
  recent?: HelperSummary[]
  max: number
  maxSteps: number
  /** The model helpers use: the owner's own pick (own), or the talk line's; null when there is none. */
  model: { provider: string; model: string; own: boolean } | null
}

/** One tool a helper called in a step. */
export interface HelperCall {
  name: string
  input: string
  result?: string
  isError?: boolean
}

export interface HelperStep {
  n: number
  ms?: number
  inputTokens?: number
  outputTokens?: number
  text?: string
  calls?: HelperCall[]
  error?: string
  final?: boolean
}

/** GET /api/helpers/view: a helper's whole record (so far, while it thinks). */
export interface HelperRecord {
  id: string
  task: string
  status: string
  model?: string
  note?: string
  final?: string
  transcript: HelperStep[]
}

/** Another player: distance and direction when in the same dimension. */
export interface PlayerView {
  name: string
  isBot: boolean
  dim: number | null
  dist: number | null
  dx?: number
  dy?: number
  dz?: number
}

/** What is after the bot and what its body is doing about it (bot.status: threat). */
export interface ThreatView {
  state?: 'fight' | 'evade' | 'cornered' | 'wary' | string
  threats?: { kind: string; health?: number; maxHealth?: number; distance?: number }[]
  more?: number
  weighing?: { secondsToKillThem?: number; secondsToBeKilled?: number; hit?: number; weapon?: string }
  seconds?: number
  task?: string
}

/** GET /api/live as the page reads it. */
export interface LiveGame extends Live, InventoryView {
  connected?: boolean
  reason?: string
  dim?: number
  pos?: Pos | null
  block?: Pos
  yaw?: number | null
  pitch?: number | null
  onGround?: boolean | null
  inWater?: boolean | null
  xpLevel?: number | null
  settings?: { invulnerable?: boolean; hunger?: boolean; defends?: boolean; [key: string]: unknown }
  /** Creatures are after it and its body is dealing with them; null when none is. */
  threat?: ThreatView | null
  screen?: ScreenView | null
  players?: PlayerView[]
  world?: { dayTime: number | null; isDay: boolean | null; raining: boolean | null; tps: number | null } | null
}

/** One kind of top block on the map: its name and color. */
export interface MapKind {
  id: string
  name: string | null
  color: number[]
  known: boolean
  liquid?: boolean
}

/** GET /api/minimap: the surface around it, a block index and a height for each column, row by row from the north-west. */
export interface MiniMap {
  available: boolean
  reason?: string
  x1: number
  z1: number
  width: number
  depth: number
  palette: MapKind[]
  tops: number[]
  heights: number[]
  unloaded: number
  self: { x: number; z: number; yaw: number | null }
  players: { name: string; x: number; z: number; isBot: boolean }[]
}
