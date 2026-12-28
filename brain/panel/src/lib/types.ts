// The shapes of the brain's answers that more than one part of the panel reads. They describe what the panel
// uses, not everything the brain sends; docs/BRAIN_SPEC.md ("Panel data API") is the full description.
// A page's own answers are typed in that page's files.

import type { Pos } from './game'

export interface TaskProgress {
  done?: number
  total?: number
  phase?: string
}

export interface BodyTask {
  id: string
  type: string
  state: string
  startedAt?: number
  progress?: TaskProgress
  [key: string]: unknown
}

export interface Outage {
  failures: number
  since?: number
  nextRetryAt: number
  lastError?: string
}

export interface AgentModel {
  state: 'idle' | 'thinking' | 'tools' | 'outage' | string
  step?: number
  since?: number
  provider?: string | null
  model?: string | null
  providerId?: string
  modelId?: string
  outage?: Outage
  lastCall?: unknown
}

export interface Turn {
  id: number | string
  steps?: number
  maxSteps?: number
  about?: string
  startedAt?: number
  [key: string]: unknown
}

export interface RoutineCall {
  ok?: boolean
  tool?: string
  input?: string
  [key: string]: unknown
}

export interface Routine {
  id: string
  name?: string
  status?: string
  startedAt: number
  endedAt?: number
  limitMs?: number
  calls: number
  tasks?: number
  errors: number
  waiting?: string
  waitingSince?: number
  ending?: unknown
  endingText?: string
  recent?: RoutineCall[]
  logs?: unknown[]
  [key: string]: unknown
}

export interface Body {
  online?: boolean
  task?: BodyTask | null
  queue?: BodyTask[]
  error?: string
  awayIdle?: boolean
}

export interface WaitingAnswer {
  since: number
  text: string
}

export interface AgentView {
  agent: string
  name?: string
  title?: string
  model: AgentModel
  turn: Turn | null
  pending: number
  routine?: Routine | null
  lastRoutine?: Routine | null
  body?: Body | null
  waitingAnswer?: WaitingAnswer | null
  ownTasks?: string[]
  [key: string]: unknown
}

export interface HelperRun {
  id: string
  task: string
  steps: number
  thinkingSince?: number
  startedAt: number
  [key: string]: unknown
}

export interface HelpersView {
  running?: HelperRun[]
  [key: string]: unknown
}

export interface Environment {
  name?: string
  rules?: string
}

/** The world (save) the game server has loaded: its id, and the save's name when the game gave one. */
export interface WorldRef {
  id: string
  name?: string
}

/** The status as the panel uses it: from /api/status, or put together from the overview on brains without it. */
export interface StatusView {
  time: number
  source: 'status' | 'overview'
  environment?: Environment | null
  /** null or absent when the game's mod does not report its world. */
  world?: WorldRef | null
  helpers?: HelpersView | null
  agents: AgentView[]
}

export interface ModelChoice {
  providerId: string
  modelId: string
  providerLabel: string
  label: string
}

export interface Usage {
  calls: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
}

export interface Overview {
  time?: number
  bridge?: { state?: string; lastError?: string; address?: string }
  bot?: {
    name?: string
    wantOnline?: boolean
    /** The hash of its skin's picture (the v of /api/bot/skin.png); null when there is none to fetch. */
    skinPicture?: string | null
    error?: string
    status?: { online?: boolean; dim?: number; block?: Pos; pos?: Pos }
  }
  provider?: { id: string; modelId: string; label?: string; modelLabel?: string } | null
  models?: ModelChoice[]
  usage?: { today?: Usage; dailyTokenLimit?: number }
  feedback?: { unread?: number }
  server?: { tps?: number | null }
  agent?: Record<string, unknown>
  tasks?: { active?: BodyTask | null; queue?: BodyTask[] }
  watchers?: WatcherItem[]
  [key: string]: unknown
}

export interface WatcherPos extends Pos {
  dim?: number
}

export type WatcherTrigger =
  | { kind: 'time'; dueAt: number }
  | { kind: 'machine'; at: WatcherPos; state: 'idle' | 'busy' | 'unformed' | 'switched_off' | 'powerfail' | 'progress_gte' | 'progress_lte'; value?: number }
  | { kind: 'item_count'; at: WatcherPos; radius?: number; id?: string; meta?: number; ore?: string; op: 'gte' | 'lte' | 'gt' | 'lt'; count: number }
  | { kind: 'fluid_level'; at: WatcherPos; fluid?: string; op: 'gte' | 'lte' | 'gt' | 'lt'; mb: number }
  | { kind: 'player_nearby'; at: WatcherPos; radius: number; player?: string; present?: boolean }

export interface WatcherItem {
  id: string
  line: 'talk' | 'work'
  note: string
  label?: string
  mode: 'once' | 'edge'
  trigger: WatcherTrigger
  intervalMs: number
  cooldownMs?: number
  confirmPolls?: number
  expiresAt?: number
  enabled: boolean
  lastState?: 'true' | 'false' | 'unknown'
  matchStreak?: number
  lastFiredAt?: number
  lastCheckedAt?: number
  errors?: number
  lastError?: string
  createdAt: number
}

export interface Live {
  online?: boolean
  name?: string
  dim?: number
  block?: Pos
  health?: number | null
  maxHealth?: number | null
  food?: number | null
  settings?: { invulnerable?: boolean; [key: string]: unknown }
  threat?: { state?: string; threats?: { kind: string }[]; more?: number } | null
  [key: string]: unknown
}

export interface TodoItem {
  id: number
  text: string
  state: 'open' | 'waiting' | 'done' | string
  waitingFor?: string
  note?: string
  by?: string
  at?: number
  changedBy?: string
  changedAt?: number
  doneAt?: number
  [key: string]: unknown
}

export interface TodoList {
  available: boolean
  counts: { open?: number; waiting?: number; done?: number }
  items: TodoItem[]
}
