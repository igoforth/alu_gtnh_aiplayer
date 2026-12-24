// Lays out protocol data as compact text for the model. Shared by the agent's state snapshot and tool results.

import type {
  AttachedBlock,
  AutoOutput,
  BlueprintByHand,
  BlueprintCheck,
  BlueprintEntry,
  BlueprintMaterial,
  BlueprintObstacle,
  BotStatus,
  ContainerInfo,
  Cover,
  EntityInfo,
  InventoryItem,
  Item,
  ItemSearchHit,
  MachineHatch,
  MachineInfo,
  MachineRecipe,
  PlayerView,
  Protection,
  QuestDetail,
  QuestHit,
  QuestItem,
  QuestLine,
  RecipeFindResult,
  RecipeIngredient,
  ScanResult,
  ServerInfo,
  StockPlace,
  StockResult,
  Tank,
  TaskInfo,
  Vec3,
  WornItem,
  EquippedItem,
} from '../bridge/protocol.ts'
import type { Language } from '../i18n/index.ts'
import { gameName, localName } from '../packdata/names.ts'
import { isRecord } from '../util.ts'

/** Cuts what is too long and says how much was cut. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  return `${text.slice(0, max)}\n…[truncated: ${text.length - max} more characters]`
}

export function compactJson(value: unknown, max = 400): string {
  let s: string
  try {
    s = JSON.stringify(value) ?? 'null'
  } catch {
    s = String(value)
  }
  return s.length > max ? `${s.slice(0, max)}…` : s
}

export function dimName(dim: number | undefined): string {
  if (dim === undefined) return 'unknown dimension'
  if (dim === 0) return 'overworld (dim 0)'
  if (dim === -1) return 'nether (dim -1)'
  if (dim === 1) return 'the end (dim 1)'
  return `dim ${dim}`
}

export function formatPos(p: { x: number; y: number; z: number } | undefined): string {
  if (!p) return '(?)'
  return `(${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)})`
}

/** How an item is written: id, or id/meta when meta isn't 0. */
export function itemKey(item: { id: string; meta?: number }): string {
  return item.meta ? `${item.id}/${item.meta}` : item.id
}

export interface MergedItem {
  fluidContainer?: Tank
  id: string
  meta: number
  count: number
  name?: string
  /** The lowest remaining durability among items of the same kind (tools only). */
  minDurability?: number
  damageRanges?: { min: number; max: number; limit: number }[]
  /** The slots of this kind whose stack carries data of its own (a container listing), and how many more there are. */
  dataSlots?: number[]
  moreDataSlots?: number
}

/** Merges counts by item (id + meta). */
export function mergeItems(items: readonly (Item | InventoryItem)[]): MergedItem[] {
  const map = new Map<string, MergedItem>()
  for (const it of items) {
    if (!it || typeof it.id !== 'string') continue
    const key = itemKey(it) + (it.fluidContainer ? JSON.stringify(it.fluidContainer) : '')
    const count = typeof it.count === 'number' ? it.count : 1
    let m = map.get(key)
    if (!m) {
      m = { id: it.id, meta: it.meta ?? 0, count: 0 }
      if (it.name) m.name = it.name
      if (it.fluidContainer) m.fluidContainer = it.fluidContainer
      map.set(key, m)
    }
    m.count += count
    if (Array.isArray(it.dataSlots)) (m.dataSlots ??= []).push(...it.dataSlots)
    if (typeof it.moreDataSlots === 'number') m.moreDataSlots = (m.moreDataSlots ?? 0) + it.moreDataSlots
    const durability = (it as InventoryItem).durability
    if (typeof durability === 'number') m.minDurability = Math.min(m.minDurability ?? 1, durability)
    if (typeof it.rawDamage === 'number' && typeof it.maxDamage === 'number') {
      const ranges = m.damageRanges ??= []
      const range = ranges.find((r) => r.limit === it.maxDamage)
      if (range) { range.min = Math.min(range.min, it.rawDamage); range.max = Math.max(range.max, it.rawDamage) }
      else ranges.push({ min: it.rawDamage, max: it.rawDamage, limit: it.maxDamage })
    }
  }
  return [...map.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
}

/**
 * Whether a display name is an untranslated language key (GregTech items are often like that on the server side, such
 * as gt.metaitem.01.32764.name).
 * Such a name is useless to the model and would also make it believe that is what the item is called.
 */
export function isUntranslatedName(name: string): boolean {
  return /^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)+$/.test(name)
}

/** The display name for people and the model to read; undefined when there is none or it isn't translated. */
export function displayName(name: string | undefined): string | undefined {
  return name && name.length > 0 && !isUntranslatedName(name) ? name : undefined
}

/** The interface for looking up names in the item table (packdata's ItemTable satisfies it). */
export interface LocalNames {
  get(id: string, meta?: number): { name: string; en?: string; variants?: number } | undefined
  byEnglishName(id: string, english: string): { name: string; en?: string } | undefined
  /**
   * For things with only an English name and no id (attached pipes, the container something is in): the one in the
   * whole table whose English name is exactly that.
   */
  byEnglishNameAlone?(english: string): { name: string; en?: string } | undefined
}

/**
 * The local item table (display names in the pack's language). Set once when the brain starts (main.ts); when it
 * isn't set (no local packdata), names are the English ones from the server.
 * It lives in the module instead of being passed down layer by layer: what comes back from the server is laid out
 * everywhere (inventory, chests, task results, events), and every place should use the same names.
 */
let localNames: LocalNames | undefined

/**
 * The interface for looking up names in the fluid table (packdata's FluidTable satisfies it): registry name → display
 * name, English name.
 */
export interface LocalFluids {
  get(fluid: string): { name: string; en?: string } | undefined
}

let localFluids: LocalFluids | undefined

export function useLocalNames(names: LocalNames | undefined, fluids?: LocalFluids): void {
  localNames = names
  localFluids = fluids
}

/**
 * A fluid's name for the model: the display name from the local packdata if it has one, otherwise what the body gave
 * (English), otherwise the registry name.
 * fluid is the registry name (molten.steel), given the display name from the body.
 */
export function fluidName(fluid: string | undefined, given?: string): string {
  const local = fluid !== undefined ? localFluids?.get(fluid) : undefined
  // In English the body's name beats a Chinese one when packdata has no English name for this fluid
  return (local !== undefined ? localName(local) : undefined) ?? displayName(given) ?? local?.name ?? fluid ?? 'fluid'
}

/**
 * A fluid tank: how much it holds, how much it can hold, and of what (with the registry name, useful for looking up
 * recipes); an empty tank has only its capacity.
 */
export function tankText(t: Tank): string {
  const capacity = typeof t.capacity === 'number' ? t.capacity : undefined
  if (t.fluid === undefined || !((t.amount ?? 0) > 0)) return `empty${capacity !== undefined ? ` (holds up to ${capacity} mB)` : ''}`
  return `${t.amount}${capacity !== undefined ? ` of ${capacity}` : ''} mB ${fluidName(t.fluid, t.name)} [fluid ${t.fluid}]`
}

/** All fluid tanks of a block as one sentence; an empty string when it has none. */
export function tanksText(tanks: readonly Tank[] | undefined): string {
  if (!tanks || tanks.length === 0) return ''
  return `${tanks.length === 1 ? 'tank' : 'tanks'}: ${tanks.map(tankText).join('; ')}`
}

/** How to get at what is in a cover: several results end with this same sentence. */
export const COVER_NOTE =
  'What a cover holds is not in the block\'s own slots: it is behind the cover\'s own screen, opened by sneaking and right-clicking that face. deposit_items / withdraw_items reach it with container {x, y, z, side, sneak: true}; open_screen with "at", "side" and sneak: true shows it.'

/** A cover as one sentence: which side, what it is, and for those that hold things, what is in it. */
export function coverText(c: Cover, itemLimit = 12): string {
  const what = c.id !== undefined ? `${nameOf(c) ?? c.id} [${itemKey({ id: c.id, meta: c.meta ?? 0 })}]` : (displayName(c.name) ?? 'a cover')
  let s = `cover on its ${c.side} face: ${what}`
  if (c.slots !== undefined) {
    const merged = mergeItems(c.items ?? [])
    const hidden = Math.max(0, merged.length - itemLimit) + count(c.moreKinds)
    const listed = merged.slice(0, itemLimit).map((m) => formatItem(m)).join(', ')
    s += `, ${c.usedSlots ?? '?'}/${c.slots} slots used: ${merged.length === 0 && hidden === 0 ? 'empty' : `${listed}${hidden > 0 ? `${listed ? ', ' : ''}… and ${hidden} more kinds` : ''}`}`
  } else if (c.screen === true) s += ' (has a screen of its own)'
  return s
}

/** Whether any cover can hold things (whether the end of the result should say how to get at them). */
export const holdsCoverItems = (x: { covers?: readonly Cover[] }): boolean => (x.covers ?? []).some((c) => c.slots !== undefined)

/**
 * A thing's name for the model: the display name when there is a local item table, otherwise the English name from
 * the server.
 * - First the English name from the server is matched under the same id (for blocks in the world and items with extra
 *   data, only this is accurate);
 * - then id + meta is looked up (not when block is true: a block's meta is its facing and the like, not the item's
 *   meta).
 *   When one id + meta has several variants told apart only by extra data (Tinkers' tools, one per material), the
 *   name in the table belongs to just one of them:
 *   if the server gave a name and it doesn't match the table's, the one at hand is another variant, and the server's
 *   name is used (English but accurate);
 * - if there is still no match, or there is no id at all (the body reported only a name: attached pipes, the
 *   container something is in), the English name is matched across the whole table;
 * - failing all that, it is the name the server gave (an untranslated language key doesn't count as a name).
 */
export function nameOf(x: { id?: unknown; meta?: unknown; name?: unknown }, opts: { block?: boolean; lang?: Language } = {}): string | undefined {
  const server = typeof x.name === 'string' ? displayName(x.name) : undefined
  if (localNames && typeof x.id === 'string') {
    const byName = server !== undefined ? localNames.byEnglishName(x.id, server) : undefined
    if (byName) return gameName(byName, opts.lang)
    if (!opts.block) {
      const exact = localNames.get(x.id, typeof x.meta === 'number' ? x.meta : undefined)
      if (exact && !(exact.variants && server !== undefined)) return gameName(exact, opts.lang)
    }
  }
  if (localNames && server !== undefined) {
    const alone = localNames.byEnglishNameAlone?.(server)
    if (alone) return gameName(alone, opts.lang)
  }
  return server
}

/**
 * JSON given to the model as it is, such as task results and error details: things in it that have an id get (or have
 * replaced) the local item table's name.
 * Returned unchanged when there is no local item table.
 */
export function withLocalNames(value: unknown, depth = 0): unknown {
  if (!localNames || depth > 6 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => withLocalNames(v, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) out[k] = withLocalNames(v, depth + 1)
  const thing = value as { id?: unknown; meta?: unknown; name?: unknown }
  if (typeof thing.id === 'string' && thing.id.includes(':')) {
    const name = nameOf(thing)
    if (name !== undefined) out.name = name
  }
  return out
}

/**
 * The names in a tool result's data (the copy for the programs it writes): for everything with an id (items, blocks,
 * containers, machines), name becomes the game's display name and the English name from the body stays in en. One
 * rule everywhere: name is the name seen in the game, en the English original (as the local item table and the quest
 * book write it).
 * The text results have display names already; if data didn't, a program would have to translate its tallies itself,
 * and what it came up with might not be what the game calls them.
 * Left unchanged when there is no local item table or it doesn't have the thing. Attached pipes (attached) have only
 * a name and no id, and are replaced by name.
 * Only things that already have a name are changed: those without name (a list entry with just id, meta and count)
 * get no extra field, and the shape stays the same.
 */
export function dataWithLocalNames(value: unknown, depth = 0, key = ''): unknown {
  if ((!localNames && !localFluids) || depth > 10 || value === null || typeof value !== 'object') return value
  // The data a block stores itself and what it says itself (inspect_block's detail) are original text: not a
  // character is touched
  if (key === 'saved' || key === 'says') return value
  if (Array.isArray(value)) {
    // A long run of numbers (cells and runs, one index per cell) needn't be looked at
    if (typeof value[0] === 'number') return value
    return value.map((v) => dataWithLocalNames(v, depth + 1, key))
  }
  const thing = value as { id?: unknown; meta?: unknown; name?: unknown; en?: unknown; x?: unknown; count?: unknown; fluid?: unknown; fluidName?: unknown; fluidEn?: unknown }
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) out[k] = dataWithLocalNames(v, depth + 1, k)
  // Fluids (in tanks, input and output hatches): the same rule, the name is the game's display name and the English
  // one from the body stays in en (fluidEn on hatches)
  if (typeof thing.fluid === 'string') {
    const info = localFluids?.get(thing.fluid)
    const local = info !== undefined ? localName(info) : undefined
    if (local !== undefined) {
      if (typeof thing.fluidName === 'string') {
        if (local !== thing.fluidName && thing.fluidEn === undefined) out.fluidEn = thing.fluidName
        out.fluidName = local
      } else if (typeof thing.name === 'string' && typeof thing.id !== 'string') {
        if (local !== thing.name && thing.en === undefined) out.en = thing.name
        out.name = local
      }
    }
    if (typeof thing.id !== 'string') return out
  }
  const named = typeof thing.id === 'string' && thing.id.includes(':')
  // When the name is no longer English (a display name the tool took from the local packdata itself, a form with a
  // number), leave it alone
  if (typeof thing.name === 'string' && /^[\x20-\x7e]*$/.test(thing.name) && (named || key === 'attached')) {
    // A block in the world (it has coordinates and no count): its meta is its facing and the like, so don't look it
    // up as an item's meta
    const block = typeof thing.x === 'number' && typeof thing.count !== 'number'
    const local = nameOf(thing, { block })
    if (local !== undefined && local !== thing.name) {
      const english = typeof thing.name === 'string' ? displayName(thing.name) : undefined
      if (english !== undefined && thing.en === undefined) out.en = english
      out.name = local
    }
  }
  return out
}

/** dataSlots: also which slots hold stacks with data of their own (for the listing of one whole container). */
export function formatItem(m: MergedItem, opts: { dataSlots?: boolean } = {}): string {
  let s = `${m.count}× ${itemKey(m)}`
  const name = nameOf(m)
  if (name) s += ` "${name}"`
  if (m.minDurability !== undefined) s += ` (${Math.round(m.minDurability * 100)}% durability)`
  if (m.damageRanges?.length) s += ` [raw damage ${m.damageRanges.map((r) => `${r.min}${r.max !== r.min ? `–${r.max}` : ''}/${r.limit}`).join(', ')}]`
  if (m.fluidContainer) s += ` {container: ${tankText(m.fluidContainer)}}`
  if (opts.dataSlots && m.dataSlots?.length) s += ` <data: slot ${m.dataSlots.join(', ')}${m.moreDataSlots ? ` and ${m.moreDataSlots} more` : ''}>`
  return s
}

export function formatItems(items: readonly (Item | InventoryItem)[], limit: number): string {
  const merged = mergeItems(items)
  if (merged.length === 0) return 'empty'
  const shown = merged.slice(0, limit).map((m) => formatItem(m)).join(', ')
  return merged.length > limit ? `${shown}, … and ${merged.length - limit} more kinds` : shown
}

export const SKIPPED_EXAMPLES_SHOWN = 5

/**
 * Trims a task result before the model sees it: an area task's skippedExamples is a string of coordinates, of which
 * only the first few are kept with a note on how many more there are.
 * The other fields (removed, placed, skipped, freeSlots, level, clearedDownTo, moved, missing, …) are kept as they
 * are.
 */
export function trimTaskResult(result: Record<string, unknown>): Record<string, unknown> {
  const examples = result.skippedExamples
  if (!Array.isArray(examples) || examples.length <= SKIPPED_EXAMPLES_SHOWN) return result
  return {
    ...result,
    skippedExamples: examples.slice(0, SKIPPED_EXAMPLES_SHOWN),
    skippedExamplesNotShown: examples.length - SKIPPED_EXAMPLES_SHOWN,
  }
}

export function formatTask(task: TaskInfo, opts: { params?: boolean } = {}): string {
  let s = `${task.id} ${task.type} [${task.state}]`
  const p = task.progress
  if (p && (task.state === 'running' || task.state === 'queued')) {
    if (typeof p.done === 'number' && typeof p.total === 'number') s += ` ${p.done}/${p.total}`
    if (p.phase) s += ` ${p.phase}`
    if (p.note) s += ` (${p.note})`
  }
  if (opts.params && task.params) s += ` params=${compactJson(withLocalNames(task.params), 300)}`
  const lines = taskLines(task)
  if (task.state === 'failed' || task.error) {
    const e = task.error
    s += ` error=${e?.code ?? 'unknown'}`
    if (e?.message) s += `: ${e.message}`
    if (e?.detail && Object.keys(e.detail).length > 0) {
      s += lines.error ? lines.error.map((l) => `; ${l}`).join('') : ` detail=${compactJson(withLocalNames(e.detail), 300)}`
    }
  }
  if (task.result && Object.keys(task.result).length > 0) {
    const label = task.state === 'done' ? 'result' : 'partial result'
    s += lines.result ? `; ${label}: ${lines.result.join('; ')}` : ` ${label}=${compactJson(withLocalNames(trimTaskResult(task.result)), 600)}`
  }
  return s
}

