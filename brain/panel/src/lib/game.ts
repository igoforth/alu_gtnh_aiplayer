// Words of the game: dimensions, positions, task kinds and states, directions, the time of day.

import { N_, _, t } from '@/i18n'

export interface Pos {
  x: number
  y: number
  z: number
}

const DIM_NAMES: Record<string, string> = { 0: N_('Overworld'), '-1': N_('Nether'), 1: N_('The End') }
export const dimName = (dim: number | string | null | undefined): string => {
  if (dim === undefined || dim === null) return _('Unknown dimension')
  const known = DIM_NAMES[String(dim)]
  return known ? t(known) : _('Dimension {{dim}}', { dim })
}
export const pos = (p: Pos | null | undefined): string => (p ? `${Math.floor(p.x)}, ${Math.floor(p.y)}, ${Math.floor(p.z)}` : _('Unknown'))

const TASK_STATES: Record<string, string> = { running: N_('Running'), queued: N_('Queued'), done: N_('Done'), failed: N_('Failed'), canceled: N_('Canceled') }
/** A body task's state for people; one not listed as it is. */
export const taskState = (state: string): string => {
  const key = TASK_STATES[state]
  return key ? t(key) : state
}

/** What people call the body's task kinds; ones not listed show as they are. */
const TASK_TYPES: Record<string, string> = {
  goto: N_('Walk there'),
  goto_player: N_('Walk to a player'),
  follow: N_('Follow a player'),
  home: N_('Go home (/home)'),
  flatten: N_('Flatten the ground'),
  clear: N_('Clear an area'),
  fill: N_('Fill blocks'),
  dig: N_('Dig blocks'),
  place: N_('Place blocks'),
  deposit: N_('Store items'),
  withdraw: N_('Take items'),
  haul: N_('Haul items'),
  collect: N_('Pick up drops'),
  give: N_('Hand over items'),
  craft: N_('Craft'),
  process: N_('Machine processing'),
  build: N_('Build from a schematic'),
  use: N_('Use an item'),
  sleep: N_('Sleep'),
  eat: N_('Eat'),
}
export const taskName = (type: string | null | undefined): string => {
  if (!type) return _('Task')
  const key = TASK_TYPES[type]
  return key ? t(key) : type
}

const COMPASS = [N_('South'), N_('Southwest'), N_('West'), N_('Northwest'), N_('North'), N_('Northeast'), N_('East'), N_('Southeast')]
/** Facing from the vanilla yaw: 0 is south (+z), 90 west, ±180 north, -90 east. */
export function facing(yaw: unknown): string {
  if (typeof yaw !== 'number') return ''
  const a = ((yaw % 360) + 360) % 360
  return t(COMPASS[Math.round(a / 45) % 8] ?? '')
}
/** Which way (dx, dz) lies, seen from (0, 0). North is -z, east is +x. */
export function bearing(dx: number, dz: number): string {
  if (!dx && !dz) return ''
  const a = ((Math.atan2(dx, -dz) * 180) / Math.PI + 360) % 360
  // The compass above starts at south; from north it is four steps on
  return t(COMPASS[(Math.round(a / 45) + 4) % 8] ?? '')
}
/** The time of day: dayTime 0 is 6 in the morning, a day is 24000 ticks. */
export function gameClock(dayTime: unknown): string {
  if (typeof dayTime !== 'number') return ''
  const pad = (n: number) => String(n).padStart(2, '0')
  const minutes = Math.floor((((dayTime + 6000) % 24000) / 24000) * 1440)
  return `${pad(Math.floor(minutes / 60))}:${pad(minutes % 60)}`
}
