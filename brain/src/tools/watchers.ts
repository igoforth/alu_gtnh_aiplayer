// Model-facing watcher tool: add, list, and remove read-only background watchers.

import { given } from './given.ts'
import type { AddWatcherInput, CompareOp, MachineWatchState, Watcher, WatcherLine, WatcherMode, WatcherPos, WatcherTrigger } from '../store/watchers.ts'
import { errorText } from '../util.ts'
import type { PackData } from '../packdata/index.ts'
import { joined } from './parts.ts'
import { fluidAsked, filterWritten, stockAsked } from './query.ts'
import { bool, int, must, num, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool } from './types.ts'

export interface WatcherAccess {
  addWatcher(input: AddWatcherInput): { watcher: Watcher; replacedId?: string }
  list(): Watcher[]
  remove(id: string): boolean
  removeByLabel(label: string): boolean
}

/**
 * A watcher for programs: an item watched under any meta says so in its id ("mod:name/*"), as the text does; left
 * without a meta it would be written as meta 0.
 */
const forPrograms = (w: Watcher): Watcher =>
  w.trigger.kind === 'item_count' && w.trigger.id !== undefined && w.trigger.meta === undefined ? { ...w, trigger: { ...w.trigger, id: filterWritten({ id: w.trigger.id }) } } : w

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
      const what = t.ore ? `ore:${t.ore}` : filterWritten({ id: t.id!, meta: t.meta })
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
  const about = joined(
    ' · ',
    `${w.id}${w.label ? ` [${w.label}]` : ''} (${w.line}, ${w.mode}${w.enabled ? '' : ', disabled'})`,
    triggerSummary(w.trigger, now),
    w.lastState && `state=${w.lastState}`,
    w.lastError && `err=${w.lastError}`,
  )
  return `- ${about}: ${w.note}`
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
    /** item_count: an item id, an ore-dictionary name or an item's name; fluid_level: a fluid. */
    query?: string
    count?: number
    radius?: number
    mb?: number
    player?: string
    present?: boolean
  }
}

function buildTrigger(raw: NonNullable<WatchInput['trigger']>, now: number, packdata: PackData | undefined): WatcherTrigger | string {
  const progress = raw.state === 'progress_gte' || raw.state === 'progress_lte'
  switch (raw.kind) {
    case 'time':
      if (raw.minutes === undefined || !Number.isFinite(raw.minutes) || raw.minutes < 0.1 || raw.minutes > 10080) {
        return 'trigger.minutes (0.1..10080) is required for kind "time".'
      }
      return { kind: 'time', dueAt: now + Math.round(raw.minutes * 60_000) }
    case 'machine':
      if (!raw.at) return 'trigger.at is required for kind "machine".'
      if (!raw.state) return 'trigger.state is required for kind "machine".'
      if (progress && raw.value === undefined) return `trigger.value (0..1) is required for state "${raw.state}".`
      return { kind: 'machine', at: raw.at, state: raw.state, ...(progress ? given(raw, 'value') : {}) }
    case 'item_count':
      if (!raw.at) return 'trigger.at is required for kind "item_count".'
      if (!raw.op) return 'trigger.op is required for kind "item_count".'
      if (raw.count === undefined) return 'trigger.count is required for kind "item_count".'
      if (!raw.query) return 'trigger.query (an item id, an ore-dictionary name or an item\'s name) is required for kind "item_count".'
      {
        const what = stockAsked(packdata, raw.query, 'trigger.query')
        if ('content' in what) return what.content
        return { kind: 'item_count', at: raw.at, op: raw.op, count: raw.count, ...given(raw, 'radius'), ...what }
      }
    case 'fluid_level':
      if (!raw.at) return 'trigger.at is required for kind "fluid_level".'
      if (!raw.op) return 'trigger.op is required for kind "fluid_level".'
      if (raw.mb === undefined) return 'trigger.mb is required for kind "fluid_level".'
      if (raw.query === undefined) return { kind: 'fluid_level', at: raw.at, op: raw.op, mb: raw.mb }
      {
        const fluid = fluidAsked(packdata, raw.query, 'trigger.query')
        if (typeof fluid !== 'string') return fluid.content
        return { kind: 'fluid_level', at: raw.at, op: raw.op, mb: raw.mb, fluid }
      }
    case 'player_nearby':
      if (!raw.at) return 'trigger.at is required for kind "player_nearby".'
      if (raw.radius === undefined) return 'trigger.radius is required for kind "player_nearby".'
      return { kind: 'player_nearby', at: raw.at, radius: raw.radius, ...given(raw, 'player', 'present') }
  }
}

export const watch: Tool = {
  name: 'watch',
  description:
    'Read-only background watchers; they persist across restarts and wake this line. add needs note and trigger, remove takes id or label. Trigger fields by kind: time minutes; machine at, state, value (0..1, for progress_*); item_count at, op, count, query (item id "mod:name/meta", ore name or item name), radius?; fluid_level at, op, mb, query? (a fluid); player_nearby at, radius, player?, present?. mode: once (default) | edge.',
  inputSchema: obj({
    action: must(str(undefined, { enum: ['add', 'list', 'remove'] })),
    id: str(),
    label: str(),
    note: str(),
    mode: str(undefined, { enum: ['once', 'edge'] }),
    intervalSec: num(),
    cooldownSec: num(),
    confirmPolls: int(),
    expiresMinutes: num(),
    trigger: obj({
      kind: must(str(undefined, { enum: ['time', 'machine', 'item_count', 'fluid_level', 'player_nearby'] })),
      minutes: num(),
      at: obj({ x: must(int()), y: must(int()), z: must(int()), dim: int() }),
      state: str(undefined, { enum: ['idle', 'busy', 'unformed', 'switched_off', 'powerfail', 'progress_gte', 'progress_lte'] }),
      value: num(),
      op: str(undefined, { enum: ['gte', 'lte', 'gt', 'lt'] }),
      query: str(),
      count: int(),
      radius: num(),
      mb: int(),
      player: str(),
      present: bool(),
    }),
  }),
  async run(ctx, input: WatchInput) {
    if (!ctx.watchers) return fail('Watchers are not available on this brain.')
    const now = ctx.now()
    const line: WatcherLine = ctx.line ?? 'talk'

    if (input.action === 'list') {
      const items = ctx.watchers.list()
      if (items.length === 0) return { content: 'No watchers configured.', data: { watchers: [] } }
      return {
        content: `${items.length} watcher(s):\n${items.map((w) => formatWatcher(w, now)).join('\n')}`,
        data: { watchers: items.map(forPrograms) },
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
    const built = buildTrigger(input.trigger, now, ctx.packdata)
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
        ...given(input, 'label', 'mode', 'confirmPolls'),
        ...(input.intervalSec !== undefined ? { intervalMs: Math.round(input.intervalSec * 1000) } : {}),
        ...(input.cooldownSec !== undefined ? { cooldownMs: Math.round(input.cooldownSec * 1000) } : {}),
        ...(input.expiresMinutes !== undefined ? { expiresAt: now + Math.round(input.expiresMinutes * 60_000) } : {}),
      })
      const replaced = replacedId ? ` (replaced ${replacedId})` : ''
      return {
        content: `Watcher ${watcher.id}${replaced} added: ${triggerSummary(watcher.trigger, now)} (${watcher.mode}, ${watcher.line}).`,
        data: { watcher: forPrograms(watcher), ...(replacedId ? { replacedId } : {}) },
      }
    } catch (e) {
      return fail(errorText(e))
    }
  },
}