/**
 * Some tasks' error details and results are tables (the result of building from a blueprint, the ingredients missing
 * when crafting): as raw JSON they are long, and once cut the model can't see the second half.
 * Tasks of this kind are laid out here as a few lines of short text (field names follow the protocol). For an item
 * that isn't in the return value, the caller gives compact JSON as usual.
 */
export function taskLines(task: TaskInfo): { error?: string[]; result?: string[] } {
  // Walking, area tasks and building from blueprints lay out scaffolding and what was dug on the way in their own
  // results; other tasks (going to a chest, a machine, water, …) also pillar and dig on the way, and that goes after
  // their own results
  if (task.result && !TERRAIN_OWN_TYPES.has(task.type) && hasTerrainLines(task.result)) {
    const rest: Record<string, unknown> = { ...task.result }
    for (const key of TERRAIN_KEYS) delete rest[key]
    const inner = taskLines({ ...task, result: rest })
    const own = inner.result ?? (Object.keys(rest).length > 0 ? [compactJson(withLocalNames(trimTaskResult(rest)), 600)] : [])
    return { ...inner, result: [...own, ...terrainLines(task.result)] }
  }
  const out: { error?: string[]; result?: string[] } = {}
  const detail = task.error?.detail
  const result = task.result
  if (task.type === 'blueprint') {
    if (detail && Object.keys(detail).length > 0) out.error = blueprintErrorLines(detail)
    if (result && Object.keys(result).length > 0) out.result = blueprintResultLines(result)
  } else if (task.type === 'collect') {
    if (result && Object.keys(result).length > 0) out.result = collectResultLines(result)
  } else if (task.type === 'craft') {
    if (detail && Array.isArray(detail.missing)) out.error = craftErrorLines(detail)
    if (result && isRecord(result.item)) out.result = craftResultLines(result)
  } else if (task.type === 'process') {
    // When a machine didn't take the ingredients or didn't start, detail is that machine's state
    if (detail && (typeof detail.storedEU === 'number' || typeof detail.recipes === 'string')) out.error = processErrorLines(detail)
    // The result of leaving after loading (leave) has no products; it is "put in, the machine started" and the
    // machine's state at that moment
    if (result && result.left === true) out.result = processLeftLines(result, task.params)
    else if (result && Array.isArray(result.outputs)) out.result = processResultLines(result, task.params)
  } else if (task.type === 'place' || task.type === 'fill' || task.type === 'flatten' || task.type === 'dig' || task.type === 'clear') {
    // A place or fill that placed nothing also goes here: the reasons for skipping are whole sentences and would be
    // cut inside JSON
    const placeLike = (task.type === 'place' || task.type === 'fill') && result !== undefined && (isRecord(result.skipped) || count(result.cameOutDifferent) > 0 || Array.isArray(result.cameOutAs))
    if (result && (Array.isArray(result.placedItems) || placeLike || hasTerrainLines(result))) out.result = areaResultLines(result)
  } else if (task.type === 'goto' || task.type === 'goto_player' || task.type === 'follow') {
    if (result && isRecord(result.block)) out.result = moveResultLines(result, task.type === 'goto' ? task.params : undefined)
  } else if (task.type === 'use') {
    if (result && (typeof result.used === 'string' || Array.isArray(result.gained))) out.result = useResultLines(result, task.params)
  } else if (task.type === 'hold') {
    if (result && typeof result.held === 'number') out.result = holdResultLines(result, task.params)
  }
  return out
}

