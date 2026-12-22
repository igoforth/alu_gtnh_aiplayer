// Model-facing watcher tool: add, list, and remove read-only background watchers.

import type { AddWatcherInput, CompareOp, MachineWatchState, Watcher, WatcherLine, WatcherMode, WatcherPos, WatcherTrigger } from '../store/watchers.ts'
import { errorText } from '../util.ts'
import { bool, int, num, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool } from './types.ts'

export interface WatcherAccess {
  addWatcher(input: AddWatcherInput): { watcher: Watcher; replacedId?: string }
  list(): Watcher[]
  remove(id: string): boolean
  removeByLabel(label: string): boolean
}

const OP_SYMBOLS: Record<CompareOp, string> = { gte: '>=', lte: '<=', gt: '>', lt: '<' }

function posStr(at: WatcherPos): string {
  return at.dim !== undefined ? `(${at.x},${at.y},${at.z}) dim ${at.dim}` : `(${at.x},${at.y},${at.z})`
}

function triggerSummary(t: WatcherTrigger, now: number): string {
  switch (t.kind) {
    case 'time':
      return `time in ${Math.max(0, Math.round((t.dueAt - now) / 60_000))} min`
    case 'machine':
      return t.value !== undefined ? `machine ${posStr(t.at)} ${t.state} ${Math.round(t.value * 100)}%` : `machine ${posStr(t.at)} ${t.state}`
    case 'item_count': {
      const what = t.ore ? `ore:${t.ore}` : t.meta !== undefined ? `${t.id}/${t.meta}` : t.id!
      const rad = t.radius ? ` r=${t.radius}` : ''
      return `item_count ${posStr(t.at)}${rad} ${what} ${OP_SYMBOLS[t.op]} ${t.count}`
    }
    case 'fluid_level':
      return `fluid_level ${posStr(t.at)} ${t.fluid ?? 'any'} ${OP_SYMBOLS[t.op]} ${t.mb}mB`
    case 'player_nearby':
      return `player_nearby ${posStr(t.at)} r=${t.radius} ${t.player ?? 'any'} ${t.present === false ? 'absent' : 'present'}`
  }
}

function formatWatcher(w: Watcher, now: number): string {
  const parts = [`${w.id}${w.label ? ` [${w.label}]` : ''} (${w.line}, ${w.mode}${w.enabled ? '' : ', disabled'})`]
  parts.push(triggerSummary(w.trigger, now))
  if (w.lastState) parts.push(`state=${w.lastState}`)
  if (w.lastError) parts.push(`err=${w.lastError}`)
  return `- ${parts.join(' · ')}: ${w.note}`
}

interface WatchInput {
  action: 'add' | 'list' | 'remove'
  id?: string
  label?: string
  note?: string
  mode?: WatcherMode
  intervalSec?: number
  cooldownSec?: number
  confirmPolls?: number
  expiresMinutes?: number
  trigger?: {
    kind: WatcherTrigger['kind']
    minutes?: number
    at?: WatcherPos
    state?: MachineWatchState
    value?: number
    op?: CompareOp
    id?: string
    meta?: number
    ore?: string
    count?: number
    radius?: number
    fluid?: string
    mb?: number
    player?: string
    present?: boolean
  }
}

function buildTrigger(raw: NonNullable<WatchInput['trigger']>, now: number): WatcherTrigger | string {
  switch (raw.kind) {
    case 'time':
      if (raw.minutes === undefined || !Number.isFinite(raw.minutes) || raw.minutes < 0.1 || raw.minutes > 10080) {
        return 'trigger.minutes (0.1..10080) is required for kind "time".'
      }
      return { kind: 'time', dueAt: now + Math.round(raw.minutes * 60_000) }
    case 'machine':
      if (!raw.at) return 'trigger.at is required for kind "machine".'
      if (!raw.state) return 'trigger.state is required for kind "machine".'
      if ((raw.state === 'progress_gte' || raw.state === 'progress_lte') && raw.value === undefined) {
        return `trigger.value (0..1) is required for state "${raw.state}".`
      }
      return {
        kind: 'machine',
        at: raw.at,
        state: raw.state,
        ...(raw.state === 'progress_gte' || raw.state === 'progress_lte' ? { value: raw.value! } : {}),
      }
    case 'item_count':
      if (!raw.at) return 'trigger.at is required for kind "item_count".'
      if (!raw.op) return 'trigger.op is required for kind "item_count".'
      if (raw.count === undefined) return 'trigger.count is required for kind "item_count".'
      if (!raw.id && !raw.ore) return 'trigger.id or trigger.ore is required for kind "item_count".'
      return {
        kind: 'item_count',
        at: raw.at,
        op: raw.op,
        count: raw.count,
        ...(raw.radius !== undefined ? { radius: raw.radius } : {}),
        ...(raw.id !== undefined ? { id: raw.id } : {}),
        ...(raw.meta !== undefined ? { meta: raw.meta } : {}),
        ...(raw.ore !== undefined ? { ore: raw.ore } : {}),
      }
    case 'fluid_level':
      if (!raw.at) return 'trigger.at is required for kind "fluid_level".'
      if (!raw.op) return 'trigger.op is required for kind "fluid_level".'
      if (raw.mb === undefined) return 'trigger.mb is required for kind "fluid_level".'
      return {
        kind: 'fluid_level',
        at: raw.at,
        op: raw.op,
        mb: raw.mb,
        ...(raw.fluid !== undefined ? { fluid: raw.fluid } : {}),
      }
    case 'player_nearby':
      if (!raw.at) return 'trigger.at is required for kind "player_nearby".'
      if (raw.radius === undefined) return 'trigger.radius is required for kind "player_nearby".'
      return {
        kind: 'player_nearby',
        at: raw.at,
        radius: raw.radius,
        ...(raw.player !== undefined ? { player: raw.player } : {}),
        ...(raw.present !== undefined ? { present: raw.present } : {}),
      }
  }
}