/** Converts Minecraft's dayTime (0–23999, where 0 is 6 in the morning) to clock time. */
export function formatDayTime(dayTime: number): string {
  const t = ((dayTime % 24000) + 24000) % 24000
  const hour = Math.floor(t / 1000 + 6) % 24
  const minute = Math.floor(((t % 1000) * 60) / 1000)
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

export function formatStatus(status: BotStatus, opts: { itemLimit?: number } = {}): string {
  if (!status.online) return `${status.name}: OFFLINE (not in the game world; nothing can be done until it is brought online)`
  const lines: string[] = []
  const flags: string[] = []
  if (status.inWater) flags.push('in water')
  if (status.onGround === false) flags.push(airText(status.aboveGround, status.motion))
  if (status.flying === true) flags.push('flying (hold_keys: jump climbs, sneak sinks, fly: false ends it)')
  else if (status.canFly === true) flags.push('able to fly (hold_keys with fly: true starts it)')
  lines.push(
    `${status.name}: online in ${dimName(status.dim)} at block ${formatPos(status.block ?? status.pos)}` +
      `, health ${status.health ?? '?'}/${status.maxHealth ?? '?'}, food ${status.food ?? '?'}` +
      (flags.length > 0 ? `, ${flags.join(', ')}` : ''),
  )
  const effects = (status.effects ?? []).map((e) => `${e.name}${e.level > 1 ? ` ${e.level}` : ''} (${e.seconds} s left)`)
  if (effects.length > 0 || typeof status.walkSpeed === 'number') {
    lines.push(`${effects.length > 0 ? `Effects: ${effects.join(', ')}` : 'Effects: none'}${typeof status.walkSpeed === 'number' ? `; you walk at ${Math.round(status.walkSpeed * 100)}% of a player's usual speed` : ''}`)
  }
  if (status.held) lines.push(`Holding: ${formatItem(mergeItems([status.held])[0]!)}`)
  // Tools get a line of their own and are all listed: what the model most needs to know before working is which tools
  // it has, and that must not be crowded out by a long string of odds and ends.
  const inv = status.inventory ?? []
  const tools = inv.filter((i) => typeof i.durability === 'number')
  const others = inv.filter((i) => typeof i.durability !== 'number')
  lines.push(`Tools: ${tools.length > 0 ? formatItems(tools, 12) : 'none'}`)
  lines.push(`Inventory (${status.freeSlots ?? '?'} of 36 slots free): ${formatItems(others, opts.itemLimit ?? 40)}`)
  const armor = (status.armor ?? []).filter((a): a is Item => a !== null && a !== undefined)
  if (armor.length > 0) lines.push(`Armor: ${formatItems(armor, 4)}`)
  for (const w of status.worn ?? []) lines.push(`Worn ${wornText(w)}`)
  lines.push(`Current task: ${status.task ? formatTask(status.task) : 'none'}`)
  const queue = status.queue ?? []
  if (queue.length > 0) lines.push(`Queued tasks: ${queue.map((t) => `${t.id} ${t.type}`).join(', ')}`)
  if (status.settings && Object.keys(status.settings).length > 0) {
    lines.push(
      `Settings: ${Object.entries(status.settings)
        .map(([k, v]) => `${k}=${String(v)}`)
        .join(', ')}`,
    )
  }
  return lines.join('\n')
}

/** A position with decimals (half a block matters when flying). */
export function exactPos(p: { x: number; y: number; z: number }): string {
  const n = (v: number): string => String(Math.round(v * 100) / 100)
  return `(${n(p.x)}, ${n(p.y)}, ${n(p.z)})`
}

/**
 * How far it moved in which direction in the last moment (blocks per tick, 20 ticks a second); not moving when it
 * hardly moved.
 */
export function motionText(m: Vec3 | undefined): string {
  if (!m) return ''
  const parts: string[] = []
  if (Math.abs(m.y) >= 0.005) parts.push(`${m.y > 0 ? 'up' : 'down'} ${Math.abs(m.y)}`)
  const flat = Math.round(Math.hypot(m.x, m.z) * 100) / 100
  if (flat >= 0.01) parts.push(`${flat} sideways (x ${m.x}, z ${m.z})`)
  return parts.length > 0 ? `moving ${parts.join(' and ')} blocks per tick` : 'not moving'
}

/** When not on the ground: how high above what is below, and how it moved in the last moment. */
export function airText(aboveGround: number | undefined, motion: Vec3 | undefined): string {
  const height = typeof aboveGround === 'number' ? `${aboveGround} blocks above the ground` : 'nothing below you within 256 blocks (or not loaded)'
  const moving = motionText(motion)
  return `in the air, ${height}${moving ? `, ${moving}` : ''}`
}

/**
 * The single values (numbers, text, switches) in the data an item stores itself, written as path=value, max at most;
 * for lists only the number of entries is given.
 */
export function dataValues(data: unknown, max: number): string {
  const out: string[] = []
  let more = 0
  const put = (path: string, text: string): void => {
    if (out.length < max) out.push(`${path}=${text}`)
    else more++
  }
  const walk = (v: unknown, path: string): void => {
    if (Array.isArray(v)) put(path, `[${v.length} entr${v.length === 1 ? 'y' : 'ies'}]`)
    else if (isRecord(v)) for (const [k, x] of Object.entries(v)) walk(x, path ? `${path}.${k}` : k)
    else put(path, typeof v === 'string' ? JSON.stringify(v) : String(v))
  }
  walk(data, '')
  return out.length === 0 ? '' : `${out.join(', ')}${more > 0 ? `, … and ${more} more` : ''}`
}

export const WORN_VALUES_SHOWN = 16

/**
 * Something worn outside the armor slots: where it is, what it is, its tanks, and the values in the data it stores
 * itself (keys are the names that mod chose, unchanged).
 */
export function wornText(w: WornItem): string {
  const name = nameOf(w)
  const parts = [`on your ${w.slot}: ${name ? `"${name}" ` : ''}[${itemKey(w)}]`]
  const tanks = tanksText(w.tanks)
  if (tanks) parts.push(tanks)
  const values = dataValues(w.data, WORN_VALUES_SHOWN)
  if (values) parts.push(`its data: ${values}${w.dataCut === true ? ' (cut short)' : ''}`)
  return parts.join('; ')
}

export function formatServerInfo(info: ServerInfo, botName: string, botDim: number | undefined): string {
  const lines: string[] = []
  const time: string[] = []
  if (typeof info.dayTime === 'number') time.push(`${formatDayTime(info.dayTime)} (${info.isDay === false ? 'night' : 'day'})`)
  if (info.raining !== undefined) time.push(info.raining ? 'raining' : 'clear')
  if (typeof info.tps === 'number' && info.tps < 15) time.push(`server is lagging (TPS ${info.tps.toFixed(1)})`)
  if (time.length > 0) lines.push(`Game time: ${time.join(', ')}`)
  const others = (info.players ?? []).filter((p) => p.name !== botName)
  if (others.length === 0) {
    lines.push('Players online: none')
  } else {
    const shown = others.slice(0, 20).map((p) => {
      const where = p.dim !== undefined && botDim !== undefined && p.dim !== botDim ? `in ${dimName(p.dim)} ` : ''
      return `${p.name}${p.isBot ? ' (bot)' : ''} ${where}at ${formatPos(p.pos)}`
    })
    lines.push(`Players online: ${shown.join('; ')}${others.length > 20 ? `; … ${others.length - 20} more` : ''}`)
  }
  return lines.join('\n')
}

export const SHARED_NOTE = 'one inventory shared with the blocks linked to it, such as ender chests of the same colours or linked ender barrels: what it holds is counted once, at one of them'

/**
 * The key by which the same storage place is recognized when the answers of several world.stock calls are put
 * together: one ME network and one shared inventory (ender chests, linked ender tanks) each count as one place;
 * the rest go by position, where a block's own slots and the covers on its sides are different storage places.
 */
/** The note for when a network reads too many networks through interfaces to follow every one. */
export const MORE_NETWORKS_NOTE = 'this network reads more ME networks through interfaces than were followed: what those keep is in its terminal list but not counted separately here'

export function stockPlaceKey(place: StockPlace): string {
  if (place.kind === 'me_terminal' && typeof place.network === 'string') return `me:${place.network}`
  if (place.kind !== 'cover' && typeof place.shared === 'string') return `shared:${place.shared}`
  const at = `${place.x},${place.y},${place.z},${place.kind === 'cover' ? (place.side ?? '') : ''}`
  // A block in another dimension: not the same place as the one at the same position in this dimension
  return place.dim !== undefined ? `${place.dim}@${at}` : at
}

/**
 * Merges the storage places of the same thing from several world.stock calls into one list in which everything counts
 * once: the union by stockPlaceKey, keeping only the first place for a key;
 * the readBy of the one kept is the union of all readBys;
 * dropped: the sum of the counts of the repeated places (to be subtracted after adding up the totals of the answers).
 */
export function mergeStockPlaces(lists: readonly (readonly StockPlace[] | undefined)[]): { places: StockPlace[]; dropped: number } {
  const places = new Map<string, StockPlace>()
  let dropped = 0
  for (const list of lists) {
    for (const place of list ?? []) {
      const key = stockPlaceKey(place)
      const kept = places.get(key)
      if (!kept) {
        places.set(key, place)
        continue
      }
      dropped += place.count
      const readBy = [...new Set([...(kept.readBy ?? []), ...(place.readBy ?? [])])]
      if (readBy.length > (kept.readBy?.length ?? 0)) places.set(key, { ...kept, readBy })
    }
  }
  return { places: [...places.values()], dropped }
}

export function formatContainer(c: ContainerInfo, itemLimit: number, opts: { dataSlots?: boolean } = {}): string {
  // Drawers (Storage Drawers) are marked: their "slots" are drawer compartments, the counts are real stock, and one
  // compartment can hold over ten thousand
  const drawers = c.kind === 'drawers' || c.kind === 'drawer_controller'
  // ME terminal (Applied Energistics): a part on one side of a cable that lists what is stored in its network and has
  // no slots
  const terminal = c.kind === 'me_terminal'
  const kind = c.kind === 'drawers' ? ' [drawers]' : c.kind === 'drawer_controller' ? ' [drawer controller]' : c.kind === 'deep_storage' ? ' [bulk storage]' : terminal ? ` [ME terminal${c.side ? ` on the ${c.side} face` : ''}]` : c.kind === 'me_network' ? ' [ME network]' : c.kind ? ` [${c.kind}]` : ''
  // GregTech machines: input and output slots are counted separately (the size of the whole inventory also counts
  // slots the player doesn't put things in and doesn't tell how many ingredients fit)
  const ms = c.machineSlots
  const machineSlotText =
    ms === undefined
      ? undefined
      : typeof ms.inputs === 'number' || typeof ms.outputs === 'number'
        ? ` ${[typeof ms.inputs === 'number' ? `input slots ${ms.inputsUsed ?? '?'}/${ms.inputs} used` : '', typeof ms.outputs === 'number' ? `output slots ${ms.outputsUsed ?? '?'}/${ms.outputs} used` : ''].filter(Boolean).join(', ')}`
        : typeof ms.slots === 'number'
          ? ` ${ms.slotsUsed ?? '?'}/${ms.slots} slots used`
          : undefined
  const slots = machineSlotText ?? (c.slots !== undefined ? ` ${c.usedSlots ?? '?'}/${c.slots} ${drawers ? 'drawer slots' : 'slots'} used` : '')
  const head = `${formatPos(c)} ${nameOf(c, { block: true }) ?? c.id} [${c.id}]${kind}${slots}`
  const notes: string[] = []
  // A drawer controller holds nothing itself: see what it manages with list_drawers
  if (c.kind === 'drawer_controller' && c.slaveOf) notes.push(`opens the drawers of the controller at ${formatPos(c.slaveOf)}; the library function list_drawers lists what they hold, given either position`)
  else if (c.kind === 'drawer_controller') notes.push(`manages ${c.drawers ?? '?'} drawer block(s); the library function list_drawers lists what they hold, given this position`)
  // Barrels, super chests: they hold one kind of thing and the count is the real stock (their slots show only the
  // output group)
  if (c.kind === 'deep_storage') notes.push(`holds one kind of item in bulk; real count${typeof c.capacity === 'number' ? `, room for ${c.capacity} in all` : ''}`)
  // Ender chests, linked ender tanks: several of them are the same chest
  if (c.shared) notes.push(SHARED_NOTE)
  if (c.controller) notes.push(`managed by the drawer controller at ${formatPos(c.controller)}`)
  if (terminal && c.online !== false && !c.sameNetworkAs) notes.push(`what its ME network stores${typeof c.kinds === 'number' ? `, ${c.kinds} kind(s)` : ''}; real counts${(c.items ?? []).some((it) => it.own !== undefined && it.own < (it.count ?? 1)) ? '; part of it sits in the chests, drawers, barrels or other networks its storage buses read' : ''}`)
  // A network read through an interface: its terminal isn't in this answer; take from the terminal of the network
  // that reads it
  if (c.kind === 'me_network') notes.push(`ME network ${c.network ?? '?'}, reached through an interface by the network of the terminal at ${formatPos(c)}; withdraw there; what that network stores itself, real counts`)
  // An ME storage bus faces it: its contents are also visible in that network's terminal
  if (c.dim !== undefined) notes.push(`in dimension ${c.dim}, reached by an ME network across worlds`)
  if (c.moreNetworks) notes.push(MORE_NETWORKS_NOTE)
  if (c.readBy && c.readBy.length > 0) notes.push(`an ME network's storage bus faces it (${c.readBy.join(', ')}), so its items also show in that network's terminals${c.outOfRange ? '; listed although out of range because a network listed here reaches it' : ''}`)
  if (ms !== undefined && typeof ms.circuit === 'number') notes.push(ms.circuit > 0 ? `programmed circuit ${ms.circuit} set (a setting of its own, not in a slot)` : 'no programmed circuit set')
  const auto = attachedText(c.attached)
  if (auto) notes.push(auto)
  // What the fluid tanks hold now (a machine's tanks, storage tanks, super tanks)
  const tanks = tanksText(c.tanks)
  if (tanks) notes.push(tanks)
  const note = notes.length > 0 ? ` (${notes.join('; ')})` : ''
  // Covers on each side get a line each: those that hold things say what is in them (these aren't in its own slots)
  const covers = (c.covers ?? []).map((cover) => `\n  ${coverText(cover, Math.min(itemLimit, 12))}`).join('')
  if (c.kind === 'drawer_controller') return `${head}${note}${covers}`
  // A dark terminal shows nothing; when another terminal of the same network has already listed the contents, they
  // aren't listed again here (it isn't empty)
  if (terminal && c.online === false) return `${head}${note}: dark (its network has no power or no channel for it): nothing can be seen or taken through it`
  if (terminal && c.sameNetworkAs) return `${head}${note}: the same ME network as the terminal at ${formatPos(c.sameNetworkAs)}; its contents are listed there`
  // Kinds that aren't listed are counted together: only the first itemLimit are listed here, plus those the body
  // itself didn't give (moreKinds). How to see everything is for the calling tool to say in its result
  const merged = mergeItems(c.items ?? [])
  const hidden = Math.max(0, merged.length - itemLimit) + count(c.moreKinds)
  // One container listed whole: the stacks that carry data of their own are marked with their slots
  const whole = opts.dataSlots ?? itemLimit === Number.POSITIVE_INFINITY
  const listed = merged.slice(0, itemLimit).map((m) => formatItem(m, { dataSlots: whole })).join(', ')
  // Only the kinds a query found are here: say how many of how many, so that none found is not read as empty
  if (typeof c.matched === 'number') {
    const of = typeof c.kinds === 'number' ? ` of its ${c.kinds} kinds` : ' of its kinds'
    if (c.matched === 0) return `${head}${note}: none${of} match${covers}`
    return `${head}${note}: ${c.matched}${of} match: ${listed}${hidden > 0 ? `${listed ? ', ' : ''}… and ${hidden} more that match` : ''}${covers}`
  }
  return `${head}${note}: ${merged.length === 0 && hidden === 0 ? 'empty' : `${listed}${hidden > 0 ? `${listed ? ', ' : ''}… and ${hidden} more kinds` : ''}`}${covers}`
}

const SEEN_KINDS: Record<string, string> = { container: 'container', drawers: 'drawers', deep_storage: 'bulk storage', drawer_controller: 'drawer controller', machine: 'machine', me_terminal: 'ME terminal' }

/**
 * Where a player stands, which way they face, what their crosshair points at and which containers are in front of
 * them (world.player). English, for the model.
 */
export function formatPlayerView(name: string, view: PlayerView): string {
  const lines = [`${name} is in ${dimName(view.dim)} at ${formatPos(view.block ?? view.pos)}${view.facing ? `, facing ${view.facing}` : ''}.`]
  const seen = (b: NonNullable<PlayerView['lookingAt']>): string => {
    const kind = b.kind ? ` (${SEEN_KINDS[b.kind] ?? b.kind})` : ''
    const auto = attachedText(b.attached)
    return `${nameOf(b, { block: true }) ?? b.id ?? 'a block'} at ${formatPos(b)}${kind}${typeof b.dist === 'number' ? `, ${b.dist.toFixed(0)} blocks from them` : ''}${auto ? `; ${auto}` : ''}`
  }
  lines.push(view.lookingAt ? `Crosshair on: ${seen(view.lookingAt)}.` : 'Crosshair on nothing within reach of sight.')
  const ahead = (view.ahead ?? []).filter((b) => !(view.lookingAt && b.x === view.lookingAt.x && b.y === view.lookingAt.y && b.z === view.lookingAt.z))
  if (ahead.length > 0) lines.push(`Containers in front of them, most directly ahead first:\n${ahead.map((b) => `- ${seen(b)}`).join('\n')}`)
  lines.push(...equipmentLines(view))
  return lines.join('\n')
}

/** A stack someone holds or wears, in one phrase: what it is, the name it was given, wear, and what it does in a fight. */
export function equippedText(w: EquippedItem): string {
  const name = nameOf(w)
  const given = w.customName !== undefined && w.customName !== name ? ` named "${w.customName.replace(/§./g, '')}"` : ''
  const facts = [
    typeof w.durability === 'number' ? `${Math.round(w.durability * 100)}% durability` : '',
    typeof w.attackDamage === 'number' ? `+${w.attackDamage} attack damage` : '',
    typeof w.enchantDamage === 'number' ? `+${w.enchantDamage} from enchantments` : '',
    typeof w.armorPoints === 'number' ? `${w.armorPoints} armor` : '',
    w.data === true ? 'carries data' : '',
    // Worn, but a bystander sees the skin there, or another piece drawn over it
    w.hidden === true ? 'hidden' : w.shownAs !== undefined ? `shown as ${shownName(w.shownAs)}` : '',
  ].filter(Boolean)
  return `${w.count > 1 ? `${w.count}× ` : ''}${itemKey({ id: w.id, meta: w.meta ?? 0 })}${name ? ` "${name}"` : ''}${given}${facts.length > 0 ? ` (${facts.join(', ')})` : ''}`
}

/** A cosmetic piece by the name a bystander would call it, or by its id when it has none. */
function shownName(i: Item): string {
  const name = nameOf(i)
  return name ? `"${name}"` : itemKey({ id: i.id, meta: i.meta ?? 0 })
}

/** What someone holds and wears (a player's view, or one entity), a line each. */
export function equipmentLines(x: { held?: EquippedItem | null; armor?: EquippedItem[]; armorShown?: EquippedItem[] }): string[] {
  // A body too old to say gives neither: then nothing is said here either
  if (x.held === undefined && x.armor === undefined && x.armorShown === undefined) return []
  const armor = (x.armor ?? []).map((a) => `${a.place ?? 'armor'}: ${equippedText(a)}`)
  // A cosmetic piece where nothing is worn: it looks like armor and protects from nothing
  armor.push(...(x.armorShown ?? []).map((a) => `${a.place ?? 'armor'}: nothing, shown as ${shownName(a)}`))
  return [`Holding: ${x.held ? equippedText(x.held) : 'nothing'}.`, armor.length > 0 ? `Wearing: ${armor.join('; ')}.` : 'Wearing no armor.']
}

export function formatEntities(entities: readonly EntityInfo[]): string {
  if (entities.length === 0) return 'none'
  const players: string[] = []
  const groups = new Map<string, { count: number; nearest: number }>()
  for (const e of entities) {
    const dist = typeof e.dist === 'number' ? e.dist : Number.NaN
    if (e.type === 'player') {
      players.push(`player ${e.name ?? '?'} at ${formatPos(e.pos)}${Number.isNaN(dist) ? '' : ` (${dist.toFixed(0)} blocks away)`}`)
      continue
    }
    const label =
      e.type === 'item' ? `dropped item ${e.item ? `${itemKey(e.item)}${quoted(e.item)}` : (e.name ?? '?')}` : `${e.type} ${e.name ?? '?'}`
    const amount = e.type === 'item' && e.item && typeof e.item.count === 'number' ? e.item.count : 1
    const g = groups.get(label) ?? { count: 0, nearest: Number.POSITIVE_INFINITY }
    g.count += amount
    if (!Number.isNaN(dist)) g.nearest = Math.min(g.nearest, dist)
    groups.set(label, g)
  }
  const rest = [...groups.entries()]
    .sort((a, b) => a[1].nearest - b[1].nearest)
    .slice(0, 20)
    .map(([label, g]) => `${g.count}× ${label}${Number.isFinite(g.nearest) ? ` (nearest ${g.nearest.toFixed(0)} away)` : ''}`)
  const extra = groups.size > 20 ? [`… ${groups.size - 20} more kinds`] : []
  return [...players, ...rest, ...extra].join('; ')
}

// ── Terrain scan ──

export const FULL_GRID_MAX = 24

interface ScanSummary {
  width: number
  depth: number
  histogram: [number, number][] // [y, number of columns], ascending by y
  topBlocks: [string, number][] // [block id, number of columns], descending by number of columns
  liquidIds: Set<string> // which of topBlocks are liquids
  minY: number
  maxY: number
  modeY: number
  meanY: number
  empty: number
}

export function summarizeScan(scan: ScanResult): ScanSummary {
  const hist = new Map<number, number>()
  const tops = new Map<string, number>()
  let sum = 0
  let n = 0
  let empty = 0
  scan.heights.forEach((row, zi) => {
    row.forEach((y, xi) => {
      if (typeof y !== 'number' || y < 0) {
        empty++
        return
      }
      hist.set(y, (hist.get(y) ?? 0) + 1)
      sum += y
      n++
      const idx = scan.tops?.[zi]?.[xi]
      const id = typeof idx === 'number' ? scan.palette?.[idx] : undefined
      if (id) tops.set(id, (tops.get(id) ?? 0) + 1)
    })
  })
  const histogram = [...hist.entries()].sort((a, b) => a[0] - b[0])
  let modeY = -1
  let modeCount = -1
  for (const [y, c] of histogram) {
    if (c > modeCount) {
      modeY = y
      modeCount = c
    }
  }
  const liquidIds = new Set<string>()
  for (const idx of scan.liquidPalette ?? []) {
    const id = scan.palette?.[idx]
    if (id) liquidIds.add(id)
  }
  return {
    width: scan.x2 - scan.x1 + 1,
    depth: scan.z2 - scan.z1 + 1,
    histogram,
    liquidIds,
    topBlocks: [...tops.entries()].sort((a, b) => b[1] - a[1]),
    minY: histogram.length > 0 ? histogram[0]![0] : -1,
    maxY: histogram.length > 0 ? histogram[histogram.length - 1]![0] : -1,
    modeY,
    meanY: n > 0 ? sum / n : -1,
    empty,
  }
}

function scanHeader(scan: ScanResult, s: ScanSummary): string[] {
  const lines: string[] = []
  lines.push(
    `Area x ${scan.x1}..${scan.x2}, z ${scan.z1}..${scan.z2} (${s.width}×${s.depth} = ${s.width * s.depth} columns). ` +
      `Height = y of the surface: the highest block or liquid that blocks a player. Leaves, plants and thin snow do not count; tree trunks do, so a tree shows up as one very tall column.`,
  )
  if (s.histogram.length === 0) {
    lines.push('No blocks found in this area (empty or not loaded).')
  } else {
    lines.push(`Heights: min ${s.minY}, max ${s.maxY}, most common ${s.modeY}, mean ${s.meanY.toFixed(1)}.`)
    lines.push(`Height histogram (y:columns): ${s.histogram.map(([y, c]) => `${y}:${c}`).join(' ')}`)
  }
  if (s.topBlocks.length > 0) {
    const shown = s.topBlocks.slice(0, 8).map(([id, c]) => `${id}${s.liquidIds.has(id) ? ' (liquid)' : ''} ${c}`)
    lines.push(`Surface blocks (columns): ${shown.join(', ')}${s.topBlocks.length > 8 ? ', …' : ''}`)
  }
  const notes: string[] = []
  if (scan.liquidColumns) notes.push(`${scan.liquidColumns} columns have liquid on top${scan.liquidPalette ? ' (marked ~ in the grid)' : ''}`)
  if (scan.stats?.unloaded) notes.push(`${scan.stats.unloaded} columns are in unloaded chunks (go closer and scan again)`)
  if (s.empty > 0) notes.push(`${s.empty} columns have no block`)
  if (notes.length > 0) lines.push(`Note: ${notes.join('; ')}.`)
  return lines
}

function cell(y: number): string {
  return y < 0 ? '--' : String(y)
}

/** Whether the top of this column is a liquid (only known when there is a liquidPalette). */
function isLiquidColumn(scan: ScanResult, zi: number, xi: number): boolean {
  const idx = scan.tops?.[zi]?.[xi]
  return typeof idx === 'number' && (scan.liquidPalette ?? []).includes(idx)
}

/**
 * For an area ≤ 24×24 the complete height grid; for larger ones a downsampled grid (each cell is the average height
 * of several columns).
 * Both come with a height histogram.
 */
export function formatScan(scan: ScanResult): string {
  const s = summarizeScan(scan)
  const lines = scanHeader(scan, s)

  if (s.histogram.length > 0) {
    if (s.width <= FULL_GRID_MAX && s.depth <= FULL_GRID_MAX) {
      lines.push(
        `Height grid. Rows are z from ${scan.z1} (north) to ${scan.z2} (south); in each row x runs from ${scan.x1} (west) to ${scan.x2} (east):`,
      )
      scan.heights.forEach((row, zi) => {
        lines.push(`z=${scan.z1 + zi}: ${row.map((y, xi) => cell(y) + (isLiquidColumn(scan, zi, xi) ? '~' : '')).join(' ')}`)
      })
    } else {
      const step = Math.ceil(Math.max(s.width, s.depth) / FULL_GRID_MAX)
      lines.push(
        `Downsampled height grid: each cell is the rounded mean height of a ${step}×${step} block of columns. ` +
          `Rows start at the given z (north to south); cells start at x ${scan.x1} and advance ${step} per cell (west to east). ` +
          `Scan a smaller area (at most ${FULL_GRID_MAX}×${FULL_GRID_MAX}) for exact heights:`,
      )
      for (let zi = 0; zi < s.depth; zi += step) {
        const cells: string[] = []
        for (let xi = 0; xi < s.width; xi += step) {
          let sum = 0
          let n = 0
          for (let dz = 0; dz < step && zi + dz < s.depth; dz++) {
            for (let dx = 0; dx < step && xi + dx < s.width; dx++) {
              const y = scan.heights[zi + dz]?.[xi + dx]
              if (typeof y === 'number' && y >= 0) {
                sum += y
                n++
              }
            }
          }
          cells.push(n > 0 ? String(Math.round(sum / n)) : '--')
        }
        lines.push(`z=${scan.z1 + zi}: ${cells.join(' ')}`)
      }
    }
  }

  // The body only gives blocks with data near the surface (within 6 blocks below the lowest ground); those deep in
  // caves aren't included
  const tiles = scan.tileEntities ?? []
  if (tiles.length > 0) {
    const shown = tiles.slice(0, 24).map((t) => `${t.id} ${formatPos(t)}`)
    lines.push(
      `Blocks with data near the surface (chests, machines and the like; area tasks leave them alone): ${shown.join(', ')}` +
        (tiles.length > 24 ? `, … ${tiles.length - 24} more` : ''),
    )
  }
  return lines.join('\n')
}

/** A one-line terrain summary for look_around. */
export function formatTerrainSummary(scan: ScanResult): string {
  const s = summarizeScan(scan)
  if (s.histogram.length === 0) return 'no terrain data'
  const parts = [`ground height ${s.minY}..${s.maxY} (most common ${s.modeY})`]
  if (s.topBlocks.length > 0) {
    parts.push(
      `surface: ${s.topBlocks
        .slice(0, 5)
        .map(([id, c]) => `${id}${s.liquidIds.has(id) ? ' (liquid)' : ''} ${Math.round((c * 100) / (s.width * s.depth))}%`)
        .join(', ')}`,
    )
  }
  if (scan.liquidColumns) parts.push(`${scan.liquidColumns} liquid columns`)
  const tiles = scan.tileEntities?.length ?? 0
  if (tiles > 0) parts.push(`${tiles} blocks with data near the surface (chests/machines)`)
  return parts.join('; ')
}

// ── Blueprints ──

/** At most this many kinds per table of a blueprint.check result are shown to the model (the body gives at most 30). */
export const BLUEPRINT_MATERIALS_SHOWN = 30
export const BLUEPRINT_KINDS_SHOWN = 15
/** The layer overview lists at most this many rows (adjacent layers with the same numbers are merged into one row). */
export const BLUEPRINT_LAYER_ROWS_SHOWN = 24
/** The body puts no limit on the list of missing materials when a task fails; at most this many are listed here. */
export const BLUEPRINT_MISSING_SHOWN = 12

/** A table in a task result or error detail: keeps only objects with an id. */
function kindList(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => isRecord(x) && typeof x.id === 'string') : []
}

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** A kind of block: count× id or id/meta, with the display name. */
function kindText(n: unknown, b: { id?: unknown; meta?: unknown; name?: unknown }): string {
  const m: MergedItem = { id: String(b.id), meta: count(b.meta), count: count(n) }
  if (typeof b.name === 'string') m.name = b.name
  return formatItem(m)
}

/** Lists at most limit entries of a table, and says how many more kinds there are and how many blocks in total. */
function capKinds<T>(items: readonly T[], limit: number, line: (item: T) => string, amount: (item: T) => number): string[] {
  const out = items.slice(0, limit).map(line)
  if (items.length > limit) {
    const rest = items.slice(limit)
    out.push(`… and ${rest.length} more kinds (${rest.reduce((n, x) => n + amount(x), 0)} blocks)`)
  }
  return out
}

function materialText(m: BlueprintMaterial | Record<string, unknown>): string {
  // Placing it uses a different item (a stair facing south is the ordinary stair item, an upper slab the ordinary
  // slab item): that is the one fetched and counted
  const item = isRecord(m.item) && typeof m.item.id === 'string' ? ` (placed with [${itemKey({ id: m.item.id, meta: typeof m.item.meta === 'number' ? m.item.meta : 0 })}])` : ''
  return `${kindText(m.need, m)}${item}${typeof m.have === 'number' ? ` (you carry ${m.have})` : ''}`
}

function byHandText(b: BlueprintByHand | Record<string, unknown>): string {
  return `${kindText(b.count, b)}${typeof b.why === 'string' && b.why.length > 0 ? ` (${b.why})` : ''}`
}

/**
 * A kind of block that is in the way or extra: whether it is natural terrain, how many would be dug with the current
 * clear, and how many have data and are never touched.
 */
function obstacleText(o: BlueprintObstacle | Record<string, unknown>): string {
  const notes: string[] = [o.natural === true ? 'natural terrain' : 'not natural terrain']
  if (typeof o.removable === 'number') notes.push(`clear digs ${o.removable}`)
  if (count(o.holdsData) > 0) notes.push(`${count(o.holdsData)} of them hold data and are never dug`)
  return `${kindText(o.count, o)} (${notes.join(', ')})`
}

export function formatBlueprintList(list: readonly BlueprintEntry[], folder: string | undefined): string {
  if (list.length === 0) {
    return (
      'There are no blueprints on the server yet. The owner can upload .schematic files on the blueprints page of the control panel' +
      `${folder ? `, or put them into ${folder} on the game server` : ''}.`
    )
  }
  const lines = list.slice(0, 60).map((b) => {
    if (b.error !== undefined || !b.size) return `- ${b.name}: cannot be used (${b.error ?? 'the server gave no size'})`
    return `- ${b.name}: ${b.size.x}×${b.size.y}×${b.size.z}, ${b.blocks ?? '?'} blocks`
  })
  if (list.length > 60) lines.push(`- … ${list.length - 60} more`)
  return `${list.length} blueprint(s) on the server. Sizes are x × y (height) × z, counted from the lowest corner:\n${lines.join('\n')}`
}

/**
 * Layer overview: lists only the layers that still have work to do; adjacent ones with the same numbers are merged
 * into one row.
 */
function layerLines(layers: readonly number[][]): string[] {
  const rows = layers.filter((r) => Array.isArray(r) && r.length >= 6)
  const open = rows.filter((r) => r[1]! - r[2]! > 0 || r[5]! > 0)
  if (rows.length === 0) return []
  if (open.length === 0) return [`All ${rows.length} layers already match the blueprint.`]
  const runs: { from: number; to: number; row: number[] }[] = []
  for (const row of open) {
    const last = runs[runs.length - 1]
    if (last && row[0] === last.to + 1 && row.slice(1, 6).join() === last.row.slice(1, 6).join()) last.to = row[0]!
    else runs.push({ from: row[0]!, to: row[0]!, row })
  }
  const out = ["Layers with work left (done is out of that layer's blueprint blocks; layers not listed already match):"]
  for (const run of runs.slice(0, BLUEPRINT_LAYER_ROWS_SHOWN)) {
    const [, cells, done, toPlace, blocked, extra] = run.row
    const y = run.to === run.from ? `y ${run.from}` : `y ${run.from}..${run.to} (each layer)`
    out.push(`- ${y}: done ${done}/${cells}, toPlace ${toPlace}, blocked ${blocked}, extra ${extra}`)
  }
  if (runs.length > BLUEPRINT_LAYER_ROWS_SHOWN) out.push(`- … ${runs.length - BLUEPRINT_LAYER_ROWS_SHOWN} more rows`)
  return out
}

/**
 * Lays out a blueprint.check result as short text: the counts, materials to place, those a person has to place, what
 * is in the way or extra, and the layers that still have work to do.
 * clearGiven: whether this check was given clear (without it nothing is dug, which has to be said clearly).
 */
export function formatBlueprintCheck(c: BlueprintCheck, opts: { clearGiven: boolean }): string {
  const lines: string[] = []
  const box = c.box
  let head = `Blueprint "${c.name ?? '?'}" with its lowest corner at ${formatPos(c.origin)}.`
  if (box) {
    head +=
      ` Compared x ${box.x1}..${box.x2}, y ${box.y1}..${box.y2}, z ${box.z1}..${box.z2}` +
      ` (${box.x2 - box.x1 + 1}×${box.y2 - box.y1 + 1}×${box.z2 - box.z1 + 1}, x × y × z). Nothing was changed.`
  }
  lines.push(head)
  if (count(c.unloaded) > 0) {
    lines.push(
      `INCOMPLETE: ${c.unloaded} cells are in chunks that are not loaded and could not be compared. Those can only be compared from near enough for the chunks to be loaded, so these numbers are not the whole picture.`,
    )
  }

  const blocked = count(c.blocked)
  const extra = count(c.extra)
  lines.push(`Blueprint blocks in this range (cells): ${count(c.cells)}`)
  lines.push(`- done: ${count(c.done)} already in place`)
  lines.push(`- toPlace: ${count(c.toPlace)} empty spots you can fill`)
  lines.push(`- byHand: ${count(c.byHand)} empty spots a player has to fill`)
  lines.push(`- blocked: ${blocked} spots taken by some other block`)
  lines.push(`- extra: ${extra} blocks standing where the blueprint is empty`)
  if (blocked + extra > 0) {
    lines.push(
      opts.clearGiven
        ? `With this clear list ${count(c.willRemove)} of those ${blocked + extra} blocked/extra blocks would be dug out; the rest stay where they are.`
        : `No clear list was given, so nothing would be dug out: blocked spots are skipped and extra blocks stay.`,
    )
  }

  const materials = c.materials ?? []
  if (materials.length > 0) {
    lines.push('Materials to place (taken from your inventory, then from the supply containers):')
    for (const l of capKinds(materials, BLUEPRINT_MATERIALS_SHOWN, materialText, (m) => count(m.need))) lines.push(`- ${l}`)
    if (materials.every((m) => typeof m.have === 'number')) {
      // Kinds placed with one item (stairs that face different ways) share what is carried of it
      const perItem = new Map<string, { need: number; have: number }>()
      for (const m of materials) {
        const key = isRecord(m.item) && typeof m.item.id === 'string' ? itemKey({ id: m.item.id, meta: typeof m.item.meta === 'number' ? m.item.meta : 0 }) : itemKey({ id: m.id, meta: m.meta ?? 0 })
        const sum = perItem.get(key) ?? { need: 0, have: count(m.have) }
        sum.need += count(m.need)
        perItem.set(key, sum)
      }
      const lacking = [...perItem].filter(([, v]) => v.need > v.have)
      const short = lacking.reduce((n, [, v]) => n + v.need - v.have, 0)
      lines.push(
        short > 0
          ? `You are ${short} blocks short in total (${lacking.slice(0, 8).map(([k, v]) => `${v.need - v.have}× [${k}]`).join(', ')}${lacking.length > 8 ? ', …' : ''}); they have to come from supply containers or the owner.`
          : 'You carry enough of all of them.',
      )
    }
  } else {
    lines.push('Materials to place: none.')
  }

  const byHand = c.byHandBlocks ?? []
  if (byHand.length > 0) {
    lines.push('A player has to place these (you cannot place them):')
    for (const l of capKinds(byHand, BLUEPRINT_KINDS_SHOWN, byHandText, (b) => count(b.count))) lines.push(`- ${l}`)
  }

  const blockedBy = c.blockedBy ?? []
  if (blockedBy.length > 0) {
    lines.push('In the way of blueprint blocks (blockedBy):')
    for (const l of capKinds(blockedBy, BLUEPRINT_KINDS_SHOWN, obstacleText, (o) => count(o.count))) lines.push(`- ${l}`)
  }
  const extraBlocks = c.extraBlocks ?? []
  if (extraBlocks.length > 0) {
    lines.push('Standing where the blueprint is empty (extraBlocks):')
    for (const l of capKinds(extraBlocks, BLUEPRINT_KINDS_SHOWN, obstacleText, (o) => count(o.count))) lines.push(`- ${l}`)
  }
  // What would be dug and isn't natural terrain: it may have been built by someone, so it is pointed out separately
  const built = [...blockedBy, ...extraBlocks].filter((o) => o.natural !== true && count(o.removable) > 0)
  if (built.length > 0) {
    lines.push(
      `Note: this clear list would dig out blocks that are not natural terrain (${built
        .slice(0, 8)
        .map((o) => kindText(o.removable, o))
        .join(', ')}${built.length > 8 ? ', …' : ''}). Someone may have built them.`,
    )
  }

  lines.push(...layerLines(c.layers ?? []))
  return lines.join('\n')
}

/**
 * "What was done to the terrain this time" as the body reports it: blocks pillared up, dug on the way, scaffolding
 * not taken down, things unloaded.
 */
/** Tasks whose own result lays out the scaffolding and what was dug on the way. */
const TERRAIN_OWN_TYPES = new Set(['blueprint', 'place', 'fill', 'flatten', 'dig', 'clear', 'goto', 'goto_player', 'follow'])

const TERRAIN_KEYS = [
  'climbingBlocks',
  'climbingBlocksNotListed',
  'climbingBlocksStanding',
  'olderClimbingBlocksTakenDown',
  'climbingBlockDropsNotPickedUp',
  'remainingDrops',
  'collectionProblem',
  'collectionSweeps',
  'climbingBlocksLeft',
  'climbingBlocksLeftStanding',
  'dugOnTheWay',
  'dugOnTheWayNotListed',
  'notTakenBack',
  'unloaded',
] as const

const BLUEPRINT_NOW_KEYS = ['cells', 'done', 'toPlace', 'byHand', 'blocked', 'extra', 'unloaded'] as const
const BLUEPRINT_RESULT_KEYS = new Set([
  'removed',
  'placed',
  'placedItems',
  'freeSlots',
  'skipped',
  'skippedExamples',
  'cameOutDifferent',
  'cameOutExamples',
  'cameOutAs',
  'cameOutAsNotListed',
  'needsClimbingBlocks',
  ...TERRAIN_KEYS,
  'now',
  'materials',
  'byHandBlocks',
  'blockedBy',
  'extraBlocks',
])

/**
 * Lays out a blueprint task's result as a few lines of short text (field names follow the protocol): how much was dug
 * and placed, what was skipped,
 * now (the world compared with the blueprint at this moment), materials still missing, those a person has to place,
 * and what is still in the way.
 */
export function blueprintResultLines(result: Record<string, unknown>): string[] {
  const lines: string[] = []
  const head: string[] = []
  for (const key of ['removed', 'placed', 'freeSlots'] as const) {
    if (typeof result[key] === 'number') head.push(`${key} ${result[key]}`)
  }
  if (head.length > 0) lines.push(head.join(', '))
  const from = placedFromText(result.placedItems)
  if (from) lines.push(from)
  lines.push(...skippedLines(result), ...cameOutLines(result))
  if (result.needsClimbingBlocks === true) {
    lines.push('needsClimbingBlocks: true (some spots were too high to reach and you carry no dirt or cobblestone to climb on)')
  }
  lines.push(...terrainLines(result))
  if (isRecord(result.now)) {
    const now = result.now
    const parts = BLUEPRINT_NOW_KEYS.filter((k) => typeof now[k] === 'number').map((k) => `${k} ${String(now[k])}`)
    lines.push(`now (the world compared with the blueprint): ${parts.join(', ')}`)
  }
  const materials = kindList(result.materials)
  if (materials.length > 0) lines.push(`materials still to place: ${materials.map(materialText).join(', ')}`)
  const byHand = kindList(result.byHandBlocks)
  if (byHand.length > 0) lines.push(`byHandBlocks (a player has to place them): ${byHand.map(byHandText).join(', ')}`)
  const blockedBy = kindList(result.blockedBy)
  if (blockedBy.length > 0) lines.push(`blockedBy (still in the way): ${blockedBy.map(obstacleText).join(', ')}`)
  const extraBlocks = kindList(result.extraBlocks)
  if (extraBlocks.length > 0) lines.push(`extraBlocks (still where the blueprint is empty): ${extraBlocks.map(obstacleText).join(', ')}`)
  // Fields the protocol adds later must not be dropped silently
  const rest = Object.fromEntries(Object.entries(result).filter(([k]) => !BLUEPRINT_RESULT_KEYS.has(k)))
  if (Object.keys(rest).length > 0) lines.push(`other: ${compactJson(rest, 300)}`)
  return lines
}

/**
 * Which items a task that places blocks (place, fill, flatten, building from a blueprint) actually used: different
 * metas of one id are different blocks,
 * so a mix-up is visible at a glance. Empty when the body gave no placedItems.
 */
function placedFromText(placedItems: unknown): string {
  const kinds = kindList(placedItems)
  return kinds.length > 0 ? `placed from: ${kinds.map((k) => kindText(k.count, k)).join(', ')}` : ''
}

const pointText = (e: Record<string, unknown>): string => `(${String(e.x)},${String(e.y)},${String(e.z)})`

/**
 * Cells an area task skipped: one line per reason, with how many cells and a few example coordinates. A reason can be
 * a whole sentence (for cells that need a certain facing it says what is missing)
 * and would be cut inside JSON, so each gets its own line; the reason in the examples repeats that line, so only the
 * coordinates are written.
 */
function skippedLines(result: Record<string, unknown>): string[] {
  const skipped = isRecord(result.skipped) ? result.skipped : undefined
  if (!skipped || Object.keys(skipped).length === 0) return []
  const examples = Array.isArray(result.skippedExamples) ? result.skippedExamples.filter(isRecord) : []
  const total = Object.values(skipped).reduce((n: number, v) => n + count(v), 0)
  const lines = [`skipped ${total} cell(s), by reason:`]
  for (const [reason, n] of Object.entries(skipped)) {
    const at = examples.filter((e) => e.reason === reason)
    const shown = at.slice(0, SKIPPED_EXAMPLES_SHOWN).map(pointText)
    const more = count(n) > shown.length && shown.length > 0 ? `; ${count(n) - shown.length} more not listed` : ''
    lines.push(`- ${String(n)}× ${reason}${shown.length > 0 ? ` (at ${shown.join(', ')}${more})` : ''}`)
  }
  return lines
}

/** Cells that were placed but came out with a different facing (meta) than wanted. */
function cameOutLines(result: Record<string, unknown>): string[] {
  const n = count(result.cameOutDifferent)
  if (n === 0) return []
  const examples = Array.isArray(result.cameOutExamples) ? result.cameOutExamples.filter(isRecord) : []
  const shown = examples.map((e) => `${pointText(e)} wanted /${String(e.want)}, came out /${String(e.got)}${typeof e.why === 'string' ? ` (${e.why})` : ''}`)
  return [`cameOutDifferent ${n} (placed, but not as the blockMeta asked): ${shown.join('; ')}${n > shown.length ? `; ${n - shown.length} more` : ''}`]
}

/** How the blocks placed against a chosen neighbour or with a chosen look turned out: what stands there now. */
function cameOutAsLines(result: Record<string, unknown>): string[] {
  const cells = Array.isArray(result.cameOutAs) ? result.cameOutAs.filter(isRecord) : []
  if (cells.length === 0) return []
  const shown = cells.map((c) => {
    const front = typeof c.front === 'string' ? `, front ${c.front}` : ''
    const joined = Array.isArray(c.connections) ? `, connected ${c.connections.length > 0 ? c.connections.join(' ') : 'nowhere'}` : ''
    return `${pointText(c)} ${String(c.block)}${front}${joined}`
  })
  const more = count(result.cameOutAsNotListed)
  return [`cameOutAs (what the blocks placed with against/look are now): ${shown.join('; ')}${more > 0 ? `; ${more} more not listed` : ''}`]
}

/**
 * The result of an area task: how much was dug and placed and so on stays compact JSON; which kinds were placed, what
 * was skipped (by reason), which came out facing the wrong way, scaffolding and what was dug on the way, and what was
 * unloaded
 * each get a line of their own (coordinates and reasons in whole sentences must not be cut).
 */
export function areaResultLines(result: Record<string, unknown>): string[] {
  const { placedItems, skipped, skippedExamples, cameOutDifferent, cameOutExamples, cameOutAs, cameOutAsNotListed, remainingDrops, collectionProblem, ...rest } = result
  const from = placedFromText(placedItems)
  for (const key of TERRAIN_KEYS) delete rest[key]
  return [compactJson(withLocalNames(trimTaskResult(rest)), 600), ...(from ? [from] : []), ...skippedLines(result), ...cameOutLines(result), ...cameOutAsLines(result), ...terrainLines(result)]
}


/**
 * Lists every pile of items that couldn't be picked up: actual positions and reasons in whole sentences must not be
 * cut by compact JSON. Terrain changes are appended by the general branch of taskLines.
 */
function collectResultLines(result: Record<string, unknown>): string[] {
  const rest = { ...result }
  const head: string[] = []
  for (const key of ['pickedUpStacks', 'disappearedTargets'] as const) {
    if (typeof result[key] === 'number') {
      head.push(`${key} ${result[key]}`)
      delete rest[key]
    }
  }
  const lines = head.length > 0 ? [head.join(', ')] : []
  if (Array.isArray(result.remaining)) {
    delete rest.remaining
    lines.push(...remainingItemLines(result.remaining, 'remaining (not picked up):'))
  }
  if (Object.keys(rest).length > 0) lines.push(`other: ${compactJson(withLocalNames(rest), 300)}`)
  return lines
}

function remainingItemLines(items: unknown, title: string, snapshot = false): string[] {
  if (!Array.isArray(items) || items.length === 0) return []
  return [title, ...items.filter(isRecord).map((item) => {
    const entity = typeof item.entityId === 'number' ? ` (entity ${item.entityId})` : ''
    const capacity = typeof item.capacity === 'number'
      ? snapshot ? `; inventory could accept ${item.capacity} of this exact type at that time (shared space)`
        : `; inventory can accept ${item.capacity} of this exact type now (shared space)` : ''
    const cells = [item.itemCell, item.aboveItemCell].filter(isRecord).map((c) => `${cellText(c)} ${c.loaded === false ? 'not loaded' : `${String(c.id)}/${String(c.meta)}`}`)
    const nearby = cells.length > 0 ? `; item cell / above: ${cells.join(', ')}` : ''
    return `- ${kindText(item.count, item)} at ${pointText(item)}${entity}: ${String(item.reason ?? 'reason not reported')}${capacity}${nearby}`
  })]
}

function hasTerrainLines(result: Record<string, unknown>): boolean {
  return TERRAIN_KEYS.some((k) => result[k] !== undefined)
}

function cellText(c: Record<string, unknown>): string {
  return `(${String(c.x)},${String(c.y)},${String(c.z)})`
}

function cellsText(v: unknown, describe: (c: Record<string, unknown>) => string = cellText): string {
  return (Array.isArray(v) ? v.filter(isRecord) : []).map(describe).join(', ')
}

export function terrainLines(result: Record<string, unknown>): string[] {
  const lines: string[] = []
  const sweeps = Array.isArray(result.collectionSweeps) ? result.collectionSweeps.filter(isRecord) : []
  if (sweeps.length > 0) {
    lines.push('completed sweep snapshots; positions, capacity and reasons are observations at those times, not a current whole-task remainder:')
    for (const [index, sweep] of sweeps.entries()) {
      const time = typeof sweep.observedAt === 'number' ? new Date(sweep.observedAt).toISOString() : 'time not reported'
      const b = isRecord(sweep.bounds) ? sweep.bounds : undefined
      const bounds = b ? `; box (${b.minX},${b.minY},${b.minZ})..(${b.maxX},${b.maxY},${b.maxZ}) (maximum bounds exclusive)` : ''
      lines.push(`sweep ${index + 1}: ${String(sweep.kind ?? 'collection')} at ${time}; dim ${String(sweep.dim ?? '?')}${bounds}`)
      if (typeof sweep.pickedUpStacks === 'number') lines.push(`pickedUpStacks in this sweep: ${sweep.pickedUpStacks}`)
      if (typeof sweep.problem === 'string') lines.push(`drop collection: ${sweep.problem}`)
      if (typeof sweep.disappearedTargets === 'number') lines.push(`disappearedTargets in this sweep: ${sweep.disappearedTargets}`)
      if (Array.isArray(sweep.remaining) && sweep.remaining.length === 0) lines.push('no items remained in this sweep box at that time')
      else lines.push(...remainingItemLines(sweep.remaining, 'remaining in this box at that time (not necessarily all from this task):', true))
    }
  } else {
    if (typeof result.collectionProblem === 'string') lines.push(`drop collection: ${result.collectionProblem}`)
    lines.push(...remainingItemLines(result.remainingDrops, 'drops still in the work/cleanup area (not necessarily all from this task):'))
  }
  if (Array.isArray(result.climbingBlocks) && result.climbingBlocks.length > 0) {
    const all = result.climbingBlocks.filter(isRecord)
    const total = all.length + count(result.climbingBlocksNotListed)
    const standing = typeof result.climbingBlocksStanding === 'number' ? result.climbingBlocksStanding : all.filter((c) => c.standing === true).length
    // Each block: still there, taken down by this task itself (taken down), or gone without the task having taken it
    // down (gone)
    const state = (c: Record<string, unknown>): string => (c.standing === true ? '' : c.takenDown === true ? ' (taken down)' : ' (gone)')
    let s = `climbing blocks put down on the way: ${total}, still standing ${standing}: ${cellsText(all, (c) => `${cellText(c)} ${String(c.id)}${state(c)}`)}`
    if (count(result.climbingBlocksNotListed) > 0) s += `; ${count(result.climbingBlocksNotListed)} more not listed`
    lines.push(s)
  }
  if (count(result.climbingBlockDropsNotPickedUp) > 0) {
    lines.push(`climbing blocks taken down whose drops did not come back into your inventory: ${count(result.climbingBlockDropsNotPickedUp)} (they lie on the ground nearby or are gone)`)
  }
  if (Array.isArray(result.olderClimbingBlocksTakenDown) && result.olderClimbingBlocksTakenDown.length > 0) {
    lines.push(`climbing blocks left by earlier work, taken down: ${cellsText(result.olderClimbingBlocksTakenDown, (c) => `${cellText(c)} ${String(c.id)}`)}`)
  }
  if (count(result.notTakenBack) > 0) lines.push(`not taken back (out of reach from where you stopped, or under your feet): ${count(result.notTakenBack)}`)
  if (count(result.climbingBlocksLeftStanding) > 0) {
    const at = cellsText(result.climbingBlocksLeft, (c) => `${cellText(c)}${typeof c.reason === 'string' ? ` (${c.reason})` : ''}`)
    lines.push(`climbingBlocksLeftStanding ${count(result.climbingBlocksLeftStanding)}${at ? ` at ${at}` : ''}`)
  }
  if (Array.isArray(result.dugOnTheWay) && result.dugOnTheWay.length > 0) {
    let s = `dug out of the way: ${cellsText(result.dugOnTheWay, (c) => `${cellText(c)} ${String(c.id)}${c.meta ? `/${String(c.meta)}` : ''}`)}`
    if (count(result.dugOnTheWayNotListed) > 0) s += `; ${count(result.dugOnTheWayNotListed)} more not listed`
    lines.push(s)
  }
  const unloaded = kindList(result.unloaded)
  if (unloaded.length > 0) lines.push(`left in the drop-off containers: ${unloaded.map((k) => kindText(k.count, k)).join(', ')}`)
  return lines
}

/**
 * The result of a walking task: where it is, how many blocks off the wanted height, plus what was done to the terrain
 * on the way.
 */
/**
 * How far across from the block column it was sent to a goto stopped. Arriving is being within range of it, so
 * where the bot is is not where it was sent: said whenever the two differ. From the body's own figures, or for a
 * body that gives none, from what the task was asked.
 */
function shortOfTarget(result: Record<string, unknown>, block: { x: number; z: number }, params: Record<string, unknown> | undefined): string {
  const target = isRecord(result.target) ? result.target : params
  if (!target || typeof target.x !== 'number' || typeof target.z !== 'number') return ''
  const distance = typeof result.distance === 'number' ? result.distance : Math.round(Math.hypot(block.x - target.x, block.z - target.z) * 10) / 10
  if (distance === 0) return ''
  const range = typeof result.range === 'number' ? result.range : typeof params?.range === 'number' ? params.range : undefined
  const within = range !== undefined && distance <= range ? `, within the range asked for (${range})` : ''
  return `, ${distance} block${distance === 1 ? '' : 's'} short of (${target.x}, ${target.z})${within}`
}

export function moveResultLines(result: Record<string, unknown>, params?: Record<string, unknown>): string[] {
  const block = result.block as { x: number; y: number; z: number }
  let head = `at ${formatPos(block)}${shortOfTarget(result, block, params)}`
  if (typeof result.dy === 'number') head += result.dy === 0 ? ', feet at the height asked for' : `, feet ${Math.abs(result.dy)} ${result.dy > 0 ? 'above' : 'below'} the height asked for`
  const known = new Set<string>(['block', 'dy', 'target', 'range', 'distance', ...TERRAIN_KEYS])
  const rest = Object.fromEntries(Object.entries(result).filter(([k]) => !known.has(k)))
  return [head, ...terrainLines(result), ...(Object.keys(rest).length > 0 ? [`other: ${compactJson(rest, 300)}`] : [])]
}

/** detail of a failed blueprint task: missing is how many of each material are lacking. */
export function blueprintErrorLines(detail: Record<string, unknown>): string[] {
  const lines: string[] = []
  const { missing, supplyProblem, ...rest } = detail
  const kinds = kindList(missing)
  if (kinds.length > 0) {
    lines.push(
      `missing (left unplaced for want of material): ${capKinds(kinds, BLUEPRINT_MISSING_SHOWN, (m) => kindText(m.count, m), (m) => count(m.count)).join(', ')}`,
    )
  } else if (missing !== undefined) {
    rest.missing = missing
  }
  if (typeof supplyProblem === 'string') lines.push(`supplyProblem: ${supplyProblem}`)
  else if (supplyProblem !== undefined) rest.supplyProblem = supplyProblem
  if (Object.keys(rest).length > 0) lines.push(`detail: ${compactJson(rest, 300)}`)
  return lines
}

// ── Items, recipes, stock ──

/**
 * How id/meta is written; when meta is absent (any variant will do) it says any meta, so it isn't confused with meta
 * 0.
 */
function idText(x: { id?: unknown; meta?: unknown }): string {
  return typeof x.meta === 'number' ? itemKey({ id: String(x.id), meta: x.meta }) : `${String(x.id)} (any meta)`
}

/**
 * A name in quotes (with a space before it); empty when there is no name. For things with an id nameOf is used (the
 * display name if there is one); when only a name is given, that is used.
 */
function quoted(x: unknown, opts: { block?: boolean } = {}): string {
  const shown = typeof x === 'string' ? displayName(x) : isRecord(x) ? nameOf(x, opts) : undefined
  return shown ? ` "${shown}"` : ''
}

export function formatItemSearch(query: string, hits: readonly ItemSearchHit[]): string {
  if (hits.length === 0) {
    // Display names on the server are English: a Chinese name finds nothing, and the model has to translate it itself
    const english = /^[\x20-\x7e]*$/.test(query) ? '' : ' Item names on this server are in English: translate the name and search for that.'
    return `No item has all the words of "${query}" in its name or id.${english} Try fewer or other words (one distinctive word often works).`
  }
  const lines = hits.map((h) => {
    const r = h.recipes ?? {}
    const made: string[] = []
    if (count(r.crafting) > 0) made.push(`${r.crafting} crafting`)
    if (count(r.machine) > 0) made.push(`${r.machine} machine`)
    if (count(r.smelting) > 0) made.push(`${r.smelting} smelting`)
    const ores = (h.ores ?? []).length > 0 ? `; ore names: ${h.ores!.slice(0, 6).join(', ')}${h.ores!.length > 6 ? ', …' : ''}` : ''
    return `- ${itemKey({ id: h.id, meta: count(h.meta) })}${quoted(h)}: ${made.length > 0 ? `recipes: ${made.join(', ')}` : 'no known recipe'}${ores}`
  })
  return `${hits.length} item(s) match "${query}", best match first (written as id or id/meta):\n${lines.join('\n')}`
}

/**
 * An ingredient of a recipe: how many, whether it is one definite item or "any xxx" (an ore dictionary name), whether
 * it is a tool that only wears and isn't consumed, how many are already carried.
 */
export function ingredientText(ing: RecipeIngredient | Record<string, unknown>): string {
  const n = count(ing.count)
  let s: string
  if (typeof ing.id === 'string') {
    s = `${n}× ${idText(ing)}${quoted(ing)}`
  } else {
    // Ore dictionary (or a group of interchangeable items): name is like "Steel Screw (any screwSteel)", and without
    // the suffix it is example's name
    const example = isRecord(ing.example) ? ing.example : undefined
    const exampleName = typeof ing.name === 'string' ? ing.name.replace(/ \((any [^()]*)\)$| or similar$/, '') : undefined
    const eg = example ? `${idText(example)}${quoted(exampleName)}` : quoted(exampleName).trim()
    const kinds = count(ing.alternatives) > 1 ? `${count(ing.alternatives)} kinds fit` : ''
    if (typeof ing.ore === 'string') {
      s = `${n}× any ${ing.ore} (ore name${kinds ? `, ${kinds}` : ''}${eg ? `; e.g. ${eg}` : ''})`
    } else {
      s = `${n}× ${eg || 'an item'} or a similar item${kinds ? ` (${kinds})` : ''}`
    }
  }
  if (ing.tool === true) s += ' [tool: must be carried; may wear out or be consumed]'
  if (ing.containerItem === true) s += ' [a carried item can return a crafting remainder; it may change or break]'
  if (typeof ing.have === 'number') s += `, you carry ${ing.have}`
  const incompatible = (ing as Record<string, unknown>).carriedIncompatible
  if (Array.isArray(incompatible) && incompatible.length > 0) s += `; carriedIncompatible (present, but wrong ingredient state): ${JSON.stringify(incompatible)}`
  if (typeof (ing as Record<string, unknown>).note === 'string') s += `; ${(ing as Record<string, unknown>).note}`
  return s
}

function machineRecipeText(r: MachineRecipe): string {
  const power = r.tier && typeof r.eut === 'number' ? `${r.tier} (${r.eut} EU/t)` : (r.tier ?? (typeof r.eut === 'number' ? `${r.eut} EU/t` : ''))
  const head = [r.machine, power, typeof r.seconds === 'number' ? `${r.seconds} s` : ''].filter((x) => x.length > 0).join(', ')
  const fluid = (f: { name: string; mb: number }) => `${f.mb} mB ${f.name}`
  const inputs = [
    ...(r.inputs ?? []).map((i) => (i.notConsumed === true ? `${itemKey(i)}${quoted(i)} (stays in the machine, not used up)` : kindText(i.count, i))),
    ...(r.fluidInputs ?? []).map(fluid),
  ]
  const outputs = [...(r.outputs ?? []).map((o) => kindText(o.count, o)), ...(r.fluidOutputs ?? []).map(fluid)]
  return `${head}: ${inputs.join(' + ') || 'nothing'} -> ${outputs.join(' + ') || 'nothing'}`
}

/**
 * Lays out a recipe.find result as short text: crafting table recipes (a line per ingredient), machine recipes (a
 * line each), how many recipes each machine has (one line), furnace.
 * machineFilter: whether this query asked for only one machine.
 */
export function formatRecipes(r: RecipeFindResult, opts: { machineFilter?: string } = {}): string {
  const item = r.item ?? { id: '?' }
  const total = r.total ?? {}
  const crafting = r.crafting ?? []
  const machines = r.machines ?? []
  const smelted = r.smeltedFrom ?? []
  const what = `${itemKey({ id: item.id, meta: count(item.meta) })}${quoted(item)}`
  const totalCrafting = Math.max(count(total.crafting), crafting.length)
  const totalMachines = Math.max(count(total.machines), machines.length)
  const totalSmelting = Math.max(count(total.smelting), smelted.length)
  if (totalCrafting + totalMachines + totalSmelting === 0) {
    return `No recipe is known for ${what} in this index: it lists no crafting, machine or smelting route. Other sources such as mining, drops or trading may apply; this is not a check of whether you can obtain it.`
  }
  const lines: string[] = [`Recipes for ${what}: ${totalCrafting} crafting, ${totalMachines} machine, ${totalSmelting} smelting.`]

  if (crafting.length > 0) {
    lines.push('Crafting by hand (craft_item; "recipe" is the number to pass):')
    for (const c of crafting) {
      if (c.unreadable === true) {
        lines.push(`- recipe ${c.index}: its ingredients cannot be read (a mod's own kind of recipe), so craft_item cannot make it`)
        continue
      }
      const grid = c.grid === '2x2' ? '2x2 grid (no crafting table needed)' : `${c.grid ?? '3x3'} grid (needs a crafting table or crafting station)`
      lines.push(`- recipe ${c.index}: gives ${c.gives ?? 1}, ${grid}. Ingredients for one round:`)
      for (const ing of c.ingredients ?? []) lines.push(`  - ${ingredientText(ing)}`)
    }
    if (totalCrafting > crafting.length) lines.push(`(${crafting.length} of ${totalCrafting} crafting recipes shown)`)
  } else if (totalCrafting === 0) {
    lines.push('Crafting by hand: no recipe. craft_item cannot make it.')
  }

  if (machines.length > 0) {
    lines.push(
      'Machine recipes (process_items uses a compatible machine with the required tier; fluids must already be available or supplied through supported containers/controls, or its multiblock fluids input; see the crafting manual):',
    )
    for (const m of machines) lines.push(`- ${machineRecipeText(m)}`)
  }
  const perMachine = Object.entries(r.machineRecipeCounts ?? {})
  if (perMachine.length > 0) {
    let line = `Machine recipes per machine: ${perMachine.map(([name, n]) => `${name} ${n}`).join(', ')}.`
    if (totalMachines > machines.length) {
      line += opts.machineFilter
        ? ` ${machines.length} shown for "${opts.machineFilter}".`
        : ` ${machines.length} of ${totalMachines} shown; give "way" (a machine name) to see the recipes of one machine.`
    }
    lines.push(line)
  }

  if (smelted.length > 0) lines.push(`Furnace: smelted from ${smelted.map((x) => kindText(x.count, x)).join(' or ')}.`)
  return lines.join('\n')
}

/**
 * The world.stock result: how many of each thing in total and in which places (coordinates, container name, whether
 * it is a drawer, count, exactly which item).
 */
export function formatStock(res: StockResult, radius: number, from: { of: string; hint: string; looked?: string } = { of: 'you', hint: '' }): string {
  // Queried in pieces: which pieces were queried and how long it took
  const looked = from.looked ? ` (${from.looked})` : ''
  const containers = count(res.containersLookedInto)
  const items = res.items ?? []
  if (containers === 0) {
    return `There is no container within ${radius} blocks of ${from.of}${looked} (only loaded chunks are searched). ${from.of === 'you' ? 'Look around where the storage is instead: give "at" (the position of a chest or drawer controller there, or where your owner stands), or go there.' : 'Check the position with your owner.'}`
  }
  const lines: string[] = [
    `Looked into ${containers} container(s) within ${radius} blocks of ${from.of}${looked}. withdraw_items takes things out (container = the position, items = the exact id/meta).`,
  ]
  let inCover = false
  for (const it of items) {
    // Those named with a meta get the name (those with any meta don't: it would be meta 0's name, and each place
    // below says exactly which kinds they are)
    const what = typeof it.ore === 'string' ? `any ${it.ore} (ore name)` : `${idText(it)}${typeof it.meta === 'number' ? quoted(it) : ''}`
    if (count(it.total) === 0) {
      lines.push(`- ${what}: none in storage here`)
      continue
    }
    lines.push(`- ${what}: ${it.total} in total`)
    for (const p of it.places ?? []) {
      const exact = (p.items ?? []).map((x) => kindText(x.count, x)).join(', ')
      if (p.kind === 'cover') {
        // In a cover: not in the block's own slots; it can only be reached by clicking that side while sneaking to
        // open the cover's GUI
        inCover = true
        const side = p.side ?? '?'
        lines.push(`  - ${formatPos(p)} ${nameOf({ name: p.container }) ?? 'block'}, in the cover "${nameOf({ name: p.cover }) ?? 'cover'}" on its ${side} face: ${p.count}${exact ? ` (${exact})` : ''} — container {x: ${p.x}, y: ${p.y}, z: ${p.z}, side: "${side}", sneak: true}`)
        continue
      }
      // In an ME network: take it from that terminal; container is the terminal's position
      const kind = p.kind === 'me_terminal' ? (p.through ? ` [ME network ${p.network ?? '?'}, through this terminal]` : ' [ME network, through this terminal]') : p.kind === 'deep_storage' ? ' [bulk storage]' : p.kind ? ` [${p.kind}]` : ''
      // An ME storage bus faces it: it can also be taken from that network's terminal
      const read = `${p.moreNetworks ? ` (${MORE_NETWORKS_NOTE})` : ''}${p.dim !== undefined ? ` (in dimension ${p.dim})` : ''}${p.readBy && p.readBy.length > 0 ? ` (an ME storage bus of ${p.readBy.join(', ')} faces it: also in that network's terminals)` : ''}`
      lines.push(`  - ${formatPos(p)} ${nameOf({ name: p.container }) ?? 'container'}${kind}: ${p.count}${exact ? ` (${exact})` : ''}${read}`)
    }
    if (count(it.morePlaces) > 0) lines.push(`  - … and ${it.morePlaces} more place(s) holding less`)
  }
  if (inCover) lines.push(`A place "in the cover … on its … face" is not the block's own slots: the cover has a screen of its own, opened by sneaking and right-clicking that face. withdraw_items / deposit_items take the container written after it.`)
  return lines.join('\n')
}

/**
 * detail of a craft task that failed with no_material: missing is how many of each ingredient are lacking (in the
 * same format as ingredients in recipes).
 */
export function craftErrorLines(detail: Record<string, unknown>): string[] {
  const lines: string[] = []
  const { missing, ...rest } = detail
  const list = Array.isArray(missing) ? missing.filter(isRecord) : []
  if (list.length > 0) lines.push(`missing (not in your inventory, per ingredient): ${list.map(ingredientText).join('; ')}`)
  else if (missing !== undefined) rest.missing = missing
  if (Object.keys(rest).length > 0) lines.push(`detail: ${compactJson(rest, 300)}`)
  return lines
}

/** The result of a craft task: how many more of what, and how many inventory slots are free. */
export function craftResultLines(result: Record<string, unknown>): string[] {
  const { crafted, item, rounds, requestedRounds, freeSlots, ...rest } = result
  let line = `crafted ${isRecord(item) ? kindText(crafted, item) : String(crafted)}`
  if (typeof rounds === 'number' && typeof requestedRounds === 'number') line += ` (${rounds} of ${requestedRounds} round(s))`
  if (typeof freeSlots === 'number') line += `, freeSlots ${freeSlots}`
  if (Object.keys(rest).length > 0) line += `, other: ${compactJson(rest, 200)}`
  return [line]
}

/**
 * The result of a use task: the visible changes after right-clicking with something (what the inventory gained and
 * lost, whether a GUI opened, health and food).
 * What it did is up to that item, and the body only reports these traces; when nothing changed it says so plainly, so
 * the model doesn't believe it worked.
 */
export function useResultLines(result: Record<string, unknown>, params?: Record<string, unknown>): string[] {
  if (params?.entity !== undefined || result.entityBefore !== undefined) {
    const button = result.left === true ? 'left-click / attack' : 'right-click / interact'
    const lines = [`Entity ${button}: ${String(result.clicks ?? 0)} attempt(s), ${String(result.entityEvents ?? 0)} normal game event(s). ${String(result.note ?? 'Compare observations; an attempted click is not proof of its intended effect.')}`]
    // Preserve all observations, including drops, state and partial work on failure. No 200-character "other" cut.
    for (const [key, value] of Object.entries(result)) {
      if (!['clicks', 'entityEvents', 'left', 'note'].includes(key)) lines.push(`${key}: ${JSON.stringify(value)}`)
    }
    return lines
  }
  const { used, gained, lost, openedScreen, health, food, freeSlots, clicks, side, left, blockBefore, blockNow, dataChanged, dataChangedMore, dataMovingLeftOut, placeCell, notPlaced, lookedAt, liquid, crosshair, crosshairNone, fluidContainer, alsoInAir, looking, lookingAtNothing, faceUnseen, ...rest } = result
  const item = isRecord(params?.item) ? params.item : undefined
  // Without a given meta, don't look the name up by id + meta (that would give meta 0's name): only match the
  // server's name under this id
  const what = nameOf({ id: item?.id, meta: item?.meta, name: used }, { block: typeof item?.meta !== 'number' }) ?? (typeof item?.id === 'string' ? idText(item) : 'the item')
  const got = kindList(gained)
  const gone = kindList(lost)
  const list = (items: Record<string, unknown>[]): string => (items.length > 0 ? items.map((x) => kindText(x.count, x)).join(', ') : 'nothing')
  // When a block was clicked with an empty hand there is no "what was used"; when a block was clicked, state how many
  // clicks and on which side
  const button = left === true ? 'left-clicked' : 'right-clicked'
  const parts = [clicks === 0 ? `no click was made${params?.left === true ? ' (left click requested)' : ''}` : item === undefined && params?.on !== undefined ? `${button} with an empty hand` : left === true ? `left-clicked holding "${what}"` : `used "${what}"`]
  // A missing result flag says nothing about server version, especially when preparation failed before clicking.
  if (params?.left === true && left !== true && clicks !== 0) parts.push(left === false ? 'the body reported a RIGHT click although a left click was requested' : 'the body did not report which mouse button was used')
  if (typeof clicks === 'number' && (clicks !== 1 || typeof side === 'string')) parts.push(`${clicks} click(s)${typeof side === 'string' ? ` on the ${side} face` : ''}`)
  // No place was found from which that side is visible: the click got there through what is in front, and what the
  // item does along the line of sight hit the thing in the way
  if (faceUnseen === true) parts.push('you found nowhere to stand with that face in sight, so you clicked it from within reach through what is in front of it (the server takes such a click; what an item does along your look, such as a bucket pouring, meets what is in front)')
  // What the clicked block was before the click and is now: that it changed or was taken shows here
  const block = (v: unknown): string => {
    const m = typeof v === 'string' ? /^(.+)\/(\d+)$/.exec(v) : null
    if (!m) return String(v)
    const name = nameOf({ id: m[1], meta: Number(m[2]) }, { block: true })
    return `${name ? `${name} ` : ''}[${m[1]}/${m[2]}]`
  }
  const hitText = (h: Record<string, unknown>): string => `${block(h.block)} at (${String(h.x)},${String(h.y)},${String(h.z)}), its ${String(h.side)} face`
  // Aimed at a liquid: no click can target a liquid, and a player looks at it and right-clicks; the crosshair lands
  // on the solid block behind or below it (or on nothing within reach)
  if (typeof lookedAt === 'string') {
    const l = isRecord(liquid) ? liquid : {}
    const what = typeof l.name === 'string' ? l.name : 'liquid'
    const kind = l.source === false ? 'flowing, not a source block: buckets and cells take only source blocks (meta 0)' : 'a source block'
    parts.push(`you looked at the ${lookedAt} face of the ${what} (${kind}) and right-clicked, as a player does (no click is aimed at a liquid)`)
    if (isRecord(crosshair)) parts.push(`the click went to the block under the crosshair, ${hitText(crosshair)}`)
    else if (crosshairNone === true) parts.push('nothing solid was under the crosshair within reach, so the item was only used in the air')
  }
  // When clicking a block did nothing, a player's game uses the held item once more along the line of sight (filling
  // a bucket, emptying it and eating are this use)
  if (typeof alsoInAir === 'number' && alsoInAir > 0) {
    const met = isRecord(looking) ? `its look met ${hitText(looking)}` : lookingAtNothing === true ? 'its look met nothing within reach' : ''
    const after = crosshairNone === true ? 'the item was used in the air' : 'the click on the block came to nothing, so the item was also used in the air along your look, as a player\'s game does'
    parts.push(`${after} (${alsoInAir} time(s))${met ? `; ${met}` : ''}`)
  }
  const blockChanged = typeof blockBefore === 'string' && typeof blockNow === 'string' && blockBefore !== blockNow
  if (typeof blockBefore === 'string' && typeof blockNow === 'string') {
    parts.push(blockChanged ? `the block there was ${block(blockBefore)}, now ${block(blockNow)}` : `the block there is still ${block(blockNow)}`)
  }
  // The held block goes into the cell outside the clicked side (or into the clicked cell itself when that is
  // something that gives way, such as grass or thin snow): what that cell was before the click and is now
  let placeChanged = false
  if (isRecord(placeCell) && typeof placeCell.before === 'string' && typeof placeCell.now === 'string') {
    const at = `(${String(placeCell.x)},${String(placeCell.y)},${String(placeCell.z)})`
    placeChanged = placeCell.before !== placeCell.now
    const where = placeCell.clicked === true ? `the clicked block gives way, so a block from the hand goes into its own cell ${at}` : `the cell on that face, ${at}, where a block from the hand goes,`
    parts.push(placeChanged ? `${where} was ${block(placeCell.before)}, now ${block(placeCell.now)}` : `${where} is still ${block(placeCell.now)}`)
  }
  if (typeof notPlaced === 'string') parts.push(`the block in your hand did not go in: ${notPlaced}`)
  // Which values of the data the clicked block stores itself (facing, covers, settings) changed; the body has already
  // removed those that were changing on their own before the click (progress, charge)
  const dataMoved = Array.isArray(dataChanged) && dataChanged.length > 0
  if (Array.isArray(dataChanged)) {
    const changes = dataChanged.filter(isRecord).map((c) => `${String(c.key)} ${c.was === undefined ? '(none)' : String(c.was)} → ${c.now === undefined ? '(gone)' : String(c.now)}`)
    const more = typeof dataChangedMore === 'number' && dataChangedMore > 0 ? `, and ${dataChangedMore} more` : ''
    const moving = typeof dataMovingLeftOut === 'number' && dataMovingLeftOut > 0 ? ` (${dataMovingLeftOut} value(s) that were already changing by themselves are left out)` : ''
    parts.push(changes.length > 0 ? `its saved data changed: ${changes.join(', ')}${more}${moving}` : `its saved data did not change${moving}`)
  }
  parts.push(`gained: ${list(got)}`, `lost: ${list(gone)}`)
  // Used on a liquid and the inventory didn't change: say truthfully what this item looks like filled with this
  // liquid in the game's fluid registry (an empty bucket filled with water is a water bucket)
  if (got.length === 0 && gone.length === 0 && isRecord(fluidContainer)) {
    const filled = isRecord(fluidContainer.filledIs) ? fluidContainer.filledIs : undefined
    if (filled) parts.push(`the fluid registry lists ${kindText(1, filled)} as its filled form; that registry does not say which player action fills it; nothing was taken this time`)
    else if (fluidContainer.holdsFluidItself === true) parts.push('this item keeps fluid in itself, yet nothing was taken this time')
    else parts.push("the fluid registry lists no filled form for this item and liquid; its own click behavior may differ")
    if (fluidContainer.worldFill === 'block_click') parts.push('this item fills from the world during a block click, not use in air: look through the liquid source at a solid block within reach (for example a shallow bottom or bank)')
  }
  if (openedScreen === true) parts.push('it opened a screen, which was closed again: open_screen with the same item, at (the clicked block), side/hit and sneak opens it for click_slot / use_control; bag opens an item by using it in air only')
  else if (got.length === 0 && gone.length === 0) parts.push(blockChanged || dataMoved || placeChanged ? 'nothing changed in your inventory' : 'nothing visible changed in your inventory')
  if (typeof health === 'number') parts.push(`health ${health}`)
  if (typeof food === 'number') parts.push(`food ${food}`)
  if (typeof freeSlots === 'number') parts.push(`freeSlots ${freeSlots}`)
  if (Object.keys(rest).length > 0) parts.push(`other: ${compactJson(rest, 200)}`)
  return [parts.join('; ')]
}

export const HOLD_TRACK_SHOWN = 12

/**
 * What became of the flight a player starts with two taps of jump, when the task tapped or the bot is in it. A body
 * that does not know that flight says nothing of it.
 */
function flightLine(result: Record<string, unknown>, fly: unknown): string | undefined {
  if (typeof result.flying !== 'boolean') {
    return typeof fly === 'boolean' ? 'jump was not tapped twice: the body on the game server is older than that flight' : undefined
  }
  if (fly === true) {
    if (result.flying) return 'flying: jump climbs, sneak sinks, with neither you stay at this height'
    if (result.canFly !== true) return 'not flying: the two taps of jump did nothing, because nothing you wear or carry lets you fly that way now'
    return 'not flying now, though you may fly: a flight ends when you touch the ground'
  }
  if (fly === false) return result.flying ? 'still flying' : 'not flying'
  return result.flying ? 'flying' : undefined
}

/** Why the keys were released (stopped in a hold task's result). */
const HOLD_STOPS: Record<string, string> = {
  ticks: 'the time was up',
  y: 'your feet reached the height given',
  above: 'your height above the ground reached the one given',
  arrived: 'you came within range of the point',
}

/**
 * The result of a hold task: which keys were held, for how long, why they were released, where it is now, how high
 * above the ground, how it is moving, what it is against (a block beside it, one above its head, the edge of the floor
 * while sneaking), a few points on the way, and the tanks of what it wears.
 * What it did is decided by the world and by what it wears; only what is visible is reported here.
 */
export function holdResultLines(result: Record<string, unknown>, params?: Record<string, unknown>): string[] {
  const keys = ['jump', 'sneak', 'sprint'].filter((k) => params?.[k] === true)
  if (params?.jumpAtEdge === true) keys.push('jump where the floor ends')
  const toward = isRecord(params?.toward) ? params.toward : undefined
  if (toward) keys.push(`forward toward (${String(toward.x)}, ${String(toward.z)})`)
  const held = typeof result.held === 'number' ? result.held : 0
  const why = typeof result.stopped === 'string' ? (HOLD_STOPS[result.stopped] ?? result.stopped) : undefined
  const lines = [`held ${keys.length > 0 ? keys.join(' + ') : 'no key'} for ${held / 20} s (${held} ticks)${why ? `, let go because ${why}` : ''}${typeof result.distance === 'number' ? ` (${result.distance} blocks from it now)` : ''}`]
  const at = isRecord(result.pos) ? exactPos(result.pos as unknown as Vec3) : '(?)'
  const motion = isRecord(result.motion) ? (result.motion as unknown as Vec3) : undefined
  const above = typeof result.aboveGround === 'number' ? result.aboveGround : undefined
  const pushing = isRecord(result.pushing) ? `, pressed against ${String(result.pushing.id)} at ${formatPos(result.pushing as unknown as Vec3)}` : ''
  const head = isRecord(result.headAgainst) ? `, head against ${String(result.headAgainst.id)} at ${formatPos(result.headAgainst as unknown as Vec3)}` : ''
  const edge = result.atEdge === true ? ', stopped where the floor ends ahead (the game keeps a sneaking player from stepping off)' : ''
  lines.push(`now at ${at}: ${result.onGround === true ? `on the ground${motion ? `, ${motionText(motion)}` : ''}` : airText(above, motion)}${pushing}${head}${edge}`)
  const flight = flightLine(result, params?.fly)
  if (flight) lines.push(flight)
  if (isRecord(result.from)) lines.push(`started at ${exactPos(result.from as unknown as Vec3)}; lowest y ${String(result.lowest)}, highest y ${String(result.highest)}`)
  const track = Array.isArray(result.track) ? result.track.filter(isRecord) : []
  if (track.length > 1) {
    const step = Math.max(1, Math.ceil(track.length / HOLD_TRACK_SHOWN))
    const shown = track.filter((_, n) => n % step === 0 || n === track.length - 1)
    lines.push(`on the way: ${shown.map((p) => `${Number(p.t) / 20}s ${exactPos(p as unknown as Vec3)}${typeof p.above === 'number' ? ` ${p.above} up` : ''}`).join('; ')}`)
  }
  const tanks = Array.isArray(result.tanks) ? result.tanks.filter(isRecord) : []
  if (tanks.length > 0) lines.push(`tanks of what you wear: ${tanks.map((t) => `${tankText(t as Tank)}${typeof t.was === 'number' ? ` (was ${t.was})` : ''}`).join('; ')}`)
  return lines
}

// ── Quest book ──

export const QUEST_LINES_SHOWN = 120

/**
 * An item a quest asks for or gives as a reward. What the quest book stores isn't always complete: id, meta and name
 * can each be missing.
 */
export function questItemText(i: QuestItem): string {
  const n = count(i.count) || 1
  const what = typeof i.id === 'string' ? `${idText(i)}${quoted(i)}` : quoted(i.name).trim() || 'an unknown item'
  return `${n}× ${what}${typeof i.ore === 'string' && i.ore.length > 0 ? ` (or any ${i.ore})` : ''}`
}

/** Chapter list: the total of each chapter; with a player given, also those completed and those available now. */
export function formatQuestLines(res: { lines?: QuestLine[]; quests?: number }, player: string | undefined): string {
  const lines = res.lines ?? []
  if (lines.length === 0) return 'The quest book has no chapters.'
  const withProgress = lines.some((l) => typeof l.complete === 'number')
  const head =
    `The quest book has ${res.quests ?? '?'} quests in ${lines.length} chapters, in the book's order. ` +
    (withProgress ? `Progress of ${player ?? 'the player'} per chapter: done / can be done now / total.` : 'Quests per chapter (no player given, so no progress):')
  const rows = lines.slice(0, QUEST_LINES_SHOWN).map((l) =>
    withProgress ? `- ${l.name}: ${l.complete ?? 0} / ${l.available ?? 0} / ${l.quests}` : `- ${l.name}: ${l.quests}`,
  )
  if (lines.length > QUEST_LINES_SHOWN) rows.push(`- … ${lines.length - QUEST_LINES_SHOWN} more chapters`)
  return `${head}\n${rows.join('\n')}`
}

/** Search results: id, title, chapter, state. */
export function formatQuestSearch(
  res: { quests?: QuestHit[]; total?: number },
  asked: { query?: string; line?: string; state?: string; player?: string },
): string {
  const quests = res.quests ?? []
  const filters: string[] = []
  if (asked.state) filters.push(`state ${asked.state}`)
  if (asked.line) filters.push(`chapter contains "${asked.line}"`)
  if (asked.query) filters.push(`words "${asked.query}"`)
  const what = `${filters.length > 0 ? ` (${filters.join('; ')})` : ''}${asked.player ? ` for ${asked.player}` : ''}`
  if (quests.length === 0) {
    // This function is only used when there is no local quest book data and the search goes to the server, whose book
    // is English
    const english = /^[\x20-\x7e]*$/.test(`${asked.query ?? ''}${asked.line ?? ''}`)
      ? ''
      : " The local quest book data is not loaded, so this search ran on the game server, whose quest book is in English: search with English words."
    return `No quest matches${what}.${english}`
  }
  const total = Math.max(count(res.total), quests.length)
  const head =
    total > quests.length
      ? `${total} quests match${what}; the first ${quests.length} are shown. Narrow it down with query or line, or raise limit.`
      : `${total} quest(s) match${what}:`
  const rows = quests.map((q) => `- ${q.id} "${q.name}"${q.line ? ` [${q.line}]` : ''}${q.state ? `: ${q.state}` : ''}`)
  return `${head} (id "title" [chapter]: state)\n${rows.join('\n')}`
}

/**
 * A quest's details: description, prerequisites (completed or not), what each task asks for (completed or not,
 * whether the items are taken), rewards.
 */
export function formatQuest(q: QuestDetail, player: string | undefined): string {
  const lines: string[] = []
  let head = `Quest ${q.id} "${q.name}"${q.line ? `, chapter "${q.line}"` : ''}.`
  if (q.state) {
    head += ` State${player ? ` for ${player}` : ''}: ${q.state}`
    if (q.state === 'locked') head += ' (a required quest is not complete yet)'
    else if (q.state === 'available') head += ' (unlocked, not complete yet)'
    else if (/unclaimed/.test(q.state)) head += ' (done; the reward has not been collected)'
    head += '.'
  }
  lines.push(head)
  const description = (q.description ?? '').replace(/\s+/g, ' ').trim()
  if (description.length > 0) lines.push(`Description: ${description}`)

  const requires = q.requires ?? []
  if (requires.length > 0) {
    lines.push('Requires these quests to be complete first:')
    for (const r of requires) lines.push(`- ${r.id} "${r.name}"${r.complete === undefined ? '' : r.complete ? ': done' : ': NOT done'}`)
  }

  if (q.buttons && player !== undefined) {
    lines.push(
      `The quest's buttons in ${player}'s quest book now: Detect/Submit ${q.buttons.submit === true ? 'can be pressed' : 'is greyed out'}, Claim ${q.buttons.claim === true ? 'can be pressed' : 'is greyed out'}.`,
    )
  }

  const tasks = q.tasks ?? []
  lines.push(tasks.length > 0 ? 'Tasks (what the quest asks for):' : 'Tasks: none listed.')
  for (const [k, t] of tasks.entries()) {
    const notes: string[] = []
    if (t.complete !== undefined) notes.push(t.complete ? 'done' : 'not done')
    if (t.optional === true) notes.push('optional')
    if (Array.isArray(t.progress)) notes.push(`so far ${t.progress.join(', ')}`)
    else if (typeof t.progress === 'number') notes.push(`so far ${t.progress}`)
    if (t.consumed !== undefined) notes.push(t.consumed ? 'the items are taken when handed in' : 'the items are kept')
    const wants: string[] = [
      ...(t.items ?? []).map(questItemText),
      ...(t.fluids ?? []).map((f) => `${f.mb} mB ${f.fluid}`),
    ]
    if (typeof t.target === 'string') wants.push(`kill ${t.count ?? 1}× ${t.target}`)
    if (t.location) wants.push(`be at ${formatPos(t.location)}${t.location.dim !== undefined ? ` in ${dimName(t.location.dim)}` : ''}`)
    lines.push(`- task ${k + 1}: ${[t.type, ...notes].join(', ')}: ${wants.join(', ') || '(nothing more is recorded about it)'}`)
  }

  const rewards = q.rewards ?? []
  if (rewards.length > 0) {
    lines.push('Rewards:')
    for (const [k, r] of rewards.entries()) {
      const items = (r.items ?? []).map(questItemText)
      const picked = typeof r.chosen === 'number' && r.chosen >= 0 && r.chosen < items.length ? `; chosen now: option ${r.chosen + 1}` : ''
      const listed = r.type === 'choice' ? ` (the player picks one): ${items.map((text, n) => `option ${n + 1}: ${text}`).join(', ')}${picked}` : items.length > 0 ? `: ${items.join(', ')}` : ''
      lines.push(`- reward ${k + 1}: ${r.type}${listed}`)
    }
  }
  return lines.join('\n')
}

// ── Machines ──

/** Number of a recipe page → its name (as the recipe book has it). */
export type WayName = (key: string) => string | undefined

/**
 * A machine's current state: tier, whether it has power, whether it is busy, whether it was switched off; for
 * multiblocks also whether the structure is complete, and the furnace heat.
 */
function machineStateText(m: MachineInfo | Record<string, unknown>, wayName?: WayName): string {
  if (m.unreadable === true) return 'its state cannot be read'
  const parts: string[] = []
  if (m.kind === 'multiblock') parts.push(m.formed === false ? 'multiblock, STRUCTURE NOT COMPLETE (cannot be used)' : 'multiblock, formed')
  // Which kind of recipe it runs: the name of that page in the recipe book (find_recipes' way is exactly that), or
  // the body's English when there is no recipe book
  const way = typeof m.recipeKey === 'string' ? wayName?.(m.recipeKey) : undefined
  if (way !== undefined) parts.push(`runs "${way}" recipes`)
  else if (typeof m.recipes === 'string') parts.push(`runs ${m.recipes} recipes`)
  if (typeof m.tier === 'string') parts.push(`tier ${m.tier}${m.kind === 'multiblock' && typeof m.inputVoltage === 'number' ? ` (${m.inputVoltage} V)` : ''}`)
  if (typeof m.heat === 'number') parts.push(`coil heat ${m.heat} K`)
  if (typeof m.inputSlots === 'number') parts.push(`${m.inputSlots} input slot(s)${typeof m.outputSlots === 'number' ? `, ${m.outputSlots} output slot(s)` : ''}`)
  if (typeof m.circuit === 'number') parts.push(`programmed circuit ${m.circuit} set${typeof m.inputSlots === 'number' ? ' (a setting of its own, not in an input slot)' : ''}`)
  // Steam machines don't use power: 0 EU doesn't mean "no power" (the body can't read whether it has steam)
  const steam = m.steam === true || /\bSteam\b/.test(typeof m.name === 'string' ? m.name : '')
  if (steam) parts.push('steam-powered (whether it has steam cannot be read)')
  else if (typeof m.storedEU === 'number') parts.push(m.storedEU > 0 ? `has power (${m.storedEU} EU stored)` : 'NO POWER (0 EU stored)')
  if (m.switchedOff === true) parts.push('SWITCHED OFF')
  const auto = autoOutputText(isRecord(m.autoOutput) ? (m.autoOutput as AutoOutput) : undefined)
  if (auto) parts.push(auto)
  if (m.active === true) {
    const done = count(m.maxProgress) > 0 ? ` (${Math.round((count(m.progress) * 100) / count(m.maxProgress))}% of the current item done)` : ''
    parts.push(`BUSY${done}${typeof m.currentEUt === 'number' ? `; current recipe ${m.maxProgress} ticks, ${m.currentEUt} EU/t (read from machine)` : ''}`)
  } else if (m.active === false) {
    parts.push(typeof m.idleReason === 'string' && m.idleReason.length > 0 ? `idle (it says: ${m.idleReason})` : 'idle')
  }
  return parts.join(', ')
}

/**
 * A single-block machine's own auto output (the two switches in its GUI): when on, what it makes doesn't stay in its
 * output slots but is pushed from the output side into the adjacent block.
 * Measured: with a compressor's output side facing down onto an input bus, every steel block it made went into the
 * bus.
 */
export function autoOutputText(a: AutoOutput | undefined, configurationOnly = false): string {
  if (!a) return ''
  const what = [a.items === true ? 'items' : '', a.fluids === true ? 'fluids' : ''].filter(Boolean).join(' and ')
  if (!what) return ''
  if (a.outputFaceIsFront === true) return `auto-output of ${what} on, but its output face is its front, so nothing is pushed out`
  if (typeof a.side !== 'string') return `auto-output of ${what} on`
  const to = a.to ? `${nameOf(a.to, { block: true }) ?? a.to.name ?? 'a block'} at ${formatPos(a.to)}` : 'nothing (no block stands there)'
  if (configurationOnly) return `AUTO-OUTPUT of ${what} on: output face ${a.side}, facing ${to}`
  return `AUTO-OUTPUT of ${what} on: what it makes leaves by its ${a.side} face, into ${to}`
}

/**
 * The server's own protection (vanilla spawn protection) as a sentence: what it is, how far it reaches, and for whom.
 * The body says the same thing in the message of a failed task.
 * It only states the facts: what to do about it is the model's decision.
 */
export function protectionText(p: Protection): string {
  if (p.by !== 'spawn protection' || !p.spawn) return 'the server protects it from you (its own block protection; it is not the spawn area)'
  return `the server's spawn protection covers it: in the overworld, within ${p.range} block(s) of the world spawn (${p.spawn.x}, ${p.spawn.z}), that is x ${p.x1} to ${p.x2} and z ${p.z1} to ${p.z2} at every height, a player who is not a server operator can neither click, dig nor place, and you are not an operator`
}

/**
 * Blocks right next to a container that feed or extract by themselves: written out as a reminder that this is part of
 * an automation.
 */
export function attachedText(attached: readonly AttachedBlock[] | undefined): string {
  if (!attached || attached.length === 0) return ''
  return `AUTOMATED: ${attached.map((a) => `${nameOf(a, { block: true }) ?? a.kind ?? 'pipe'} at ${formatPos(a)}`).join(', ')} feeds or drains it`
}

/** A bus or hatch of a multiblock machine. */
function hatchLine(h: MachineHatch): string {
  const parts: string[] = [`${h.kind ?? 'hatch'} ${formatPos(h)}`]
  if (h.slots !== undefined) parts.push(`${h.usedSlots ?? '?'}/${h.slots} slots used`)
  if (typeof h.circuit === 'number') parts.push(`circuit ${h.circuit}`)
  if (h.capacity !== undefined) parts.push(h.fluid ? `${h.amount ?? 0}/${h.capacity} mB ${fluidName(h.fluid, h.fluidName)} [fluid ${h.fluid}]` : `empty (${h.capacity} mB)`)
  const passes = (h.passesTo ?? []).map((p) => `${nameOf(p, { block: true }) ?? 'container'} at ${formatPos(p)}`)
  if (passes.length > 0) parts.push(`keeps nothing: pushes into ${passes.join(', ')}`)
  const auto = attachedText(h.attached)
  if (auto) parts.push(auto)
  return `    ${parts.join(', ')}`
}

/**
 * The world.machines result: each machine's coordinates, name, which kind of recipe it runs, tier, whether it has
 * power, whether it is busy.
 */
/** A machine whose state the body can't read (recognized by the recipe book): a line in find_machines. */
export interface OtherMachineLine {
  x: number
  y: number
  z: number
  id: string
  name?: string
  item: { id: string; meta: number }
  /** Which recipe pages it can do (their names). */
  wayNames: string[]
  attached?: readonly AttachedBlock[]
}

/**
 * Extra lines below a machine: the in-game guide page about it (each page mentioned only once) and what the base
 * methods record it is dedicated to. Passed in by find_machines.
 */
type GuideLine = (m: { x?: number; y?: number; z?: number; id?: string; meta?: number; name?: string; item?: { id: string; meta: number } }) => string | undefined

function otherMachineLines(others: readonly OtherMachineLine[], radius: number, guide?: GuideLine): string[] {
  if (others.length === 0) return []
  const lines = [
    `${others.length} other machine(s) within ${Math.min(radius, 32)} blocks (other mods' machines, furnaces: recognised from the recipe book; their state cannot be read. process_items can try normal container operations; special slots or controls may require separate actions or support):`,
  ]
  for (const o of others.slice(0, 30)) {
    const auto = attachedText(o.attached)
    lines.push(`- ${formatPos(o)} "${nameOf(o.item) ?? nameOf(o, { block: true }) ?? o.name ?? o.id}": runs ${o.wayNames.slice(0, 4).map((w) => `"${w}"`).join(', ')}${o.wayNames.length > 4 ? ` and ${o.wayNames.length - 4} more kinds of` : ''} recipes${auto ? `; ${auto}` : ''}`)
    const page = guide?.(o)
    if (page !== undefined) lines.push(`    ${page}`)
  }
  if (others.length > 30) lines.push(`- … and ${others.length - 30} more`)
  return lines
}

export function formatMachines(
  res: { machines?: MachineInfo[]; total?: number },
  asked: { radius: number; name?: string; wayName?: WayName; of?: string; hint?: string; others?: readonly OtherMachineLine[]; guide?: GuideLine },
): string {
  const of = asked.of ?? 'you'
  const machines = res.machines ?? []
  const filter = asked.name ? ` whose name or recipe type contains "${asked.name}"` : ''
  const others = otherMachineLines(asked.others ?? [], asked.radius, asked.guide)
  if (machines.length === 0) {
    const none =
      `No GregTech machine${filter} within ${asked.radius} blocks of ${of} (only loaded chunks are searched). ` +
      (asked.name ? 'Look again without "name" to see every machine here. ' : '')
    if (others.length > 0) return `${none.trim()}\n${others.join('\n')}`
    return `${none}Any block with a screen can still be used as a machine: give its position to process_items, or open it with open_screen.${asked.hint ?? ''}`
  }
  const total = Math.max(count(res.total), machines.length)
  const lines: string[] = []
  let coverItems = false
  for (const m of machines) {
    const far = typeof m.dist === 'number' ? `, ${Math.round(m.dist)} blocks away` : ''
    lines.push(`- ${formatPos(m)}${quoted(m) || ' machine'}: ${machineStateText(m, asked.wayName)}${far}`)
    for (const h of [...(m.inputBuses ?? []), ...(m.inputHatches ?? []), ...(m.outputBuses ?? []), ...(m.outputHatches ?? [])]) lines.push(hatchLine(h))
    // Its own fluid tanks and the covers on its sides
    const tanks = tanksText(m.tanks)
    if (tanks) lines.push(`    ${tanks}`)
    for (const cover of m.covers ?? []) lines.push(`    ${coverText(cover)}`)
    if (holdsCoverItems(m)) coverItems = true
    const page = asked.guide?.(m)
    if (page !== undefined) lines.push(`    ${page}`)
    // Which recipe it is working on (or stuck at): the fluids in its inputs and the circuit number set are all here,
    // and looking them up leads to exactly that one
    const way = typeof m.recipeKey === 'string' ? asked.wayName?.(m.recipeKey) : undefined
    const input = [...(m.inputHatches ?? [])].find((h) => h.fluid !== undefined && (h.amount ?? 0) > 0)
    // Programmed circuit: set on the machine for a single block, on the input bus for a multiblock
    const circuit = typeof m.circuit === 'number' ? m.circuit : (m.inputBuses ?? []).find((b) => typeof b.circuit === 'number')?.circuit
    if (way !== undefined && input?.fluid !== undefined) {
      lines.push(`    the recipe it is on, with all it takes and gives: the library function find_uses {fluid: "${input.fluid}", way: "${way}"${circuit !== undefined ? `, circuit: ${circuit}` : ''}}`)
    }
  }
  const more = total > machines.length ? ` (${total} in range, the nearest ${machines.length} shown: give "name" or a smaller radius to see the others)` : ''
  return (
    `${machines.length} GregTech machine(s)${filter} within ${asked.radius} blocks of ${of}${more}, nearest first. ` +
    `A machine can run a recipe when it runs that kind of recipe, its tier is at least the recipe's, it has power and is idle:\n${lines.join('\n')}` +
    (others.length > 0 ? `\n${others.join('\n')}` : '') +
    (coverItems ? `\n${COVER_NOTE}` : '')
  )
}

/** detail of a failed process task: the state of that machine, plus the most likely reason judging by it. */
export function processErrorLines(detail: Record<string, unknown>): string[] {
  const where = typeof detail.x === 'number' ? ` at ${formatPos(detail as { x: number; y: number; z: number })}` : ''
  let line = `machine${quoted(detail)}${where}: ${machineStateText(detail)}`
  if (detail.switchedOff === true) line += '. It is currently switched off'
  // An idle snapshot can follow a completed, auto-output recipe. It is not a diagnosis of recipe failure.
  return [line]
}

/**
 * The result of a process task: how much was put in and what was taken back (products, as well as circuits and molds
 * that aren't consumed and unused ingredients).
 * A recipe whose product is a fluid (a fluid extractor turning steel plates into molten steel) has no item to take:
 * when the body sees that the machine's tank (the output hatch for a multiblock) changed, it counts as done, and
 * the result has fluids (what is there now). Say truthfully: it worked, the product is a fluid, where it is now and
 * how much; it stays where it is.
 */
/** A number of ticks as a duration for people to read: in seconds below a minute, in minutes and seconds above. */
function ticksText(ticks: number): string {
  const seconds = Math.max(0, ticks) / 20
  if (seconds < 60) return `${+seconds.toFixed(seconds < 10 ? 1 : 0)} s`
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)} min${whole % 60 > 0 ? ` ${whole % 60} s` : ''}`
}

/**
 * The result of a process task with leave: the ingredients are in, the machine has started and the task is over,
 * while the products and molds that aren't consumed stay in the machine.
 * How long this round and all rounds will roughly take: worked out from the machine's progress at that moment
 * (progress / maxProgress, in ticks); the number of rounds was attached by process_items when it sent the task
 * (params.recipe).
 */
/**
 * What the machine intends to make at the moment it started (the body reads the products the machine itself has
 * recorded); say truthfully when that doesn't match what was wanted this time:
 * most likely something else got into the machine (delivered by a pipe), or it still has its previous programmed
 * circuit.
 */
function makingText(making: unknown, params: Record<string, unknown> | undefined): string {
  const list = kindList(making)
  if (list.length === 0) return ''
  let text = `; when it started it set out to make ${list.map((o) => kindText(o.count, o)).join(', ')}`
  const expect = Array.isArray(params?.expect) ? (params.expect as unknown[]).filter(isRecord) : []
  if (expect.length > 0) {
    const same = (e: Record<string, unknown>, m: Record<string, unknown>): boolean => e.id === m.id && (typeof e.meta !== 'number' || e.meta === m.meta)
    if (!expect.some((e) => list.some((m) => same(e, m)))) {
      text += `: NOT what this batch was for (${kindList(expect).map((o) => kindText(o.count, o)).join(', ')}). Something else was in the machine (a pipe or cover feeding it), or it ran with the circuit it had`
    }
  }
  return text
}

export function processLeftLines(result: Record<string, unknown>, params: Record<string, unknown> | undefined): string[] {
  const { put, cellsPoured, left: _left, note: _note, machine, circuit, freeSlots, making, notPut, inputSlots, ...rest } = result
  const batch = isRecord(params?.recipe) ? params.recipe : {}
  const rounds = typeof batch.rounds === 'number' && batch.rounds >= 1 ? batch.rounds : undefined
  const at = isRecord(params?.machine) && typeof params.machine.x === 'number' ? formatPos(params.machine as { x: number; y: number; z: number }) : undefined
  let line = `put ${count(put)} item(s) into the machine${count(cellsPoured) > 0 ? `, poured ${count(cellsPoured)} cell(s) into it` : ''}${notPutText(notPut, inputSlots)}`
  if (isRecord(machine)) {
    line += '; it started, and the task ended there without waiting for it'
    const max = count(machine.maxProgress)
    const done = Math.min(max, count(machine.progress))
    if (max > 0) {
      line += `. On this machine a round takes ${ticksText(max)}; the one running has about ${ticksText(max - done)} left`
      if (rounds !== undefined && rounds > 1) line += `, all ${rounds} rounds about ${ticksText(rounds * max - done)} from now`
      else if (rounds === undefined) line += ' (how many rounds these inputs make is not known here)'
    }
  } else {
    line += '; the task ended there without waiting, and whether this machine started cannot be read (it is not a machine the body knows)'
    if (typeof batch.ticks === 'number' && batch.ticks > 0) line += `. By the recipe book a round takes ${ticksText(batch.ticks)}${rounds !== undefined && rounds > 1 ? `, ${rounds} rounds ${ticksText(rounds * batch.ticks)}` : ''}`
  }
  line += `. Nothing reports when it finishes: find_machines or inspect_block shows whether it is still busy, and set_reminder wakes you after the minutes you give. What it makes stays in the machine, and so does what was put in and is not used up (a mold): withdraw_items with ${at ? `container ${at}` : 'the machine as the container'} takes the products (a multiblock: from its output bus), and with fromInputs: true what sits in its input slots`
  line += makingText(making, params)
  // Don't mention it when the circuit didn't change (the recipe needs none and the machine had none)
  const circuitText = (n: number): string => (n === 0 ? '0 (none)' : String(n))
  if (isRecord(circuit) && typeof circuit.now === 'number' && circuit.now !== count(circuit.was)) {
    line +=
      circuit.setBack === true
        ? // The body changes it back once this batch is done (the machine isn't running a recipe any more and the input slots hold nothing this batch consumes); a message comes whether or not it could be changed back
          `. Programmed circuit: now ${circuitText(circuit.now)}, it was ${circuitText(count(circuit.was))}; it stays ${circuitText(circuit.now)} for the rounds still to come, and the body sets it back to ${circuitText(count(circuit.was))} once this batch is done (the machine runs no recipe and nothing this batch uses up is left in its input slots); you are told when it has, or why it could not`
        : `. Programmed circuit: now ${circuitText(circuit.now)}, it was ${circuitText(count(circuit.was))}; it stays ${circuitText(circuit.now)} until someone sets it again`
  }
  if (typeof freeSlots === 'number') line += `; freeSlots ${freeSlots}`
  if (Object.keys(rest).length > 0) line += `; other: ${compactJson(rest, 200)}`
  return [line]
}

/**
 * A container the products were delivered to (an entry of elsewhere in a process result): how many, which container,
 * and on which side of the machine (of the output bus for a multiblock) it is.
 */
function elsewhereText(p: Record<string, unknown>): string {
  const items = kindList(p.items)
    .map((o) => kindText(o.count, o))
    .join(', ')
  const where = typeof p.x === 'number' ? ` at ${formatPos(p as { x: number; y: number; z: number })}` : ''
  const bus = isRecord(p.bus) && typeof p.bus.x === 'number' ? ` of the output bus at ${formatPos(p.bus as { x: number; y: number; z: number })}` : ''
  const against = typeof p.side === 'string' ? `, against the ${p.side} face${bus || ' of the machine'}` : bus ? `, reached from the output bus at ${formatPos(p.bus as { x: number; y: number; z: number })} through a hopper` : ', reached from the machine through a hopper'
  return `${items} in${quoted(p, { block: true }) || ' a container'}${where}${against}`
}

/**
 * Not all ingredients went in: how many of which didn't, and how many are still carried; when they didn't go in, what
 * is in the input slots (most likely that is what is in the way).
 * When not enough are carried any more, too few were brought and the slots aren't the problem.
 */
function notPutText(notPut: unknown, inputSlots: unknown): string {
  const missing = kindList(notPut)
  if (missing.length === 0) return ''
  const parts = missing.map((o) => {
    const carried = count((o as Record<string, unknown>).carried)
    return `${kindText(o.count, o)} did not go in (you carry ${carried}${carried < count(o.count) ? ': not enough with you' : ''})`
  })
  const held = kindList(inputSlots)
  return ` — NOT everything went in: ${parts.join('; ')}. Its input slots then held ${held.length > 0 ? held.map((o) => kindText(o.count, o)).join(', ') : 'nothing that could be read'}`
}

// Old bodies recorded only positive inventory deltas since loading. Do not attribute those to output-slot clicks.
function otherNetGains(outputs: unknown, returns: unknown): Record<string, unknown>[] {
  return kindList(outputs).map(o => {
    const back = kindList(returns).filter(r => r.id === o.id && count(r.meta) === count(o.meta)).reduce((n, r) => n + count(r.count), 0)
    return { ...o, count: count(o.count) - back }
  }).filter(o => o.count > 0)
}

function processFluidFacts(fluids: unknown, changes: unknown, made: unknown): string[] {
  const facts: string[] = []
  const records = (v: unknown): Record<string, unknown>[] => Array.isArray(v) ? v.filter(isRecord) : []
  const products = records(made), stockChanges = records(changes)
  if (products.length) facts.push(`fluid products of observed completed rounds: ${products.map(f => tankText({ fluid: String(f.fluid), amount: count(f.amount) })).join(', ')}`)
  const deltas = stockChanges.map(f => `${f.before} → ${f.after} (${count(f.delta) > 0 ? '+' : ''}${f.delta} mB) [fluid ${f.fluid}]`)
  if (deltas.length) facts.push(`net tank change: ${deltas.join(', ')}`)
  if (Array.isArray(fluids)) {
    const holds = records(fluids).map(f => {
      const hatch = typeof f.x === 'number'
      const t = tankText({ fluid: typeof f.fluid === 'string' ? f.fluid : undefined, name: typeof f.fluidName === 'string' ? f.fluidName : typeof f.name === 'string' && !hatch ? f.name : undefined, amount: count(f.amount), capacity: typeof f.capacity === 'number' ? f.capacity : undefined } as Tank)
      return hatch ? `${String(f.kind ?? 'hatch')} ${formatPos(f as { x: number; y: number; z: number })}: ${f.unreadable ? 'unreadable' : t}` : t
    })
    facts.push(`tank stock at end: ${holds.join('; ') || 'no tank reading'}`)
  }
  if (products.length && !Array.isArray(changes)) {
    facts.push('no comparable before/after tank readings; fluid destination unobserved')
  } else if (products.some(f => count(f.amount) > count(stockChanges.find(c => c.fluid === f.fluid)?.delta))) {
    facts.push('not all fluid production appears as a net tank increase; destination unobserved')
  }
  return facts
}

export function processResultLines(result: Record<string, unknown>, params?: Record<string, unknown>): string[] {
  if (result.observedExisting === true) {
    return [
      'observed existing processing; no inputs added, no circuit or mould changed, not a batch started by this task',
      `already working on arrival: ${result.alreadyWorking === true}; outputs already present: ${compactJson(result.existingOutputs, 4000)}`,
      `completions observed (not proof of ownership or requested rounds): ${count(result.observedRounds)}; observed products: ${compactJson(result.observedMade, 4000)}`,
      ...processFluidFacts(result.fluids, result.fluidChanges, result.observedMadeFluids),
      `actually collected: ${compactJson(result.outputs, 4000)}${typeof result.requestedOutputsCollected === 'boolean' ? `; requested counts collected: ${result.requestedOutputsCollected}` : ''}`,
      ...(Array.isArray(result.missingOutputs) && result.missingOutputs.length > 0 ? [`still missing: ${compactJson(result.missingOutputs, 4000)}${typeof result.stopReason === 'string' ? `; observation stopped: ${result.stopReason}` : ''}`] : []),
      ...(result.pickupLimited ? [`pickup limited by native whole/half clicks: ${compactJson(result.pickupLimited)}; that stack was left untouched, requested count NOT collected`] : []),
      ...(typeof result.note === 'string' ? [result.note] : []),
      ...(result.timedOut === true ? ['wait limit reached; any ongoing recipe remains in the machine'] : []),
    ]
  }
  const { put, outputs, outputsBasis: _outputsBasis, collected, timedOut, freeSlots, fluids, fluidChanges, madeFluids, making, rounds, made, elsewhere, autoOutput, attached, notPut, inputSlots, returnedInputs, inputsNotReturned, returnFailure, passedTo, ...rest } = result
  const got = kindList(collected)
  const list = (v: unknown): string => kindList(v).map((o) => kindText(o.count, o)).join(', ')
  let line = `put ${count(put)} item(s) into the machine${notPutText(notPut, inputSlots)}`
  // Recorded by the machine itself: how many rounds it was seen finishing this time and what it made (separate from
  // how much was taken back: products may have been moved out by the machine itself, a cover or a pipe)
  if (count(rounds) > 0) line += `; it finished ${count(rounds)} round(s) of a recipe${kindList(made).length > 0 ? `, making ${list(made)} in all` : ''}`
  if (Array.isArray(collected)) line += `; collected from output: ${list(got) || 'nothing'}`
  else {
    const other = list(otherNetGains(outputs, returnedInputs))
    if (other || !kindList(returnedInputs).length) line += `; ${kindList(returnedInputs).length ? 'other net inventory gain' : 'net inventory gain'}: ${other || 'none'}`
  }
  if (Array.isArray(returnedInputs)) line += `; inputs actually returned: ${list(returnedInputs) || 'none'}`
  if (Array.isArray(inputsNotReturned) && inputsNotReturned.length > 0) line += `; inputs NOT returned (consumed, moved on, or still inside): ${list(inputsNotReturned)}`
  if (typeof returnFailure === 'string') line += `; return attempt stopped: ${returnFailure}`
  line += makingText(making, params)
  const places = (Array.isArray(elsewhere) ? elsewhere : []).filter(isRecord)
  if (places.length > 0) {
    line += `; nearby containers gained${kindList(made).length > 0 ? ' matching items' : ' items while it ran'}: ${places.map(elsewhereText).join('; ')}`
  } else if (got.length === 0 && count(rounds) > 0 && kindList(made).length > 0 && (Array.isArray(collected) || !kindList(outputs).length)) {
    line += '; no matching gain observed nearby; item destination unknown'
  }
  if (places.length > 0 || (got.length === 0 && count(rounds) > 0)) {
    // Ways things leave the machine by themselves: its own auto output, and pipes and hoppers attached to it
    const auto = autoOutputText(isRecord(autoOutput) ? (autoOutput as AutoOutput) : undefined, true)
    if (auto) line += `; ${auto}`
    const plumbed = attachedText(Array.isArray(attached) ? (attached as AttachedBlock[]) : undefined)
    if (plumbed) line += `; ${plumbed}`
    // The body's English note says the same thing, which has already been said in full above
    delete rest.note
  }
  if (Array.isArray(passedTo) && passedTo.length) {
    line += `; containers connected to output bus (routing, not delivery): ${compactJson(passedTo)}`
    delete rest.note // older bodies asserted delivery based only on this connection
  }
  for (const fact of processFluidFacts(fluids, fluidChanges, madeFluids)) line += `; ${fact}`
  if (Array.isArray(fluids)) delete rest.note // older bodies called a tank snapshot proof of fluid production
  if (timedOut === true) {
    line += '; timedOut: the wait limit was reached; later production and delivery were not observed'
    // The body's note is this very sentence
    if (got.length === 0 && count(rounds) === 0) delete rest.note
  }
  if (typeof freeSlots === 'number') line += `; freeSlots ${freeSlots}`
  if (Object.keys(rest).length > 0) line += `; other: ${compactJson(rest, 200)}`
  return [line]
}