export const watch: Tool = {
  name: 'watch',
  description:
    'Read-only background watchers; they persist across restarts and wake this line. add needs note and trigger, remove takes id or label. Trigger fields by kind: time minutes; machine at, state, value (0..1, for progress_*); item_count at, op, count, id+meta? or ore, radius?; fluid_level at, op, mb, fluid?; player_nearby at, radius, player?, present?. mode: once (default) | edge.',
  inputSchema: obj(
    {
      action: str(undefined, { enum: ['add', 'list', 'remove'] }),
      id: str(),
      label: str(),
      note: str(),
      mode: str(undefined, { enum: ['once', 'edge'] }),
      intervalSec: num(),
      cooldownSec: num(),
      confirmPolls: int(),
      expiresMinutes: num(),
      trigger: obj(
        {
          kind: str(undefined, { enum: ['time', 'machine', 'item_count', 'fluid_level', 'player_nearby'] }),
          minutes: num(),
          at: obj({ x: int(), y: int(), z: int(), dim: int() }, ['x', 'y', 'z']),
          state: str(undefined, { enum: ['idle', 'busy', 'unformed', 'switched_off', 'progress_gte', 'progress_lte'] }),
          value: num(),
          op: str(undefined, { enum: ['gte', 'lte', 'gt', 'lt'] }),
          id: str(),
          meta: int(),
          ore: str(),
          count: int(),
          radius: num(),
          fluid: str(),
          mb: int(),
          player: str(),
          present: bool(),
        },
        ['kind'],
      ),
    },
    ['action'],
  ),
  async run(ctx, input: WatchInput) {
    if (!ctx.watchers) return fail('Watchers are not available on this brain.')
    const now = ctx.now()
    const line: WatcherLine = ctx.line ?? 'talk'

    if (input.action === 'list') {
      const items = ctx.watchers.list()
      if (items.length === 0) return { content: 'No watchers configured.', data: { watchers: [] } }
      return {
        content: `${items.length} watcher(s):\n${items.map((w) => formatWatcher(w, now)).join('\n')}`,
        data: { watchers: items },
      }
    }

    if (input.action === 'remove') {
      if (input.id) {
        return ctx.watchers.remove(input.id) ? `Removed watcher ${input.id}.` : fail(`No watcher with id "${input.id}".`)
      }
      if (input.label) {
        return ctx.watchers.removeByLabel(input.label) ? `Removed watcher with label "${input.label}".` : fail(`No watcher with label "${input.label}".`)
      }
      return fail('Provide id or label to remove a watcher.')
    }

    if (!input.note) return fail('note is required when adding a watcher.')
    if (!input.trigger) return fail('trigger is required when adding a watcher.')
    const built = buildTrigger(input.trigger, now)
    if (typeof built === 'string') return fail(built)
    // A place without a dimension is in the one the body is in now; it may be elsewhere when the watcher looks
    if ('at' in built && built.at.dim === undefined) {
      const status = await ctx.bridge.botStatus(ctx.botName).catch(() => undefined)
      if (status?.dim !== undefined && status.dim !== 0) built.at = { ...built.at, dim: status.dim }
    }

    try {
      const { watcher, replacedId } = ctx.watchers.addWatcher({
        line,
        note: input.note,
        trigger: built,
        now,
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.mode !== undefined ? { mode: input.mode } : {}),
        ...(input.intervalSec !== undefined ? { intervalMs: Math.round(input.intervalSec * 1000) } : {}),
        ...(input.cooldownSec !== undefined ? { cooldownMs: Math.round(input.cooldownSec * 1000) } : {}),
        ...(input.confirmPolls !== undefined ? { confirmPolls: input.confirmPolls } : {}),
        ...(input.expiresMinutes !== undefined ? { expiresAt: now + Math.round(input.expiresMinutes * 60_000) } : {}),
      })
      const replaced = replacedId ? ` (replaced ${replacedId})` : ''
      return {
        content: `Watcher ${watcher.id}${replaced} added: ${triggerSummary(watcher.trigger, now)} (${watcher.mode}, ${watcher.line}).`,
        data: { watcher, ...(replacedId ? { replacedId } : {}) },
      }
    } catch (e) {
      return fail(errorText(e))
    }
  },
}
