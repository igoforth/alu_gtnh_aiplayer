// Lays out protocol data as compact text for the model. Shared by the agent's state snapshot and tool results.

import { partition, sum } from 'rambda'
import type {
  AttachedBlock,
  AutoOutput,
  BlockTurns,
  BlueprintByHand,
  BlueprintCheck,
  BlueprintEntry,
  BlueprintMaterial,
  BlueprintObstacle,
  BotStatus,
  ClosedScreen,
  ContainerInfo,
  Cover,
  EntityInfo,
  Feed,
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
  OrderArrival,
  OrderQuote,
  BotThreat,
} from '../bridge/protocol.ts'
import type { Language } from '../i18n/index.ts'
import { gameName, localName } from '../packdata/names.ts'
import { isRecord } from '../util.ts'
import { without } from './given.ts'
import { joined, parts } from './parts.ts'

/** A cut's own note takes about this much: text over the limit by less is kept whole. */
const CLIP_NOTE_CHARS = 80

/** Cuts what is too long and says how much was cut; a cut that would save less than its note is not made. */
export function clip(text: string, max: number): string {
  if (text.length <= max + CLIP_NOTE_CHARS) return text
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

const DIMENSIONS: Record<number, string> = { 0: 'overworld (dim 0)', [-1]: 'nether (dim -1)', 1: 'the end (dim 1)' }

export function dimName(dim: number | undefined): string {
  return dim === undefined ? 'unknown dimension' : (DIMENSIONS[dim] ?? `dim ${dim}`)
}

export function formatPos(p: { x: number; y: number; z: number } | undefined): string {
  if (!p) return '(?)'
  return `(${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)})`
}

/**
 * How an item is written, in text and in data alike: "mod:name/meta". The meta is left off only for meta 0 of an id
 * the item table has under no other meta, which is the form the tools that act take back (query.ts).
 */
export function itemKey(item: { id: string; meta?: number | undefined }): string {
  if (item.meta) return `${item.id}/${item.meta}`
  return (localNames?.metasOf?.(item.id) ?? []).every((m) => m === 0) ? item.id : `${item.id}/0`
}

/** An item that any meta of its id will do for: "mod:name/*". */
export const anyMetaKey = (id: string): string => `${id}/*`

export interface MergedItem {
  fluidContainer?: Tank
  id: string
  meta: number
  count: number
  name?: string
  /** The lowest and highest remaining durability among items of the same kind (tools only). */
  minDurability?: number
  maxDurability?: number
  damageRanges?: { min: number; max: number; limit: number }[]
  /** GregTech tools' wear, in their own points, by the most each takes. */
  wearRanges?: { min: number; max: number; limit: number }[]
  /** The slots of this kind whose stack carries data of its own (a container listing), and how many more there are. */
  dataSlots?: number[]
  moreDataSlots?: number
}

/** Merges counts by item (id + meta). */
export function mergeItems(items: readonly (Item | InventoryItem)[]): MergedItem[] {
  const map = new Map<string, MergedItem>()
  for (const it of items) {
    if (!it || typeof it.id !== 'string') continue
    const durability = (it as InventoryItem).durability
    const toolKey = typeof durability === 'number' ? `|${nameOf(it) ?? ''}|${durability <= 0 ? 'broken' : 'ok'}` : ''
    const key = itemKey(it) + (it.fluidContainer ? JSON.stringify(it.fluidContainer) : '') + toolKey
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
    if (typeof durability === 'number') {
      m.minDurability = Math.min(m.minDurability ?? 1, durability)
      m.maxDurability = Math.max(m.maxDurability ?? 0, durability)
    }
    if (typeof it.rawDamage === 'number' && typeof it.maxDamage === 'number') {
      const ranges = m.damageRanges ??= []
      const range = ranges.find((r) => r.limit === it.maxDamage)
      if (range) { range.min = Math.min(range.min, it.rawDamage); range.max = Math.max(range.max, it.rawDamage) }
      else ranges.push({ min: it.rawDamage, max: it.rawDamage, limit: it.maxDamage })
    }
    if (typeof it.wearUsed === 'number' && typeof it.wearMax === 'number') {
      const ranges = m.wearRanges ??= []
      const range = ranges.find((r) => r.limit === it.wearMax)
      if (range) { range.min = Math.min(range.min, it.wearUsed); range.max = Math.max(range.max, it.wearUsed) }
      else ranges.push({ min: it.wearUsed, max: it.wearUsed, limit: it.wearMax })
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
  get(id: string, meta?: number): { name: string; en?: string; variants?: number; unnamed?: true } | undefined
  byEnglishName(id: string, english: string): { name: string; en?: string } | undefined
  /**
   * For things with only an English name and no id (attached pipes, the container something is in): the one in the
   * whole table whose English name is exactly that.
   */
  byEnglishNameAlone?(english: string): { name: string; en?: string } | undefined
  /** The metas an id has an item under. */
  metasOf?(id: string): readonly number[]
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
  'What a cover holds is behind the cover\'s own screen, opened by sneaking and right-clicking that face: deposit_items / withdraw_items reach it with container {x, y, z, side, sneak: true}, open_screen with "at", "side" and sneak: true.'

/** A cover as one sentence: which side, what it is, and for those that hold things, what is in it. */
export function coverText(c: Cover, itemLimit = 12): string {
  const what = c.id !== undefined ? `${nameOf(c) ?? c.id} [${itemKey({ id: c.id, meta: c.meta ?? 0 })}]` : (displayName(c.name) ?? 'a cover')
  let s = `cover on its ${c.side} face: ${what}`
  if (c.slots !== undefined) {
    s += `, ${c.usedSlots ?? '?'}/${c.slots} slots used: ${contentsText(c, itemLimit)}`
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
 *   name is used (English but accurate); an entry the table has no name for is passed over the same way;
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
      if (exact && !exact.unnamed && !(exact.variants && server !== undefined)) return gameName(exact, opts.lang)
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
  const rename = (key: 'name' | 'fluidName', enKey: 'en' | 'fluidEn', local: string, english: string | undefined): void => {
    if (local !== thing[key] && english !== undefined && thing[enKey] === undefined) out[enKey] = english
    out[key] = local
  }
  // Fluids (in tanks, input and output hatches): the same rule, the name is the game's display name and the English
  // one from the body stays in en (fluidEn on hatches)
  if (typeof thing.fluid === 'string') {
    const info = localFluids?.get(thing.fluid)
    const local = info !== undefined ? localName(info) : undefined
    if (local !== undefined) {
      if (typeof thing.fluidName === 'string') rename('fluidName', 'fluidEn', local, thing.fluidName)
      else if (typeof thing.name === 'string' && typeof thing.id !== 'string') rename('name', 'en', local, thing.name)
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
    if (local !== undefined) rename('name', 'en', local, displayName(thing.name))
  }
  return out
}

/** Keys under which a result's data holds blocks of the world by their palette: their meta is a block's, not an item's. */
const BLOCK_LISTS = new Set(['palette', 'changes', 'legend', 'saved', 'says'])
const WRITTEN_META = /\/(\d+|\*)$/

/**
 * The items in a tool result's data, written the one way (itemKey): "id" becomes "mod:name/meta" and the separate
 * "meta" goes, so that a program can hand an item from any result to a tool that takes one. An item listed without a
 * meta is meta 0, as the body means it; an item with nothing else said about it is the string alone.
 * A block of the world (it has coordinates and no count, or sits in a palette) keeps its id and meta apart: that
 * meta is the block's facing or state.
 */
export function withWrittenIds(value: unknown, depth = 0, key = ''): unknown {
  if (depth > 10 || value === null || typeof value !== 'object' || BLOCK_LISTS.has(key)) return value
  if (Array.isArray(value)) return typeof value[0] === 'number' ? value : value.map((v) => withWrittenIds(v, depth + 1, key))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) out[k] = withWrittenIds(v, depth + 1, k)
  const thing = value as { id?: unknown; meta?: unknown; x?: unknown; count?: unknown }
  if (typeof thing.id !== 'string' || !thing.id.includes(':')) return out
  if (typeof thing.x === 'number' && typeof thing.count !== 'number') return out
  if (typeof thing.meta === 'number') {
    out.id = itemKey({ id: thing.id, meta: thing.meta })
    delete out.meta
  } else if (thing.meta === undefined && !WRITTEN_META.test(thing.id)) out.id = itemKey({ id: thing.id })
  // An item that is the whole value is the string itself
  return Object.keys(out).length === 1 ? out.id : out
}

/**
 * Lists of a task's result and error detail that echo the item filters the task was given (what a chest was short
 * of, what did not go in): like the filters in its params, an entry there without a meta stands for any meta.
 */
const FILTER_ECHOES = new Set(['missing', 'missingOutputs', 'notPut', 'inputsNotReturned'])
/** An error's detail also names the one kind that ran out as the filter given ("item"). */
const ERROR_FILTER_ECHOES = new Set([...FILTER_ECHOES, 'item'])

function anyMetaWritten(value: unknown, any: boolean, echoes: ReadonlySet<string>, depth = 0): unknown {
  if (depth > 10 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => anyMetaWritten(v, any, echoes, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value)) out[k] = anyMetaWritten(v, any || echoes.has(k), echoes, depth + 1)
  const thing = value as { id?: unknown; meta?: unknown; x?: unknown }
  if (any && typeof thing.id === 'string' && thing.id.includes(':') && thing.meta === undefined && typeof thing.x !== 'number' && !WRITTEN_META.test(thing.id)) out.id = anyMetaKey(thing.id)
  return out
}

/**
 * A task as the body tells it, for data: an item filter that names no meta (in its params, and where its result or
 * error detail echoes them) is written "mod:name/*", any meta of the id. Left bare it would read as meta 0.
 */
export function taskFiltersWritten<T extends { params?: unknown; result?: unknown; error?: unknown }>(task: T): T {
  return {
    ...task,
    ...(task.params !== undefined ? { params: anyMetaWritten(task.params, true, FILTER_ECHOES) } : {}),
    ...(task.result !== undefined ? { result: anyMetaWritten(task.result, false, FILTER_ECHOES) } : {}),
    ...(task.error !== undefined ? { error: anyMetaWritten(task.error, false, ERROR_FILTER_ECHOES) } : {}),
  }
}

/** A tool result's data as programs get it: the game's display names, and items written the one way. */
export const dataForPrograms = (value: unknown): unknown => withWrittenIds(dataWithLocalNames(value))

/** A remaining fraction as a percentage; one that is not zero is never rounded down to 0%. */
export function percentLeft(fraction: number): string {
  const percent = Math.round(fraction * 100)
  return percent === 0 && fraction > 0 ? 'under 1%' : `${percent}%`
}

export interface FormatItemOptions {
  dataSlots?: boolean
  /** Turn-snapshot mode: omit redundant [raw damage] when % durability already conveys it. */
  compact?: boolean
  /** Omit % durability unless remaining fraction is below this threshold (e.g. 0.2 for snapshot armor). */
  armorThreshold?: number
}

/** dataSlots: also which slots hold stacks with data of their own (for the listing of one whole container). */
export function formatItem(m: MergedItem, opts: FormatItemOptions = {}): string {
  let s = `${m.count}× ${itemKey(m)}`
  const name = nameOf(m)
  if (name) s += ` "${name}"`
  const showDurability = m.minDurability !== undefined && (opts.armorThreshold === undefined || m.minDurability < opts.armorThreshold)
  if (showDurability && m.minDurability !== undefined) {
    const minPct = percentLeft(m.minDurability)
    const maxPct = m.maxDurability !== undefined ? percentLeft(m.maxDurability) : minPct
    s += minPct !== maxPct && (!m.wearRanges?.length || opts.compact) ? ` (${minPct}–${maxPct} durability)` : ` (${minPct} durability)`
  }
  if (!opts.compact && m.wearRanges?.length) s += ` [wear ${m.wearRanges.map((r) => `${r.min}${r.max !== r.min ? `–${r.max}` : ''}/${r.limit}`).join(', ')}]`
  const showRawDamage = !opts.compact && Boolean(m.damageRanges?.length) && !m.wearRanges?.length
  if (showRawDamage && m.damageRanges) s += ` [raw damage ${m.damageRanges.map((r) => `${r.min}${r.max !== r.min ? `–${r.max}` : ''}/${r.limit}`).join(', ')}]`
  if (m.fluidContainer) s += ` {container: ${tankText(m.fluidContainer)}}`
  if (opts.dataSlots && m.dataSlots?.length) s += ` <data: slot ${m.dataSlots.join(', ')}${m.moreDataSlots ? ` and ${m.moreDataSlots} more` : ''}>`
  return s
}

export function formatItems(items: readonly (Item | InventoryItem)[], limit: number, opts: FormatItemOptions = {}): string {
  return contentsText({ items }, limit, opts)
}

/** What is listed of a store of items: limit kinds at most, and how many more there are (moreKinds: those the body itself left out). */
function contentsText(c: { items?: readonly (Item | InventoryItem)[]; moreKinds?: number }, limit: number, opts: FormatItemOptions = {}): string {
  return kindsListed(c, limit, 'more kinds', opts) || 'empty'
}

function kindsListed(c: { items?: readonly (Item | InventoryItem)[]; moreKinds?: number }, limit: number, more: string, opts: FormatItemOptions): string {
  const merged = mergeItems(c.items ?? [])
  const hidden = Math.max(0, merged.length - limit) + count(c.moreKinds)
  return joined(', ', merged.slice(0, limit).map((m) => formatItem(m, opts)), hidden > 0 && `… and ${hidden} ${more}`)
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

/**
 * What became of the item that was on the cursor when a screen closed: back in the inventory, and how many of it
 * were dropped at the feet because they did not fit. '' when the cursor held nothing.
 */
export function cursorFateText(cursor: ClosedScreen['cursor']): string {
  if (!cursor) return ''
  const what = formatItem({ id: cursor.id, meta: cursor.meta ?? 0, count: cursor.count ?? 1, ...(cursor.name !== undefined ? { name: cursor.name } : {}) })
  const dropped = count(cursor.dropped)
  if (dropped <= 0) return `${what} on your cursor went back into your inventory`
  return dropped >= (cursor.count ?? 1) ? `${what} on your cursor did not fit in your inventory and was dropped at your feet` : `of ${what} on your cursor, ${dropped} did not fit in your inventory and were dropped at your feet`
}

/**
 * One sentence for the result of what a screen was closed for (a task, opening another screen): which screen the
 * body closed first, what that wrote (a sign, a book) and where the cursor's item went. '' when none was closed.
 */
export function closedScreenText(closed: ClosedScreen | undefined): string {
  if (!closed) return ''
  const written = closed.sign
    ? `the sign at ${formatPos(closed.sign)} now reads ${signText(closed.sign.text) ?? '(it could not be read back)'}`
    : closed.book?.written === true
      ? `the book now holds ${closed.book.pages ?? 0} page(s)`
      : ''
  return `${joined('; ', closed.screen !== undefined ? `The screen you had open (${closed.screen}) was closed first` : 'Your cursor was emptied first', written, cursorFateText(closed.cursor))}.`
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
    if (e?.detail && Object.keys(e.detail).length > 0 && e.code !== 'block_busy') {
      s += lines.error ? lines.error.map((l) => `; ${l}`).join('') : ` detail=${compactJson(withLocalNames(e.detail), 300)}`
    }
  }
  if (task.resumed && task.state !== 'queued') s += '; it was started again (after a restart, or after a fight set it aside), so this counts only what it did since: what it did before is in the world (a machine may still hold what it put in)'
  if (task.result && Object.keys(task.result).length > 0) {
    const label = task.state === 'done' ? 'result' : 'partial result'
    s += lines.result ? `; ${label}: ${lines.result.join('; ')}` : ` ${label}=${compactJson(withLocalNames(trimTaskResult(task.result)), 600)}`
  }
  if (task.closedScreen) s += ` ${closedScreenText(task.closedScreen)}`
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
    const rest = without(task.result, TERRAIN_KEYS)
    const inner = taskLines({ ...task, result: rest })
    const own = inner.result ?? (isFilled(rest) ? [compactJson(withLocalNames(trimTaskResult(rest)), 600)] : [])
    return { ...inner, result: [...own, ...terrainLines(task.result)] }
  }
  const error = task.error?.detail && ERROR_LAYOUTS[task.type]?.(task.error.detail)
  const result = task.result && RESULT_LAYOUTS[task.type]?.(task.result, task.params)
  return { ...(error ? { error } : {}), ...(result ? { result } : {}) }
}

/** Lays out the result (or the error detail) of one type of task; undefined leaves it to the compact JSON. */
type Layout = (value: Record<string, unknown>, params?: Record<string, unknown>) => string[] | undefined

const isFilled = (v: Record<string, unknown>): boolean => Object.keys(v).length > 0

const ERROR_LAYOUTS: Record<string, Layout> = {
  blueprint: (d) => (isFilled(d) ? blueprintErrorLines(d) : undefined),
  craft: (d) => (Array.isArray(d.missing) ? craftErrorLines(d) : undefined),
  // When a machine didn't take the ingredients or didn't start, detail is that machine's state
  process: (d) => (typeof d.storedEU === 'number' || typeof d.recipes === 'string' ? processErrorLines(d) : undefined),
}

const layoutArea: Layout = (r) => (Array.isArray(r.placedItems) || hasTerrainLines(r) ? areaResultLines(r) : undefined)
// A place or fill that placed nothing also goes there: the reasons for skipping are whole sentences and would be cut
// inside JSON
const layoutPlacing: Layout = (r) => (isRecord(r.skipped) || count(r.cameOutDifferent) > 0 || Array.isArray(r.cameOutAs) ? areaResultLines(r) : layoutArea(r))
const layoutMove: Layout = (r, params) => (isRecord(r.block) ? moveResultLines(r, params) : undefined)

// ── Orders from a network (an ME terminal, a Logistics Pipes request pipe) ──

/** Where what is ordered arrives, in one clause. */
export function arrivalText(a: OrderArrival | undefined): string {
  if (!a) return 'where it arrives is not known'
  const at = typeof a.x === 'number' && typeof a.y === 'number' && typeof a.z === 'number' ? formatPos({ x: a.x, y: a.y, z: a.z }) : ''
  if (a.where === 'network') return "into the network's own storage (withdraw_items at a terminal takes it)"
  if (a.where === 'table') return `into the request table's own slots at ${at}`
  if (a.where === 'ground') return `on the ground at the pipe ${at}: no inventory touches it (collect_items picks it up)`
  const into = (a.into ?? []).map(formatPos)
  return into.length > 1 ? `into one of the inventories touching the pipe: ${into.join(', ')}` : `into the inventory at ${into[0] ?? at}`
}

export const orderThing = (t: { id?: string; fluid?: string; meta?: number; name?: string; count?: number }): string => {
  if (typeof t.fluid === 'string') return `${t.count ?? 0} mB of ${t.name ?? t.fluid} (fluid ${t.fluid})`
  if (typeof t.id !== 'string') return `${t.count ?? 0}× ${t.name ?? 'something that is not an item'}`
  const m: MergedItem = { id: t.id, meta: t.meta ?? 0, count: t.count ?? 0 }
  if (typeof t.name === 'string') m.name = t.name
  return formatItem(m)
}

const things = (list: OrderQuote['uses'] | undefined): string => (list ?? []).map(orderThing).join(', ')

/** A quote as lines: what the order takes from stock, what it has made on the way, and what the network lacks. */
export function quoteLines(q: OrderQuote): string[] {
  const lines: string[] = []
  if ((q.missing ?? []).length > 0) lines.push(`MISSING: ${things(q.missing)}`)
  if ((q.uses ?? []).length > 0) lines.push(`takes from stock: ${things(q.uses)}`)
  if ((q.crafts ?? []).length > 0) lines.push(`makes on the way: ${things(q.crafts)}`)
  if (typeof q.bytes === 'number') lines.push(`needs ${q.bytes} bytes of crafting storage`)
  if (q.cpus) {
    lines.push(
      q.cpus.length === 0
        ? 'the network has no crafting CPU'
        : `crafting CPUs: ${q.cpus.map((c) => `${c.name || '(unnamed)'} ${c.canTake ? 'can take it' : c.busy ? 'busy' : 'cannot take it'}`).join(', ')}`,
    )
  }
  if (q.error) lines.push(`the network says: ${q.error}`)
  return lines
}

/** The result of an order task, laid out. */
export function orderResultLines(r: Record<string, unknown>): string[] | undefined {
  const quote = r.quote as OrderQuote | undefined
  const item = r.item as { id?: string; meta?: number; name?: string; count?: number } | undefined
  if (!quote && !item) return undefined
  const lines: string[] = []
  const desk = r.desk as { kind?: string } | undefined
  const what = item ? orderThing(item) : 'the order'
  if (r.placed === true) {
    lines.push(`ORDERED ${what}${typeof r.cpu === 'string' ? ` on crafting CPU ${r.cpu}` : ''}; it arrives ${arrivalText(r.arrives as OrderArrival | undefined)}`)
    lines.push(desk?.kind === 'me_terminal' ? 'list_orders shows how far it is' : 'nothing reports when it has arrived: look where it arrives')
  } else {
    lines.push(`NOT ORDERED: ${what}${typeof r.inStock === 'number' ? ` (the network has ${r.inStock} now)` : ''}`)
  }
  if (quote) lines.push(...quoteLines(quote))
  return lines
}

/** The result of taking an order back, laid out. */
export function cancelResultLines(r: Record<string, unknown>): string[] | undefined {
  if (typeof r.cpu !== 'string') return undefined
  const was = r.was as { id?: string; meta?: number; name?: string; count?: number } | undefined
  const what = was ? orderThing(was) : 'its job'
  const left = typeof r.remaining === 'number' ? ` (${r.remaining} items were left to make)` : ''
  return [r.cancelled === true ? `STOPPED ${what} on crafting CPU ${r.cpu}${left}; what it had made stays in the network` : `NOT STOPPED: ${what} on crafting CPU ${r.cpu}`]
}

const RESULT_LAYOUTS: Record<string, Layout> = {
  order: (r) => orderResultLines(r),
  cancel_order: (r) => cancelResultLines(r),
  blueprint: (r) => (isFilled(r) ? blueprintResultLines(r) : undefined),
  collect: (r) => (isFilled(r) ? collectResultLines(r) : undefined),
  craft: (r) => (isRecord(r.item) ? craftResultLines(r) : undefined),
  // The result of a batch left running (no collect) has no products; it is "put in, the machine started" and the
  // machine's state at that moment
  process: (r, params) => (r.left === true ? processLeftLines(r, params) : Array.isArray(r.outputs) ? processResultLines(r, params) : undefined),
  place: layoutPlacing,
  fill: layoutPlacing,
  flatten: layoutArea,
  dig: layoutArea,
  clear: layoutArea,
  goto: layoutMove,
  goto_player: (r) => layoutMove(r),
  follow: (r) => layoutMove(r),
  use: (r, params) => (typeof r.used === 'string' || Array.isArray(r.gained) ? useResultLines(r, params) : undefined),
  hold: (r, params) => (typeof r.held === 'number' ? holdResultLines(r, params) : undefined),
}

/** Converts Minecraft's dayTime (0–23999, where 0 is 6 in the morning) to clock time. */
export function formatDayTime(dayTime: number): string {
  const t = ((dayTime % 24000) + 24000) % 24000
  const hour = Math.floor(t / 1000 + 6) % 24
  const minute = Math.floor(((t % 1000) * 60) / 1000)
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

export interface SnapshotFilter {
  section(key: string, line: string | undefined): string | undefined
}

const HARMFUL_EFFECT_RE = /\b(poison|wither|hunger|slowness|fatigue|weakness|blindness|nausea|confusion|bleed|radiation|pollution|frost|burn|decay|curse|stun|paraly)/i

export function formatStatus(status: BotStatus, opts: { itemLimit?: number; compact?: boolean; filter?: SnapshotFilter; line?: 'talk' | 'work' } = {}): string {
  if (!status.online) return `${status.name}: OFFLINE (not in the game world; nothing can be done until it is brought online)`
  // Tools get a line of their own and are all listed: what the model most needs to know before working is which tools
  // it has, and that must not be crowded out by a long string of odds and ends.
  const [tools, others] = partition((i: InventoryItem) => typeof i.durability === 'number')(status.inventory ?? [])
  const armor = (status.armor ?? []).filter((a): a is Item => a !== null && a !== undefined)
  const queue = status.queue ?? []
  const settings = Object.entries(status.settings ?? {})
  const compact = opts.compact === true
  const onTalk = opts.line === 'talk'
  const filter = opts.filter
  const shownEffects = (status.effects ?? []).filter((e) => !onTalk || HARMFUL_EFFECT_RE.test(e.name))
  const effects = shownEffects.map((e) => `${e.name}${e.level > 1 ? ` ${e.level}` : ''} (${e.seconds} s left)`)
  const itemOpts: FormatItemOptions = compact ? { compact: true } : {}
  const invulnerable = status.settings?.invulnerable === true
  const noHunger = status.settings?.hunger === false
  const showHealth =
    !compact ||
    !invulnerable ||
    status.threat !== undefined ||
    typeof status.health !== 'number' ||
    typeof status.maxHealth !== 'number' ||
    status.health < status.maxHealth
  const showFood = !compact || !noHunger || typeof status.food !== 'number' || status.food < 20
  const vitals = joined(', ', showHealth && `health ${status.health ?? '?'}/${status.maxHealth ?? '?'}`, showFood && `food ${status.food ?? '?'}`)
  const speedPct = typeof status.walkSpeed === 'number' ? Math.round(status.walkSpeed * 100) : undefined
  const showSpeed = speedPct !== undefined && (onTalk ? speedPct < 100 : !compact || speedPct !== 100)
  const effectsLine =
    (effects.length > 0 || showSpeed) &&
    `Effects: ${effects.join(', ') || 'none'}${showSpeed ? `; you walk at ${speedPct}% of a player's usual speed` : ''}`
  const heldLabel = compact ? (typeof (status.held as InventoryItem | undefined)?.durability === 'number' ? 'Holding (in tools)' : 'Holding (in inventory)') : 'Holding'
  const toolsLine = `Tools: ${tools.length > 0 ? formatItems(tools, 12, itemOpts) : 'none'}`
  const inventoryLine = `Inventory (${status.freeSlots ?? '?'} of 36 slots free): ${formatItems(others, opts.itemLimit ?? 40, itemOpts)}`
  const armorOpts: FormatItemOptions = compact ? { compact: true, armorThreshold: 0.2 } : {}
  const equipmentBlock = joined(
    '\n',
    armor.length > 0 && `Armor: ${formatItems(armor, 4, armorOpts)}`,
    (status.worn ?? []).map((w) => `Worn ${wornText(w)}`),
  )
  const settingsLine = settings.length > 0 ? `Settings: ${settings.map(([k, v]) => `${k}=${String(v)}`).join(', ')}` : undefined
  const minorStepAir = compact && status.flying !== true && typeof status.aboveGround === 'number' && status.aboveGround < 1.5 && (onTalk || status.task?.state === 'running')
  return joined(
    '\n',
    joined(
      ', ',
      `${status.name}: online in ${dimName(status.dim)} at block ${formatPos(status.block ?? status.pos)}`,
      vitals,
      status.inWater && 'in water',
      status.onGround === false && !minorStepAir && airText(status.aboveGround, status.motion),
      status.flying === true ? 'flying (hold_keys)' : status.canFly === true && 'able to fly (hold_keys)',
    ),
    status.threat !== undefined && threatLine(status.threat),
    effectsLine,
    !onTalk && status.held && `${heldLabel}: ${formatItem(mergeItems([status.held])[0]!, itemOpts)}`,
    !onTalk && (filter ? filter.section('tools', toolsLine) : toolsLine),
    filter ? filter.section('inventory', inventoryLine) : inventoryLine,
    filter ? filter.section('armor', equipmentBlock || undefined) : equipmentBlock,
    !onTalk && `Current task: ${status.task ? formatTask(status.task) : 'none'}`,
    !onTalk && queue.length > 0 && `Queued tasks: ${queue.map((t) => `${t.id} ${t.type}`).join(', ')}`,
    filter ? filter.section('settings', settingsLine) : settingsLine,
  )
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
  const flat = Math.round(Math.hypot(m.x, m.z) * 100) / 100
  const moving = joined(' and ', Math.abs(m.y) >= 0.005 && `${m.y > 0 ? 'up' : 'down'} ${Math.abs(m.y)}`, flat >= 0.01 && `${flat} sideways (x ${m.x}, z ${m.z})`)
  return moving ? `moving ${moving} blocks per tick` : 'not moving'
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
  const values = valuesIn(data, '')
  return joined(', ', values.slice(0, max), values.length > max && `… and ${values.length - max} more`)
}

function valuesIn(v: unknown, path: string): string[] {
  if (isRecord(v)) return Object.entries(v).flatMap(([k, x]) => valuesIn(x, path ? `${path}.${k}` : k))
  return [`${path}=${Array.isArray(v) ? `[${v.length} entr${v.length === 1 ? 'y' : 'ies'}]` : typeof v === 'string' ? JSON.stringify(v) : String(v)}`]
}

export const WORN_VALUES_SHOWN = 16

/**
 * Something worn outside the armor slots: where it is, what it is, its tanks, and the values in the data it stores
 * itself (keys are the names that mod chose, unchanged).
 */
export function wornText(w: WornItem): string {
  const name = nameOf(w)
  const values = dataValues(w.data, WORN_VALUES_SHOWN)
  return joined('; ', `on your ${w.slot}: ${name ? `"${name}" ` : ''}[${itemKey(w)}]`, tanksText(w.tanks), values && `its data: ${values}${w.dataCut === true ? ' (cut short)' : ''}`)
}

export function formatServerInfo(
  info: ServerInfo,
  botName: string,
  botDim: number | undefined,
  opts: { omitPlayers?: ReadonlySet<string>; nearbyOnly?: boolean; nearbyFrom?: Vec3; nearbyRadius?: number } = {},
): string {
  const time = joined(
    ', ',
    typeof info.dayTime === 'number' && `${formatDayTime(info.dayTime)} (${info.isDay === false ? 'night' : 'day'})`,
    info.raining !== undefined && (info.raining ? 'raining' : 'clear'),
    typeof info.tps === 'number' && info.tps < 15 && `server is lagging (TPS ${info.tps.toFixed(1)})`,
  )
  const others = (info.players ?? []).filter((p) => p.name !== botName)
  if (opts.nearbyOnly) {
    const from = opts.nearbyFrom
    const radius = opts.nearbyRadius ?? 24
    const nearby = from
      ? others.filter(
          (p) =>
            p.pos !== undefined &&
            !opts.omitPlayers?.has(p.name) &&
            (botDim === undefined || p.dim === undefined || p.dim === botDim) &&
            Math.hypot(p.pos.x - from.x, p.pos.y - from.y, p.pos.z - from.z) <= radius,
        )
      : []
    const shown = nearby.slice(0, 20).map((p) => `${p.name}${p.isBot ? ' (bot)' : ''} at ${formatPos(p.pos)}`)
    return joined('\n', time && `Game time: ${time}`, shown.length > 0 && `Players nearby: ${joined('; ', shown, nearby.length > 20 && `… ${nearby.length - 20} more`)}`)
  }
  const allOmitted = others.length > 0 && opts.omitPlayers !== undefined && others.every((p) => opts.omitPlayers!.has(p.name))
  const shown = others.slice(0, 20).map((p) => {
    const where = p.dim !== undefined && botDim !== undefined && p.dim !== botDim ? `in ${dimName(p.dim)} ` : ''
    return `${p.name}${p.isBot ? ' (bot)' : ''} ${where}at ${formatPos(p.pos)}`
  })
  return joined('\n', time && `Game time: ${time}`, !allOmitted && `Players online: ${joined('; ', shown, others.length > 20 && `… ${others.length - 20} more`) || 'none'}`)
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
  for (const place of lists.flatMap((list) => list ?? [])) {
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
  return { places: [...places.values()], dropped }
}

/** Kinds of storage whose name isn't simply the word the body uses. */
const STORE_KINDS: Record<string, string> = { deep_storage: 'bulk storage', drawer_controller: 'drawer controller', me_terminal: 'ME terminal' }

export function formatContainer(c: ContainerInfo, itemLimit: number, opts: { dataSlots?: boolean; self?: string } = {}): string {
  // Drawers (Storage Drawers) are marked: their "slots" are drawer compartments, the counts are real stock, and one
  // compartment can hold over ten thousand
  const drawers = c.kind === 'drawers' || c.kind === 'drawer_controller'
  // ME terminal (Applied Energistics): a part on one side of a cable that lists what is stored in its network and has
  // no slots
  const terminal = c.kind === 'me_terminal'
  const kind = terminal ? ` [ME terminal${c.side ? ` on the ${c.side} face` : ''}]` : c.kind === 'me_network' ? ' [ME network]' : c.kind ? ` [${STORE_KINDS[c.kind] ?? c.kind}]` : ''
  // GregTech machines: input and output slots are counted separately (the size of the whole inventory also counts
  // slots the player doesn't put things in and doesn't tell how many ingredients fit)
  const ms = c.machineSlots
  const inOut = joined(', ', typeof ms?.inputs === 'number' && `input slots ${ms.inputsUsed ?? '?'}/${ms.inputs} used`, typeof ms?.outputs === 'number' && `output slots ${ms.outputsUsed ?? '?'}/${ms.outputs} used`)
  const slots = inOut ? ` ${inOut}` : typeof ms?.slots === 'number' ? ` ${ms.slotsUsed ?? '?'}/${ms.slots} slots used` : c.slots !== undefined ? ` ${c.usedSlots ?? '?'}/${c.slots} ${drawers ? 'drawer slots' : 'slots'} used` : ''
  const head = `${formatPos(c)} ${nameOf(c, { block: true }) ?? c.id} [${c.id}]${kind}${slots}`
  const notes = joined(
    '; ',
    // A drawer controller holds nothing itself: see what it manages with list_drawers
    c.kind === 'drawer_controller' && (c.slaveOf ? `opens the drawers of the controller at ${formatPos(c.slaveOf)}; the library function list_drawers lists what they hold, given either position` : `manages ${c.drawers ?? '?'} drawer block(s); the library function list_drawers lists what they hold, given this position`),
    // Barrels, super chests: they hold one kind of thing and the count is the real stock (their slots show only the
    // output group)
    c.kind === 'deep_storage' && `holds one kind of item in bulk; real count${typeof c.capacity === 'number' ? `, room for ${c.capacity} in all` : ''}`,
    // Ender chests, linked ender tanks: several of them are the same chest
    c.shared && SHARED_NOTE,
    c.controller && `managed by the drawer controller at ${formatPos(c.controller)}`,
    turnsText(c.turns, opts.self),
    terminal && c.online !== false && !c.sameNetworkAs && `what its ME network stores${typeof c.kinds === 'number' ? `, ${c.kinds} kind(s)` : ''}; real counts${(c.items ?? []).some((it) => it.own !== undefined && it.own < (it.count ?? 1)) ? '; part of it sits in the chests, drawers, barrels or other networks its storage buses read' : ''}`,
    // A network read through an interface: its terminal isn't in this answer; take from the terminal of the network
    // that reads it
    c.kind === 'me_network' && `ME network ${c.network ?? '?'}, reached through an interface by the network of the terminal at ${formatPos(c)}; withdraw there; what that network stores itself, real counts`,
    c.dim !== undefined && `in dimension ${c.dim}, reached by an ME network across worlds`,
    c.moreNetworks && MORE_NETWORKS_NOTE,
    // An ME storage bus faces it: its contents are also visible in that network's terminal
    c.readBy && c.readBy.length > 0 && `an ME network's storage bus faces it (${c.readBy.join(', ')}), so its items also show in that network's terminals${c.outOfRange ? '; listed although out of range because a network listed here reaches it' : ''}`,
    typeof ms?.circuit === 'number' && (ms.circuit > 0 ? `programmed circuit ${ms.circuit} set (a setting of its own, not in a slot)` : 'no programmed circuit set'),
    attachedText(c.attached),
    // What the fluid tanks hold now (a machine's tanks, storage tanks, super tanks)
    tanksText(c.tanks),
  )
  const note = notes ? ` (${notes})` : ''
  // Covers on each side get a line each: those that hold things say what is in them (these aren't in its own slots)
  const covers = (c.covers ?? []).map((cover) => `\n  ${coverText(cover, Math.min(itemLimit, 12))}`).join('')
  if (c.kind === 'drawer_controller') return `${head}${note}${covers}`
  // A dark terminal shows nothing; when another terminal of the same network has already listed the contents, they
  // aren't listed again here (it isn't empty)
  if (terminal && c.online === false) return `${head}${note}: dark (its network has no power or no channel for it): nothing can be seen or taken through it`
  if (terminal && c.sameNetworkAs) return `${head}${note}: the same ME network as the terminal at ${formatPos(c.sameNetworkAs)}; its contents are listed there`
  // Kinds that aren't listed are counted together: only the first itemLimit are listed here, plus those the body
  // itself didn't give (moreKinds). How to see everything is for the calling tool to say in its result
  // One container listed whole: the stacks that carry data of their own are marked with their slots
  const listing = { dataSlots: opts.dataSlots ?? itemLimit === Number.POSITIVE_INFINITY }
  // Only the kinds a query found are here: say how many of how many, so that none found is not read as empty
  if (typeof c.matched === 'number') {
    const of = typeof c.kinds === 'number' ? `its ${c.kinds} kinds` : 'its kinds'
    return `${head}${note}: ${c.matched === 0 ? `none of ${of} match` : `${c.matched} of ${of} match: ${kindsListed(c, itemLimit, 'more that match', listing)}`}${covers}`
  }
  return `${head}${note}: ${contentsText(c, itemLimit, listing)}${covers}`
}

/**
 * Where a player stands, which way they face, what their crosshair points at and which containers are in front of
 * them (world.player). English, for the model.
 */
export function formatPlayerView(name: string, view: PlayerView): string {
  const seen = (b: NonNullable<PlayerView['lookingAt']>): string => {
    const kind = b.kind ? ` (${STORE_KINDS[b.kind] ?? b.kind})` : ''
    const auto = attachedText(b.attached)
    return `${nameOf(b, { block: true }) ?? b.id ?? 'a block'} at ${formatPos(b)}${kind}${typeof b.dist === 'number' ? `, ${b.dist.toFixed(0)} blocks from them` : ''}${auto ? `; ${auto}` : ''}`
  }
  const ahead = (view.ahead ?? []).filter((b) => !(view.lookingAt && b.x === view.lookingAt.x && b.y === view.lookingAt.y && b.z === view.lookingAt.z))
  return joined(
    '\n',
    `${name} is in ${dimName(view.dim)} at ${formatPos(view.block ?? view.pos)}${view.facing ? `, facing ${view.facing}` : ''}.`,
    view.lookingAt ? `Crosshair on: ${seen(view.lookingAt)}.` : 'Crosshair on nothing within reach of sight.',
    ahead.length > 0 && ['Containers in front of them, most directly ahead first:', ...ahead.map((b) => `- ${seen(b)}`)],
    equipmentLines(view),
  )
}

/** A stack someone holds or wears, in one phrase: what it is, the name it was given, wear, and what it does in a fight. */
export function equippedText(w: EquippedItem): string {
  const name = nameOf(w)
  const given = w.customName !== undefined && w.customName !== name ? ` named "${w.customName.replace(/§./g, '')}"` : ''
  const facts = joined(
    ', ',
    typeof w.durability === 'number' && `${percentLeft(w.durability)} durability`,
    typeof w.attackDamage === 'number' && `+${w.attackDamage} attack damage`,
    typeof w.enchantDamage === 'number' && `+${w.enchantDamage} from enchantments`,
    typeof w.armorPoints === 'number' && `${w.armorPoints} armor`,
    w.data === true && 'carries data',
    // Worn, but a bystander sees the skin there, or another piece drawn over it
    w.hidden === true ? 'hidden' : w.shownAs !== undefined && `shown as ${shownName(w.shownAs)}`,
  )
  return `${w.count > 1 ? `${w.count}× ` : ''}${itemKey({ id: w.id, meta: w.meta ?? 0 })}${name ? ` "${name}"` : ''}${given}${facts ? ` (${facts})` : ''}`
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

/** What is after the bot and what its body is doing about it, for get_status. */
function threatLine(t: BotThreat): string {
  const kinds = new Map<string, number>()
  for (const x of t.threats ?? []) kinds.set(x.kind, (kinds.get(x.kind) ?? 0) + 1)
  const them = [...kinds].map(([k, c]) => (c > 1 ? `${c}× ${k}` : k)).join(', ') + (t.more ? ` and ${t.more} more` : '')
  const doing = { fight: 'your body is fighting them', evade: 'your body is getting away from them', cornered: 'your body is cornered and fighting', wary: 'your body has not turned to them yet' }[t.state]
  const w = t.weighing
  const odds = w?.secondsToKillThem !== undefined && w.secondsToBeKilled !== undefined ? ` (it kills them in about ${w.secondsToKillThem} s, they kill you in about ${w.secondsToBeKilled} s)` : ''
  return `After you: ${them || 'something'}; ${doing}${odds}${t.task ? `; task ${t.task} waits` : ''} (combat manual)`
}

/** Whom a creature is after, where the body says: " after Alpha". */
function afterWhom(e: EntityInfo): string {
  const targets = (e.state as { targets?: unknown } | undefined)?.targets
  return typeof targets === 'string' && targets.length > 0 ? ` after ${targets}` : ''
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
      e.type === 'item' ? `dropped item ${e.item ? `${itemKey(e.item)}${quoted(e.item)}` : (e.name ?? '?')}` : `${e.type} ${e.name ?? '?'}${afterWhom(e)}`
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
  const mode = histogram.reduce((best, bar) => (bar[1] > best[1] ? bar : best), [-1, -1])
  return {
    width: scan.x2 - scan.x1 + 1,
    depth: scan.z2 - scan.z1 + 1,
    histogram,
    liquidIds: new Set((scan.liquidPalette ?? []).flatMap((idx) => scan.palette?.[idx] || [])),
    topBlocks: [...tops.entries()].sort((a, b) => b[1] - a[1]),
    minY: histogram[0]?.[0] ?? -1,
    maxY: histogram.at(-1)?.[0] ?? -1,
    modeY: mode[0],
    meanY: n > 0 ? sum / n : -1,
    empty,
  }
}

/** The most common surface blocks, each with how much of the area it covers. */
function topBlocksText(s: ScanSummary, limit: number, amount: (columns: number) => string): string {
  return s.topBlocks.slice(0, limit).map(([id, c]) => `${id}${s.liquidIds.has(id) ? ' (liquid)' : ''} ${amount(c)}`).join(', ')
}

function scanHeader(scan: ScanResult, s: ScanSummary): string[] {
  const notes = joined(
    '; ',
    scan.liquidColumns && `${scan.liquidColumns} columns have liquid on top${scan.liquidPalette ? ' (marked ~ in the grid)' : ''}`,
    scan.stats?.unloaded && `${scan.stats.unloaded} columns are in unloaded chunks (go closer and scan again)`,
    s.empty > 0 && `${s.empty} columns have no block`,
  )
  return parts(
    `Area x ${scan.x1}..${scan.x2}, z ${scan.z1}..${scan.z2} (${s.width}×${s.depth} = ${s.width * s.depth} columns). ` +
      `Height = y of the surface: the highest block or liquid that blocks a player. Leaves, plants and thin snow do not count; tree trunks do, so a tree shows up as one very tall column.`,
    s.histogram.length === 0
      ? 'No blocks found in this area (empty or not loaded).'
      : [`Heights: min ${s.minY}, max ${s.maxY}, most common ${s.modeY}, mean ${s.meanY.toFixed(1)}.`, `Height histogram (y:columns): ${s.histogram.map(([y, c]) => `${y}:${c}`).join(' ')}`],
    s.topBlocks.length > 0 && `Surface blocks (columns): ${topBlocksText(s, 8, String)}${s.topBlocks.length > 8 ? ', …' : ''}`,
    notes && `Note: ${notes}.`,
  )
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
          const heights = scan.heights.slice(zi, zi + step).flatMap((row) => row.slice(xi, xi + step)).filter((y) => typeof y === 'number' && y >= 0)
          cells.push(heights.length > 0 ? String(Math.round(heights.reduce((sum, y) => sum + y, 0) / heights.length)) : '--')
        }
        lines.push(`z=${scan.z1 + zi}: ${cells.join(' ')}`)
      }
    }
  }

  // The body only gives blocks with data near the surface (within 6 blocks below the lowest ground); those deep in
  // caves aren't included
  const tiles = scan.tileEntities ?? []
  if (tiles.length > 0) {
    lines.push(`Blocks with data near the surface (chests, machines and the like; area tasks leave them alone): ${joined(', ', tiles.slice(0, 24).map((t) => `${t.id} ${formatPos(t)}`), tiles.length > 24 && `… ${tiles.length - 24} more`)}`)
  }
  return lines.join('\n')
}

/** A one-line terrain summary for look_around. */
export function formatTerrainSummary(scan: ScanResult): string {
  const s = summarizeScan(scan)
  if (s.histogram.length === 0) return 'no terrain data'
  const tiles = scan.tileEntities?.length ?? 0
  return joined(
    '; ',
    `ground height ${s.minY}..${s.maxY} (most common ${s.modeY})`,
    s.topBlocks.length > 0 && `surface: ${topBlocksText(s, 5, (c) => `${Math.round((c * 100) / (s.width * s.depth))}%`)}`,
    scan.liquidColumns && `${scan.liquidColumns} liquid columns`,
    tiles > 0 && `${tiles} blocks with data near the surface (chests/machines)`,
  )
}

// ── Blueprints ──

/** At most this many kinds per table of a blueprint.check result are shown to the model (the body gives at most 30). */
export const BLUEPRINT_MATERIALS_SHOWN = 30
export const BLUEPRINT_KINDS_SHOWN = 15
/** The layer overview lists at most this many rows (adjacent layers with the same numbers are merged into one row). */
export const BLUEPRINT_LAYER_ROWS_SHOWN = 24
/** The body puts no limit on the list of missing materials when a task fails; at most this many are listed here. */
export const BLUEPRINT_MISSING_SHOWN = 12

/** The objects of a list in a task result or error detail. */
function recordsIn(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter(isRecord) : []
}

/** A table in a task result or error detail: keeps only objects with an id. */
function kindList(v: unknown): Record<string, unknown>[] {
  return recordsIn(v).filter((x) => typeof x.id === 'string')
}

/** Such a table in one phrase: every kind with its count. */
function kindsText(v: unknown): string {
  return kindList(v).map((k) => kindText(k.count, k)).join(', ')
}

/** The fields of a result that no line above has said: what the protocol adds later must not be dropped silently. */
function restLines(rest: Record<string, unknown>, max: number, label = 'other'): string[] {
  return isFilled(rest) ? [`${label}: ${compactJson(rest, max)}`] : []
}

/** The fields of these names that are numbers, as "name 3, name 4". */
function numbersText(result: Record<string, unknown>, keys: readonly string[]): string {
  return keys.filter((k) => typeof result[k] === 'number').map((k) => `${k} ${String(result[k])}`).join(', ')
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

/**
 * For one result: a kind as "3× id "name"" the first time it is written and "3× "name"" after that. A kind without a
 * name, and two kinds of one name, keep their ids every time.
 */
function kindsOnce(): (n: unknown, b: { id?: unknown; meta?: unknown; name?: unknown }) => string {
  const keyOfName = new Map<string, string>()
  const shared = new Set<string>()
  return (n, b) => {
    const item = { id: String(b.id), meta: count(b.meta), ...(typeof b.name === 'string' ? { name: b.name } : {}) }
    const name = nameOf(item)
    const key = itemKey(item)
    const first = name === undefined ? undefined : keyOfName.get(name)
    if (name !== undefined && first === undefined) keyOfName.set(name, key)
    else if (name !== undefined && first !== key) shared.add(name)
    return name !== undefined && first === key && !shared.has(name) ? `${count(n)}× "${name}"` : kindText(n, b)
  }
}

/** Lists at most limit entries of a table, and says how many more kinds there are and how many blocks in total. */
function capKinds<T extends object>(items: readonly T[], limit: number, line: (item: T) => string, amount: string = 'count'): string[] {
  const rest = items.slice(limit)
  return parts(items.slice(0, limit).map(line), rest.length > 0 && `… and ${rest.length} more kinds (${sum(rest.map((x) => count((x as Record<string, unknown>)[amount])))} blocks)`)
}

/** A titled table of a blueprint.check result; nothing when it is empty. */
function kindSection<T extends object>(title: string, ...table: Parameters<typeof capKinds<T>>): string[] {
  return table[0].length > 0 ? [title, ...capKinds(...table).map((l) => `- ${l}`)] : []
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
  const notes = joined(
    ', ',
    o.natural === true ? 'natural terrain' : 'not natural terrain',
    typeof o.removable === 'number' && `clear digs ${o.removable}`,
    count(o.holdsData) > 0 && `${count(o.holdsData)} of them hold data and are never dug`,
  )
  return `${kindText(o.count, o)} (${notes})`
}

export function formatBlueprintList(list: readonly BlueprintEntry[], folder: string | undefined): string {
  if (list.length === 0) {
    return (
      'There are no blueprints on the server yet. The owner can upload .schematic files' +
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
  return parts(
    "Layers with work left (done is out of that layer's blueprint blocks; layers not listed already match):",
    runs.slice(0, BLUEPRINT_LAYER_ROWS_SHOWN).map(({ from, to, row: [, cells, done, toPlace, blocked, extra] }) => `- ${to === from ? `y ${from}` : `y ${from}..${to} (each layer)`}: done ${done}/${cells}, toPlace ${toPlace}, blocked ${blocked}, extra ${extra}`),
    runs.length > BLUEPRINT_LAYER_ROWS_SHOWN && `- … ${runs.length - BLUEPRINT_LAYER_ROWS_SHOWN} more rows`,
  )
}

/**
 * Lays out a blueprint.check result as short text: the counts, materials to place, those a person has to place, what
 * is in the way or extra, and the layers that still have work to do.
 * clearGiven: whether this check was given clear (without it nothing is dug, which has to be said clearly).
 */
export function formatBlueprintCheck(c: BlueprintCheck, opts: { clearGiven: boolean }): string {
  const box = c.box
  const materials = c.materials ?? []
  const blockedBy = c.blockedBy ?? []
  const extraBlocks = c.extraBlocks ?? []
  const standing = count(c.blocked) + count(c.extra)
  // Kinds placed with one item (stairs that face different ways) share what is carried of it
  const perItem = new Map<string, { need: number; have: number }>()
  for (const m of materials) {
    const key = isRecord(m.item) && typeof m.item.id === 'string' ? itemKey({ id: m.item.id, meta: typeof m.item.meta === 'number' ? m.item.meta : 0 }) : itemKey({ id: m.id, meta: m.meta ?? 0 })
    const known = perItem.get(key) ?? { need: 0, have: count(m.have) }
    known.need += count(m.need)
    perItem.set(key, known)
  }
  const lacking = [...perItem].filter(([, v]) => v.need > v.have)
  const short = sum(lacking.map(([, v]) => v.need - v.have))
  // What would be dug and isn't natural terrain: it may have been built by someone, so it is pointed out separately
  const built = [...blockedBy, ...extraBlocks].filter((o) => o.natural !== true && count(o.removable) > 0)
  return joined(
    '\n',
    joined(
      ' ',
      `Blueprint "${c.name ?? '?'}" with its lowest corner at ${formatPos(c.origin)}.`,
      box && `Compared x ${box.x1}..${box.x2}, y ${box.y1}..${box.y2}, z ${box.z1}..${box.z2} (${box.x2 - box.x1 + 1}×${box.y2 - box.y1 + 1}×${box.z2 - box.z1 + 1}, x × y × z). Nothing was changed.`,
    ),
    count(c.unloaded) > 0 &&
      `INCOMPLETE: ${c.unloaded} cells are in chunks that are not loaded and could not be compared. Those can only be compared from near enough for the chunks to be loaded, so these numbers are not the whole picture.`,
    `Blueprint blocks in this range (cells): ${count(c.cells)}`,
    `- done: ${count(c.done)} already in place`,
    `- toPlace: ${count(c.toPlace)} empty spots you can fill`,
    `- byHand: ${count(c.byHand)} empty spots a player has to fill`,
    `- blocked: ${count(c.blocked)} spots taken by some other block`,
    `- extra: ${count(c.extra)} blocks standing where the blueprint is empty`,
    standing > 0 &&
      (opts.clearGiven
        ? `With this clear list ${count(c.willRemove)} of those ${standing} blocked/extra blocks would be dug out; the rest stay where they are.`
        : `No clear list was given, so nothing would be dug out: blocked spots are skipped and extra blocks stay.`),
    materials.length === 0 && 'Materials to place: none.',
    kindSection('Materials to place (taken from your inventory, then from the supply containers):', materials, BLUEPRINT_MATERIALS_SHOWN, materialText, 'need'),
    materials.length > 0 &&
      materials.every((m) => typeof m.have === 'number') &&
      (short > 0 ? `You are ${short} blocks short in total (${joined(', ', lacking.slice(0, 8).map(([k, v]) => `${v.need - v.have}× [${k}]`), lacking.length > 8 && '…')}); they have to come from supply containers or the owner.` : 'You carry enough of all of them.'),
    kindSection('A player has to place these (you cannot place them):', c.byHandBlocks ?? [], BLUEPRINT_KINDS_SHOWN, byHandText),
    kindSection('In the way of blueprint blocks (blockedBy):', blockedBy, BLUEPRINT_KINDS_SHOWN, obstacleText),
    kindSection('Standing where the blueprint is empty (extraBlocks):', extraBlocks, BLUEPRINT_KINDS_SHOWN, obstacleText),
    built.length > 0 &&
      `Note: this clear list would dig out blocks that are not natural terrain (${joined(', ', built.slice(0, 8).map((o) => kindText(o.removable, o)), built.length > 8 && '…')}). Someone may have built them.`,
    layerLines(c.layers ?? []),
  )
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
const BLUEPRINT_RESULT_KEYS = [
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
]

/**
 * Lays out a blueprint task's result as a few lines of short text (field names follow the protocol): how much was dug
 * and placed, what was skipped,
 * now (the world compared with the blueprint at this moment), materials still missing, those a person has to place,
 * and what is still in the way.
 */
export function blueprintResultLines(result: Record<string, unknown>): string[] {
  const table = (title: string, v: unknown, text: (k: Record<string, unknown>) => string): string | false => kindList(v).length > 0 && `${title}: ${kindList(v).map(text).join(', ')}`
  return parts(
    numbersText(result, ['removed', 'placed', 'freeSlots']),
    placedFromText(result.placedItems),
    skippedLines(result),
    cameOutLines(result),
    result.needsClimbingBlocks === true && 'needsClimbingBlocks: true (some spots were too high to reach and you carry no dirt or cobblestone to climb on)',
    terrainLines(result),
    isRecord(result.now) && `now (the world compared with the blueprint): ${numbersText(result.now, BLUEPRINT_NOW_KEYS)}`,
    table('materials still to place', result.materials, materialText),
    table('byHandBlocks (a player has to place them)', result.byHandBlocks, byHandText),
    table('blockedBy (still in the way)', result.blockedBy, obstacleText),
    table('extraBlocks (still where the blueprint is empty)', result.extraBlocks, obstacleText),
    restLines(without(result, BLUEPRINT_RESULT_KEYS), 300),
  )
}

/**
 * Which items a task that places blocks (place, fill, flatten, building from a blueprint) actually used: different
 * metas of one id are different blocks,
 * so a mix-up is visible at a glance. Empty when the body gave no placedItems.
 */
function placedFromText(placedItems: unknown): string {
  const kinds = kindsText(placedItems)
  return kinds ? `placed from: ${kinds}` : ''
}

/**
 * Cells an area task skipped: one line per reason, with how many cells and a few example coordinates. A reason can be
 * a whole sentence (for cells that need a certain facing it says what is missing)
 * and would be cut inside JSON, so each gets its own line; the reason in the examples repeats that line, so only the
 * coordinates are written.
 */
function skippedLines(result: Record<string, unknown>): string[] {
  const skipped = isRecord(result.skipped) ? result.skipped : undefined
  if (!skipped || Object.keys(skipped).length === 0) return []
  const examples = recordsIn(result.skippedExamples)
  const total = Object.values(skipped).reduce((n: number, v) => n + count(v), 0)
  return [
    `skipped ${total} cell(s), by reason:`,
    ...Object.entries(skipped).map(([reason, n]) => {
      const shown = examples.filter((e) => e.reason === reason).slice(0, SKIPPED_EXAMPLES_SHOWN).map(cellText)
      const more = count(n) > shown.length ? `; ${count(n) - shown.length} more not listed` : ''
      return `- ${String(n)}× ${reason}${shown.length > 0 ? ` (at ${shown.join(', ')}${more})` : ''}`
    }),
  ]
}

/** Cells that were placed but came out with a different facing (meta) than wanted. */
function cameOutLines(result: Record<string, unknown>): string[] {
  const n = count(result.cameOutDifferent)
  if (n === 0) return []
  const examples = recordsIn(result.cameOutExamples)
  const shown = examples.map((e) => `${cellText(e)} wanted /${String(e.want)}, came out /${String(e.got)}${typeof e.why === 'string' ? ` (${e.why})` : ''}`)
  return [`cameOutDifferent ${n} (placed, but not as the blockMeta asked): ${shown.join('; ')}${n > shown.length ? `; ${n - shown.length} more` : ''}`]
}

/** How the blocks placed against a chosen neighbour or with a chosen look turned out: what stands there now. */
function cameOutAsLines(result: Record<string, unknown>): string[] {
  const cells = Array.isArray(result.cameOutAs) ? result.cameOutAs.filter(isRecord) : []
  if (cells.length === 0) return []
  const shown = cells.map((c) => {
    const front = typeof c.front === 'string' ? `, front ${c.front}` : ''
    const joined = Array.isArray(c.connections) ? `, connected ${c.connections.length > 0 ? c.connections.join(' ') : 'nowhere'}` : ''
    return `${cellText(c)} ${String(c.block)}${front}${joined}`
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
  const rest = without(result, ['placedItems', 'skipped', 'skippedExamples', 'cameOutDifferent', 'cameOutExamples', 'cameOutAs', 'cameOutAsNotListed', ...TERRAIN_KEYS])
  return parts(compactJson(withLocalNames(trimTaskResult(rest)), 600), placedFromText(result.placedItems), skippedLines(result), cameOutLines(result), cameOutAsLines(result), terrainLines(result))
}

/**
 * Lists every pile of items that couldn't be picked up: actual positions and reasons in whole sentences must not be
 * cut by compact JSON. Terrain changes are appended by the general branch of taskLines.
 */
function collectResultLines(result: Record<string, unknown>): string[] {
  const { pickedUpStacks, disappearedTargets, remaining, ...rest } = result
  for (const [key, value] of Object.entries({ pickedUpStacks, disappearedTargets })) if (value !== undefined && typeof value !== 'number') rest[key] = value
  if (remaining !== undefined && !Array.isArray(remaining)) rest.remaining = remaining
  const head = numbersText(result, ['pickedUpStacks', 'disappearedTargets'])
  return [...(head ? [head] : []), ...remainingItemLines(remaining, 'remaining (not picked up):'), ...restLines(withLocalNames(rest) as Record<string, unknown>, 300)]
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
    return `- ${kindText(item.count, item)} at ${cellText(item)}${entity}: ${String(item.reason ?? 'reason not reported')}${capacity}${nearby}`
  })]
}

function hasTerrainLines(result: Record<string, unknown>): boolean {
  return TERRAIN_KEYS.some((k) => result[k] !== undefined)
}

/** The coordinates as the body gave them (formatPos rounds them down). */
function cellText(c: Record<string, unknown>): string {
  return `(${String(c.x)},${String(c.y)},${String(c.z)})`
}

function cellsText(v: unknown, describe: (c: Record<string, unknown>) => string = cellText): string {
  return recordsIn(v).map(describe).join(', ')
}

/** How many cells of a list the body left out. */
const notListed = (n: unknown): string => (count(n) > 0 ? `; ${count(n)} more not listed` : '')

export function terrainLines(result: Record<string, unknown>): string[] {
  const sweeps = recordsIn(result.collectionSweeps)
  const climbed = recordsIn(result.climbingBlocks)
  const standing = typeof result.climbingBlocksStanding === 'number' ? result.climbingBlocksStanding : climbed.filter((c) => c.standing === true).length
  // Each block: still there, taken down by this task itself (taken down), or gone without the task having taken it
  // down (gone)
  const state = (c: Record<string, unknown>): string => (c.standing === true ? '' : c.takenDown === true ? ' (taken down)' : ' (gone)')
  const left = cellsText(result.climbingBlocksLeft, (c) => `${cellText(c)}${typeof c.reason === 'string' ? ` (${c.reason})` : ''}`)
  const unloaded = kindsText(result.unloaded)
  return parts(
    ...(sweeps.length > 0
      ? ['completed sweep snapshots; positions, capacity and reasons are observations at those times, not a current whole-task remainder:', sweeps.flatMap(sweepLines)]
      : [
          typeof result.collectionProblem === 'string' && `drop collection: ${result.collectionProblem}`,
          remainingItemLines(result.remainingDrops, 'drops still in the work/cleanup area (not necessarily all from this task):'),
        ]),
    climbed.length > 0 &&
      `climbing blocks put down on the way: ${climbed.length + count(result.climbingBlocksNotListed)}, still standing ${standing}: ${cellsText(climbed, (c) => `${cellText(c)} ${String(c.id)}${state(c)}`)}${notListed(result.climbingBlocksNotListed)}`,
    count(result.climbingBlockDropsNotPickedUp) > 0 &&
      `climbing blocks taken down whose drops did not come back into your inventory: ${count(result.climbingBlockDropsNotPickedUp)} (they lie on the ground nearby or are gone)`,
    isListed(result.olderClimbingBlocksTakenDown) && `climbing blocks left by earlier work, taken down: ${cellsText(result.olderClimbingBlocksTakenDown, (c) => `${cellText(c)} ${String(c.id)}`)}`,
    count(result.notTakenBack) > 0 && `not taken back (out of reach from where you stopped, or under your feet): ${count(result.notTakenBack)}`,
    count(result.climbingBlocksLeftStanding) > 0 && `climbingBlocksLeftStanding ${count(result.climbingBlocksLeftStanding)}${left ? ` at ${left}` : ''}`,
    isListed(result.dugOnTheWay) && `dug out of the way: ${cellsText(result.dugOnTheWay, (c) => `${cellText(c)} ${String(c.id)}${c.meta ? `/${String(c.meta)}` : ''}`)}${notListed(result.dugOnTheWayNotListed)}`,
    unloaded && `left in the drop-off containers: ${unloaded}`,
  )
}

const isListed = (v: unknown): v is unknown[] => Array.isArray(v) && v.length > 0

/** One of the sweeps for dropped items: when and where, what it picked up and what stayed. */
function sweepLines(sweep: Record<string, unknown>, index: number): string[] {
  const time = typeof sweep.observedAt === 'number' ? new Date(sweep.observedAt).toISOString() : 'time not reported'
  const b = isRecord(sweep.bounds) ? sweep.bounds : undefined
  const bounds = b ? `; box (${b.minX},${b.minY},${b.minZ})..(${b.maxX},${b.maxY},${b.maxZ}) (maximum bounds exclusive)` : ''
  return parts(
    `sweep ${index + 1}: ${String(sweep.kind ?? 'collection')} at ${time}; dim ${String(sweep.dim ?? '?')}${bounds}`,
    typeof sweep.pickedUpStacks === 'number' && `pickedUpStacks in this sweep: ${sweep.pickedUpStacks}`,
    typeof sweep.problem === 'string' && `drop collection: ${sweep.problem}`,
    typeof sweep.disappearedTargets === 'number' && `disappearedTargets in this sweep: ${sweep.disappearedTargets}`,
    Array.isArray(sweep.remaining) && sweep.remaining.length === 0
      ? 'no items remained in this sweep box at that time'
      : remainingItemLines(sweep.remaining, 'remaining in this box at that time (not necessarily all from this task):', true),
  )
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
  return [head, ...terrainLines(result), ...restLines(without(result, ['block', 'dy', 'target', 'range', 'distance', ...TERRAIN_KEYS]), 300)]
}

/** detail of a failed blueprint task: missing is how many of each material are lacking. */
export function blueprintErrorLines(detail: Record<string, unknown>): string[] {
  const lines: string[] = []
  const { missing, supplyProblem, ...rest } = detail
  const kinds = kindList(missing)
  if (kinds.length > 0) {
    lines.push(`missing (left unplaced for want of material): ${capKinds(kinds, BLUEPRINT_MISSING_SHOWN, (m) => kindText(m.count, m)).join(', ')}`)
  } else if (missing !== undefined) {
    rest.missing = missing
  }
  if (typeof supplyProblem === 'string') lines.push(`supplyProblem: ${supplyProblem}`)
  else if (supplyProblem !== undefined) rest.supplyProblem = supplyProblem
  return [...lines, ...restLines(rest, 300, 'detail')]
}

// ── Items, recipes, stock ──

/**
 * How id/meta is written; when meta is absent (any variant will do) it says any meta, so it isn't confused with meta
 * 0.
 */
function idText(x: { id?: unknown; meta?: unknown }): string {
  return typeof x.meta === 'number' ? itemKey({ id: String(x.id), meta: x.meta }) : anyMetaKey(String(x.id))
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
    const made = (['crafting', 'machine', 'smelting'] as const).filter((way) => count(r[way]) > 0).map((way) => `${r[way]} ${way}`)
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
  const perMachine = Object.entries(r.machineRecipeCounts ?? {}).map(([name, n]) => `${name} ${n}`).join(', ')
  const shown = opts.machineFilter
    ? `${machines.length} shown for "${opts.machineFilter}".`
    : `${machines.length} of ${totalMachines} shown; give "way" (a machine name) to see the recipes of one machine.`
  return joined(
    '\n',
    `Recipes for ${what}: ${totalCrafting} crafting, ${totalMachines} machine, ${totalSmelting} smelting.`,
    crafting.length > 0 && [
      'Crafting by hand (craft_item; "recipe" is the number to pass):',
      ...crafting.flatMap(craftingRecipeLines),
      totalCrafting > crafting.length ? `(${crafting.length} of ${totalCrafting} crafting recipes shown)` : '',
    ],
    totalCrafting === 0 && 'Crafting by hand: no recipe. craft_item cannot make it.',
    machines.length > 0 && [
      'Machine recipes (process_items uses a compatible machine with the required tier; fluids must already be available or supplied through supported containers/controls, or its multiblock fluids input; see the crafting manual):',
      ...machines.map((m) => `- ${machineRecipeText(m)}`),
    ],
    perMachine && `Machine recipes per machine: ${perMachine}.${totalMachines > machines.length ? ` ${shown}` : ''}`,
    smelted.length > 0 && `Furnace: smelted from ${smelted.map((x) => kindText(x.count, x)).join(' or ')}.`,
  )
}

/** One way to craft it by hand: what it gives and on which grid, then a line per ingredient. */
function craftingRecipeLines(c: NonNullable<RecipeFindResult['crafting']>[number]): string[] {
  if (c.unreadable === true) return [`- recipe ${c.index}: its ingredients cannot be read (a mod's own kind of recipe), so craft_item cannot make it`]
  const grid = c.grid === '2x2' ? '2x2 grid (no crafting table needed)' : `${c.grid ?? '3x3'} grid (needs a crafting table or crafting station)`
  return [`- recipe ${c.index}: gives ${c.gives ?? 1}, ${grid}. Ingredients for one round:`, ...(c.ingredients ?? []).map((ing) => `  - ${ingredientText(ing)}`)]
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
  // The same kind sits in several places: its id is written at the first
  const kind = kindsOnce()
  if (containers === 0) {
    return `There is no container within ${radius} blocks of ${from.of}${looked} (only loaded chunks are searched). ${from.of === 'you' ? 'Look around where the storage is instead: give "at" (the position of a chest or drawer controller there, or where your owner stands), or go there.' : 'Check the position with your owner.'}`
  }
  return joined(
    '\n',
    `Looked into ${containers} container(s) within ${radius} blocks of ${from.of}${looked}.`,
    items.flatMap((it) => {
      // Those named with a meta get the name (those with any meta don't: it would be meta 0's name, and each place
      // below says exactly which kinds they are)
      const what = typeof it.ore === 'string' ? `any ${it.ore} (ore name)` : `${idText(it)}${typeof it.meta === 'number' ? quoted(it) : ''}`
      if (count(it.total) === 0) return `- ${what}: none in storage here`
      return parts(`- ${what}: ${it.total} in total`, (it.places ?? []).map((p) => stockPlaceLine(p, kind)), count(it.morePlaces) > 0 && `  - … and ${it.morePlaces} more place(s) holding less`)
    }),
    items.some((it) => count(it.total) !== 0 && (it.places ?? []).some((p) => p.kind === 'cover')) &&
      `A place "in the cover … on its … face" is behind the cover's own screen: withdraw_items / deposit_items take the container written after it.`,
  )
}

/** One place that holds the thing, how much is there, and how to get at it. */
function stockPlaceLine(p: StockPlace, written: (n: unknown, b: Record<string, unknown>) => string): string {
  const exact = kindList(p.items).map((k) => written(k.count, k)).join(', ')
  const amount = `${p.count}${exact ? ` (${exact})` : ''}`
  if (p.kind === 'cover') {
    // In a cover: not in the block's own slots; it can only be reached by clicking that side while sneaking to
    // open the cover's GUI
    const side = p.side ?? '?'
    return `  - ${formatPos(p)} ${nameOf({ name: p.container }) ?? 'block'}, in the cover "${nameOf({ name: p.cover }) ?? 'cover'}" on its ${side} face: ${amount} — container {x: ${p.x}, y: ${p.y}, z: ${p.z}, side: "${side}", sneak: true}`
  }
  // In an ME network: take it from that terminal; container is the terminal's position
  const kind = p.kind === 'me_terminal' ? (p.through ? ` [ME network ${p.network ?? '?'}, through this terminal]` : ' [ME network, through this terminal]') : p.kind === 'deep_storage' ? ' [bulk storage]' : p.kind ? ` [${p.kind}]` : ''
  // An ME storage bus faces it: it can also be taken from that network's terminal
  const read = `${p.moreNetworks ? ` (${MORE_NETWORKS_NOTE})` : ''}${p.dim !== undefined ? ` (in dimension ${p.dim})` : ''}${p.readBy && p.readBy.length > 0 ? ` (an ME storage bus of ${p.readBy.join(', ')} faces it: also in that network's terminals)` : ''}`
  return `  - ${formatPos(p)} ${nameOf({ name: p.container }) ?? 'container'}${kind}: ${amount}${read}`
}

/**
 * detail of a craft task that failed with no_material: missing is how many of each ingredient are lacking (in the
 * same format as ingredients in recipes).
 */
export function craftErrorLines(detail: Record<string, unknown>): string[] {
  const lines: string[] = []
  const { missing, ...rest } = detail
  const list = recordsIn(missing)
  if (list.length > 0) lines.push(`missing (not in your inventory, per ingredient): ${list.map(ingredientText).join('; ')}`)
  else if (missing !== undefined) rest.missing = missing
  return [...lines, ...restLines(rest, 300, 'detail')]
}

/** The result of a craft task: how many more of what, and how many inventory slots are free. */
export function craftResultLines(result: Record<string, unknown>): string[] {
  const { crafted, item, rounds, requestedRounds, freeSlots, ...rest } = result
  let line = `crafted ${isRecord(item) ? kindText(crafted, item) : String(crafted)}`
  if (typeof rounds === 'number' && typeof requestedRounds === 'number') line += ` (${rounds} of ${requestedRounds} round(s))`
  if (typeof freeSlots === 'number') line += `, freeSlots ${freeSlots}`
  return [[line, ...restLines(rest, 200)].join(', ')]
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
    return [
      `Entity ${button}: ${String(result.clicks ?? 0)} attempt(s), ${String(result.entityEvents ?? 0)} normal game event(s). ${String(result.note ?? 'Compare observations; an attempted click is not proof of its intended effect.')}`,
      // Preserve all observations, including drops, state and partial work on failure. No 200-character "other" cut.
      ...Object.entries(without(result, ['clicks', 'entityEvents', 'left', 'note'])).map(([key, value]) => `${key}: ${JSON.stringify(value)}`),
    ]
  }
  const { used, gained, lost, openedScreen, health, food, freeSlots, clicks, side, left, blockBefore, blockNow, dataChanged, dataChangedMore, dataMovingLeftOut, placeCell, notPlaced, lookedAt, liquid, crosshair, crosshairNone, fluidContainer, alsoInAir, looking, lookingAtNothing, faceUnseen, ...rest } = result
  const item = isRecord(params?.item) ? params.item : undefined
  // Without a given meta, don't look the name up by id + meta (that would give meta 0's name): only match the
  // server's name under this id
  const what = nameOf({ id: item?.id, meta: item?.meta, name: used }, { block: typeof item?.meta !== 'number' }) ?? (typeof item?.id === 'string' ? idText(item) : 'the item')
  const got = kindList(gained)
  const gone = kindList(lost)
  // When a block was clicked with an empty hand there is no "what was used"; when a block was clicked, state how many
  // clicks and on which side
  const button = left === true ? 'left-clicked' : 'right-clicked'
  const told = [clicks === 0 ? `no click was made${params?.left === true ? ' (left click requested)' : ''}` : item === undefined && params?.on !== undefined ? `${button} with an empty hand` : left === true ? `left-clicked holding "${what}"` : `used "${what}"`]
  // A missing result flag says nothing about server version, especially when preparation failed before clicking.
  if (params?.left === true && left !== true && clicks !== 0) told.push(left === false ? 'the body reported a RIGHT click although a left click was requested' : 'the body did not report which mouse button was used')
  if (typeof clicks === 'number' && (clicks !== 1 || typeof side === 'string')) told.push(`${clicks} click(s)${typeof side === 'string' ? ` on the ${side} face` : ''}`)
  // No place was found from which that side is visible: the click got there through what is in front, and what the
  // item does along the line of sight hit the thing in the way
  if (faceUnseen === true) told.push('you found nowhere to stand with that face in sight, so you clicked it from within reach through what is in front of it (the server takes such a click; what an item does along your look, such as a bucket pouring, meets what is in front)')
  // What the clicked block was before the click and is now: that it changed or was taken shows here
  const block = (v: unknown): string => {
    const m = typeof v === 'string' ? /^(.+)\/(\d+)$/.exec(v) : null
    if (!m) return String(v)
    const name = nameOf({ id: m[1], meta: Number(m[2]) }, { block: true })
    return `${name ? `${name} ` : ''}[${m[1]}/${m[2]}]`
  }
  const hitText = (h: Record<string, unknown>): string => `${block(h.block)} at ${cellText(h)}, its ${String(h.side)} face`
  // Aimed at a liquid: no click can target a liquid, and a player looks at it and right-clicks; the crosshair lands
  // on the solid block behind or below it (or on nothing within reach)
  if (typeof lookedAt === 'string') {
    const l = isRecord(liquid) ? liquid : {}
    const what = typeof l.name === 'string' ? l.name : 'liquid'
    const kind = l.source === false ? 'flowing, not a source block: buckets and cells take only source blocks (meta 0)' : 'a source block'
    told.push(`you looked at the ${lookedAt} face of the ${what} (${kind}) and right-clicked, as a player does (no click is aimed at a liquid)`)
    if (isRecord(crosshair)) told.push(`the click went to the block under the crosshair, ${hitText(crosshair)}`)
    else if (crosshairNone === true) told.push('nothing solid was under the crosshair within reach, so the item was only used in the air')
  }
  // When clicking a block did nothing, a player's game uses the held item once more along the line of sight (filling
  // a bucket, emptying it and eating are this use)
  if (typeof alsoInAir === 'number' && alsoInAir > 0) {
    const met = isRecord(looking) ? `its look met ${hitText(looking)}` : lookingAtNothing === true ? 'its look met nothing within reach' : ''
    const after = crosshairNone === true ? 'the item was used in the air' : 'the click on the block came to nothing, so the item was also used in the air along your look, as a player\'s game does'
    told.push(`${after} (${alsoInAir} time(s))${met ? `; ${met}` : ''}`)
  }
  const blockChanged = typeof blockBefore === 'string' && typeof blockNow === 'string' && blockBefore !== blockNow
  if (blockChanged) told.push(`the block there was ${block(blockBefore)}, now ${block(blockNow)}`)
  else if (typeof blockBefore === 'string' && typeof blockNow === 'string') told.push(`the block there is still ${block(blockNow)}`)
  // The held block goes into the cell outside the clicked side (or into the clicked cell itself when that is
  // something that gives way, such as grass or thin snow): what that cell was before the click and is now
  let placeChanged = false
  if (isRecord(placeCell) && typeof placeCell.before === 'string' && typeof placeCell.now === 'string') {
    const at = cellText(placeCell)
    placeChanged = placeCell.before !== placeCell.now
    const where = placeCell.clicked === true ? `the clicked block gives way, so a block from the hand goes into its own cell ${at}` : `the cell on that face, ${at}, where a block from the hand goes,`
    told.push(placeChanged ? `${where} was ${block(placeCell.before)}, now ${block(placeCell.now)}` : `${where} is still ${block(placeCell.now)}`)
  }
  if (typeof notPlaced === 'string') told.push(`the block in your hand did not go in: ${notPlaced}`)
  // Which values of the data the clicked block stores itself (facing, covers, settings) changed; the body has already
  // removed those that were changing on their own before the click (progress, charge)
  const dataMoved = Array.isArray(dataChanged) && dataChanged.length > 0
  if (Array.isArray(dataChanged)) {
    const changes = dataChanged.filter(isRecord).map((c) => `${String(c.key)} ${c.was === undefined ? '(none)' : String(c.was)} → ${c.now === undefined ? '(gone)' : String(c.now)}`)
    const more = typeof dataChangedMore === 'number' && dataChangedMore > 0 ? `, and ${dataChangedMore} more` : ''
    const moving = typeof dataMovingLeftOut === 'number' && dataMovingLeftOut > 0 ? ` (${dataMovingLeftOut} value(s) that were already changing by themselves are left out)` : ''
    told.push(changes.length > 0 ? `its saved data changed: ${changes.join(', ')}${more}${moving}` : `its saved data did not change${moving}`)
  }
  told.push(`gained: ${kindsText(got) || 'nothing'}`, `lost: ${kindsText(gone) || 'nothing'}`)
  // Used on a liquid and the inventory didn't change: say truthfully what this item looks like filled with this
  // liquid in the game's fluid registry (an empty bucket filled with water is a water bucket)
  if (got.length === 0 && gone.length === 0 && isRecord(fluidContainer)) {
    const filled = isRecord(fluidContainer.filledIs) ? fluidContainer.filledIs : undefined
    if (filled) told.push(`the fluid registry lists ${kindText(1, filled)} as its filled form; that registry does not say which player action fills it; nothing was taken this time`)
    else if (fluidContainer.holdsFluidItself === true) told.push('this item keeps fluid in itself, yet nothing was taken this time')
    else told.push("the fluid registry lists no filled form for this item and liquid; its own click behavior may differ")
    if (fluidContainer.worldFill === 'block_click') told.push('this item fills from the world during a block click, not use in air: look through the liquid source at a solid block within reach (for example a shallow bottom or bank)')
  }
  if (openedScreen === true) told.push('it opened a screen, which was closed again: open_screen with the same item, at (the clicked block), side/hit and sneak opens it for click_slot / use_control; bag opens an item by using it in air only')
  else if (got.length === 0 && gone.length === 0) told.push(blockChanged || dataMoved || placeChanged ? 'nothing changed in your inventory' : 'nothing visible changed in your inventory')
  for (const [key, value] of Object.entries({ health, food, freeSlots })) if (typeof value === 'number') told.push(`${key} ${value}`)
  return [[...told, ...restLines(rest, 200)].join('; ')]
}

/** A sign's four lines as one quoted text, lines parted by " / "; undefined when they are not there to read. */
export function signText(lines: unknown): string | undefined {
  if (!Array.isArray(lines)) return undefined
  const kept = lines.map((line) => String(line))
  while (kept.length > 0 && kept[kept.length - 1] === '') kept.pop()
  return kept.length === 0 ? '(nothing)' : `"${kept.join(' / ')}"`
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
  const toward = isRecord(params?.toward) ? params.toward : undefined
  const keys = joined(' + ', params?.jump === true && 'jump', params?.sneak === true && 'sneak', params?.sprint === true && 'sprint', params?.jumpAtEdge === true && 'jump where the floor ends', toward && `forward toward (${String(toward.x)}, ${String(toward.z)})`)
  const held = typeof result.held === 'number' ? result.held : 0
  const why = typeof result.stopped === 'string' ? (HOLD_STOPS[result.stopped] ?? result.stopped) : undefined
  const at = isRecord(result.pos) ? exactPos(result.pos as unknown as Vec3) : '(?)'
  const motion = isRecord(result.motion) ? (result.motion as unknown as Vec3) : undefined
  const above = typeof result.aboveGround === 'number' ? result.aboveGround : undefined
  const pushing = isRecord(result.pushing) ? `, pressed against ${String(result.pushing.id)} at ${formatPos(result.pushing as unknown as Vec3)}` : ''
  const head = isRecord(result.headAgainst) ? `, head against ${String(result.headAgainst.id)} at ${formatPos(result.headAgainst as unknown as Vec3)}` : ''
  const edge = result.atEdge === true ? ', stopped where the floor ends ahead (the game keeps a sneaking player from stepping off)' : ''
  const track = recordsIn(result.track)
  const step = Math.max(1, Math.ceil(track.length / HOLD_TRACK_SHOWN))
  const shown = track.filter((_, n) => n % step === 0 || n === track.length - 1)
  const tanks = recordsIn(result.tanks)
  return parts(
    `held ${keys || 'no key'} for ${held / 20} s (${held} ticks)${why ? `, let go because ${why}` : ''}${typeof result.distance === 'number' ? ` (${result.distance} blocks from it now)` : ''}`,
    `now at ${at}: ${result.onGround === true ? `on the ground${motion ? `, ${motionText(motion)}` : ''}` : airText(above, motion)}${pushing}${head}${edge}`,
    flightLine(result, params?.fly),
    isRecord(result.from) && `started at ${exactPos(result.from as unknown as Vec3)}; lowest y ${String(result.lowest)}, highest y ${String(result.highest)}`,
    track.length > 1 && `on the way: ${shown.map((p) => `${Number(p.t) / 20}s ${exactPos(p as unknown as Vec3)}${typeof p.above === 'number' ? ` ${p.above} up` : ''}`).join('; ')}`,
    tanks.length > 0 && `tanks of what you wear: ${tanks.map((t) => `${tankText(t as Tank)}${typeof t.was === 'number' ? ` (was ${t.was})` : ''}`).join('; ')}`,
  )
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

interface QuestFilter {
  query?: string
  line?: string
  state?: string
  player?: string
}

/** What a search of the quest book was narrowed to, and whose progress it shows. */
export function questFilterText(asked: QuestFilter): string {
  const filters = joined('; ', asked.state && `state ${asked.state}`, asked.line && `chapter contains "${asked.line}"`, asked.query && `words "${asked.query}"`)
  return `${filters ? ` (${filters})` : ''}${asked.player ? ` for ${asked.player}` : ''}`
}

/** Search results: id, title, chapter, state. */
export function formatQuestSearch(
  res: { quests?: QuestHit[]; total?: number },
  asked: QuestFilter,
): string {
  const quests = res.quests ?? []
  const what = questFilterText(asked)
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
  const state = q.state ?? ''
  const meaning = QUEST_STATES[state] ?? (/unclaimed/.test(state) ? ' (done; the reward has not been collected)' : '')
  const description = (q.description ?? '').replace(/\s+/g, ' ').trim()
  const requires = q.requires ?? []
  const tasks = q.tasks ?? []
  const rewards = q.rewards ?? []
  const pressable = (button: boolean | undefined): string => (button === true ? 'can be pressed' : 'is greyed out')
  return joined(
    '\n',
    `Quest ${q.id} "${q.name}"${q.line ? `, chapter "${q.line}"` : ''}.${state ? ` State${player ? ` for ${player}` : ''}: ${state}${meaning}.` : ''}`,
    description && `Description: ${description}`,
    requires.length > 0 && ['Requires these quests to be complete first:', ...requires.map((r) => `- ${r.id} "${r.name}"${r.complete === undefined ? '' : r.complete ? ': done' : ': NOT done'}`)],
    q.buttons && player !== undefined && `The quest's buttons in ${player}'s quest book now: Detect/Submit ${pressable(q.buttons.submit)}, Claim ${pressable(q.buttons.claim)}.`,
    tasks.length > 0 ? 'Tasks (what the quest asks for):' : 'Tasks: none listed.',
    tasks.map(questTaskLine),
    rewards.length > 0 && ['Rewards:', ...rewards.map(questRewardLine)],
  )
}

/** What a quest's state means, where the word alone doesn't say it. */
const QUEST_STATES: Record<string, string> = { locked: ' (a required quest is not complete yet)', available: ' (unlocked, not complete yet)' }

function questTaskLine(t: NonNullable<QuestDetail['tasks']>[number], index: number): string {
  const facts = joined(
    ', ',
    t.type,
    t.complete !== undefined && (t.complete ? 'done' : 'not done'),
    t.optional === true && 'optional',
    Array.isArray(t.progress) ? `so far ${t.progress.join(', ')}` : typeof t.progress === 'number' && `so far ${t.progress}`,
    t.consumed !== undefined && (t.consumed ? 'the items are taken when handed in' : 'the items are kept'),
  )
  const wants = joined(
    ', ',
    (t.items ?? []).map(questItemText),
    (t.fluids ?? []).map((f) => `${f.mb} mB ${f.fluid}`),
    typeof t.target === 'string' && `kill ${t.count ?? 1}× ${t.target}`,
    t.location && `be at ${formatPos(t.location)}${t.location.dim !== undefined ? ` in ${dimName(t.location.dim)}` : ''}`,
  )
  return `- task ${index + 1}: ${facts}: ${wants || '(nothing more is recorded about it)'}`
}

function questRewardLine(r: NonNullable<QuestDetail['rewards']>[number], index: number): string {
  const items = (r.items ?? []).map(questItemText)
  const picked = typeof r.chosen === 'number' && r.chosen >= 0 && r.chosen < items.length ? `; chosen now: option ${r.chosen + 1}` : ''
  const listed = r.type === 'choice' ? ` (the player picks one): ${items.map((text, n) => `option ${n + 1}: ${text}`).join(', ')}${picked}` : items.length > 0 ? `: ${items.join(', ')}` : ''
  return `- reward ${index + 1}: ${r.type}${listed}`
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
  const multiblock = m.kind === 'multiblock'
  // Which kind of recipe it runs: the name of that page in the recipe book (find_recipes' way is exactly that), or
  // the body's English when there is no recipe book
  const way = typeof m.recipeKey === 'string' ? wayName?.(m.recipeKey) : undefined
  // Steam machines don't use power: 0 EU doesn't mean "no power" (the body can't read whether it has steam)
  const steam = m.steam === true || /\bSteam\b/.test(typeof m.name === 'string' ? m.name : '')
  const done = count(m.maxProgress) > 0 ? ` (${Math.round((Math.max(0, count(m.progress)) * 100) / count(m.maxProgress))}% of the current item done)` : ''
  const shutdown = typeof m.shutdownReason === 'string' && m.shutdownReason.length > 0 ? m.shutdownReason : undefined
  const idleNote =
    typeof m.idleReason === 'string' && m.idleReason.length > 0 && !(m.switchedOff === true && m.idleReason === shutdown)
      ? m.idleReason
      : undefined
  return joined(
    ', ',
    multiblock && (m.formed === false ? 'multiblock, STRUCTURE NOT COMPLETE (cannot be used)' : 'multiblock, formed'),
    way !== undefined ? `runs "${way}" recipes` : typeof m.recipes === 'string' && `runs ${m.recipes} recipes`,
    typeof m.tier === 'string' && `tier ${m.tier}${multiblock && typeof m.inputVoltage === 'number' ? ` (${m.inputVoltage} V)` : ''}`,
    typeof m.heat === 'number' && `coil heat ${m.heat} K`,
    typeof m.inputSlots === 'number' && `${m.inputSlots} input slot(s)${typeof m.outputSlots === 'number' ? `, ${m.outputSlots} output slot(s)` : ''}`,
    typeof m.circuit === 'number' && `programmed circuit ${m.circuit} set${typeof m.inputSlots === 'number' ? ' (a setting of its own, not in an input slot)' : ''}`,
    steam
      ? typeof m.storedSteam === 'number'
        ? m.storedSteam > 0
          ? `steam-powered (${m.storedSteam} mB steam stored)`
          : 'steam-powered, NO STEAM (0 mB stored)'
        : 'steam-powered (whether it has steam cannot be read)'
      : typeof m.storedEU === 'number' && (m.storedEU > 0 ? `has power (${m.storedEU} EU stored)` : 'NO POWER (0 EU stored)'),
    m.powerfail === true && 'POWERFAIL (lost power or steam mid-run)',
    m.ventBlocked === true && `STEAM VENT BLOCKED${typeof m.ventSide === 'string' ? ` (${m.ventSide} face)` : ''}`,
    m.switchedOff === true && (shutdown !== undefined ? `SWITCHED OFF (${shutdown})` : 'SWITCHED OFF'),
    autoOutputText(isRecord(m.autoOutput) ? (m.autoOutput as AutoOutput) : undefined),
    m.active === true && `BUSY${done}${typeof m.currentEUt === 'number' ? `; current recipe ${m.maxProgress} ticks, ${m.currentEUt} EU/t (read from machine)` : ''}`,
    m.active === false && (idleNote !== undefined ? `idle (it says: ${idleNote})` : 'idle'),
  )
}

/**
 * A single-block machine's own auto output (the two switches in its GUI): when on, what it makes doesn't stay in its
 * output slots but is pushed from the output side into the adjacent block.
 * Measured: with a compressor's output side facing down onto an input bus, every steel block it made went into the
 * bus.
 */
export function autoOutputText(a: AutoOutput | undefined, configurationOnly = false): string {
  const what = joined(' and ', a?.items === true && 'items', a?.fluids === true && 'fluids')
  if (!a || !what) return ''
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

/** For how long, in game ticks, as people read it; '' when not known. */
const forTicks = (ticks: unknown): string => (typeof ticks === 'number' && ticks >= 0 ? `, ${ticksText(ticks)}` : '')

/**
 * Who uses a block with a screen and who waits for it (the body keeps the turns, for every bot and player), in one
 * phrase; '' when nobody does. self: the reading bot's own name, written as "you".
 */
export function turnsText(t: BlockTurns | undefined, self?: string): string {
  if (!t) return ''
  const who = (name: string): string => (name === self ? 'you' : name)
  const h = t.holder
  const how = h?.how === 'batch' ? 'a batch left inside, until its products are out' : h?.how === 'screen' ? 'its screen is open' : 'a task is working there'
  const holder = h?.bot !== undefined ? `IN USE by ${who(h.bot)} (${how}${forTicks(h.ticks)})` : h?.player !== undefined ? `IN USE by the player ${h.player} (its screen is open${forTicks(h.ticks)})` : ''
  const players = t.players ?? []
  const waiting = (t.waiting ?? []).map((w) => who(w.bot))
  return joined(
    '; ',
    holder,
    players.length > 0 && `${players.join(', ')} (${players.length === 1 ? 'a player' : 'players'}) also ${players.length === 1 ? 'has' : 'have'} its screen open`,
    waiting.length > 0 && `waiting for it, next first: ${waiting.join(', ')}`,
    t.lapsed && `it still holds products of ${who(t.lapsed.bot)}, whose claim lapsed${typeof t.lapsed.ticks === 'number' ? ` ${ticksText(t.lapsed.ticks)} ago` : ''} because they sat untouched`,
  )
}

/** What feeds a block by itself, one phrase each: a machine that is fed is part of someone's line. */
export function feedsText(feeds: readonly Feed[] | undefined): string {
  if (!feeds || feeds.length === 0) return ''
  const one = (f: Feed): string => {
    const into = f.into ? ` of the ${f.into.kind ?? 'port'} at ${formatPos(f.into)}` : ''
    const where = `on the ${f.face ?? '?'} face${into}`
    return f.cover === true
      ? `the cover ${f.name ?? f.id ?? '?'} ${where} (set to: ${f.setting ?? '?'})`
      : `${f.name ?? f.kind ?? 'a pipe'}${typeof f.x === 'number' && typeof f.y === 'number' && typeof f.z === 'number' ? ` at ${formatPos({ x: f.x, y: f.y, z: f.z })}` : ''} ${where} (${joined(', ', f.kind, f.setting)})`
  }
  return `FED BY ITSELF: ${feeds.map(one).join('; ')}`
}

/** A bus or hatch of a multiblock machine. */
function hatchLine(h: MachineHatch): string {
  const passes = (h.passesTo ?? []).map((p) => `${nameOf(p, { block: true }) ?? 'container'} at ${formatPos(p)}`)
  return `    ${joined(
    ', ',
    `${h.kind ?? 'hatch'} ${formatPos(h)}`,
    h.slots !== undefined && `${h.usedSlots ?? '?'}/${h.slots} slots used`,
    typeof h.circuit === 'number' && `circuit ${h.circuit}`,
    h.capacity !== undefined && (h.fluid ? `${h.amount ?? 0}/${h.capacity} mB ${fluidName(h.fluid, h.fluidName)} [fluid ${h.fluid}]` : `empty (${h.capacity} mB)`),
    passes.length > 0 && `keeps nothing: pushes into ${passes.join(', ')}`,
    attachedText(h.attached),
  )}`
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
  return parts(
    `${others.length} other machine(s) within ${Math.min(radius, 32)} blocks (other mods' machines, furnaces, recognised from the recipe book; their state cannot be read, process_items can try them):`,
    others.slice(0, 30).flatMap((o) => {
      const auto = attachedText(o.attached)
      const page = guide?.(o)
      return parts(
        `- ${formatPos(o)} "${nameOf(o.item) ?? nameOf(o, { block: true }) ?? o.name ?? o.id}": runs ${o.wayNames.slice(0, 4).map((w) => `"${w}"`).join(', ')}${o.wayNames.length > 4 ? ` and ${o.wayNames.length - 4} more kinds of` : ''} recipes${auto ? `; ${auto}` : ''}`,
        page !== undefined && `    ${page}`,
      )
    }),
    others.length > 30 && `- … and ${others.length - 30} more`,
  )
}

export function formatMachines(
  res: { machines?: MachineInfo[]; total?: number },
  asked: { radius: number; name?: string; wayName?: WayName; of?: string; hint?: string; others?: readonly OtherMachineLine[]; guide?: GuideLine; self?: string },
): string {
  const of = asked.of ?? 'you'
  const machines = res.machines ?? []
  const filter = asked.name ? ` whose name or recipe type contains "${asked.name}"` : ''
  const others = otherMachineLines(asked.others ?? [], asked.radius, asked.guide)
  if (machines.length === 0) {
    const none =
      `No GregTech machine${filter} within ${asked.radius} blocks of ${of} (only loaded chunks are searched). ` +
      (asked.name ? 'Look again without "query" to see every machine here. ' : '')
    if (others.length > 0) return `${none.trim()}\n${others.join('\n')}`
    return `${none}Any block with a screen can still be used as a machine: give its position to process_items, or open it with open_screen.${asked.hint ?? ''}`
  }
  const total = Math.max(count(res.total), machines.length)
  const lines = machines.flatMap((m) => {
    const tanks = tanksText(m.tanks)
    const page = asked.guide?.(m)
    // Which recipe it is working on (or stuck at): the fluids in its inputs and the circuit number set are all here,
    // and looking them up leads to exactly that one
    const way = typeof m.recipeKey === 'string' ? asked.wayName?.(m.recipeKey) : undefined
    const input = (m.inputHatches ?? []).find((h) => h.fluid !== undefined && (h.amount ?? 0) > 0)
    // Programmed circuit: set on the machine for a single block, on the input bus for a multiblock
    const circuit = typeof m.circuit === 'number' ? m.circuit : (m.inputBuses ?? []).find((b) => typeof b.circuit === 'number')?.circuit
    return parts(
      `- ${formatPos(m)}${quoted(m) || ' machine'}: ${machineStateText(m, asked.wayName)}${typeof m.dist === 'number' ? `, ${Math.round(m.dist)} blocks away` : ''}`,
      [m.inputBuses, m.inputHatches, m.outputBuses, m.outputHatches].flatMap((hatches) => (hatches ?? []).map(hatchLine)),
      turnsText(m.turns, asked.self) && `    ${turnsText(m.turns, asked.self)}`,
      // Its own fluid tanks and the covers on its sides
      tanks && `    ${tanks}`,
      (m.covers ?? []).map((cover) => `    ${coverText(cover)}`),
      page !== undefined && `    ${page}`,
      way !== undefined && input?.fluid !== undefined && `    the recipe it is on, with all it takes and gives: find_recipes {query: "${input.fluid}", uses: true, way: "${way}"${circuit !== undefined ? `, circuit: ${circuit}` : ''}}`,
    )
  })
  const more = total > machines.length ? ` (${total} in range, the nearest ${machines.length} shown: give "query" or a smaller radius to see the others)` : ''
  return joined(
    '\n',
    `${machines.length} GregTech machine(s)${filter} within ${asked.radius} blocks of ${of}${more}, nearest first. ` +
      `A machine can run a recipe of its kind when its tier covers it, it has power and is idle; one in use is waited for in turn:`,
    lines,
    others,
    machines.some(holdsCoverItems) && COVER_NOTE,
  )
}

/** detail of a failed process task: the state of that machine, plus the most likely reason judging by it. */
export function processErrorLines(detail: Record<string, unknown>): string[] {
  const where = typeof detail.x === 'number' ? ` at ${formatPos(detail as { x: number; y: number; z: number })}` : ''
  // An idle snapshot can follow a completed, auto-output recipe. It is not a diagnosis of recipe failure.
  // What it was busy with is in the message; the detail's own copy is for programs
  return [`machine${quoted(detail)}${where}: ${machineStateText(without(detail, ['busy']))}${detail.switchedOff === true ? '. It is currently switched off' : ''}`]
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
 * The result of a process task without collect: the ingredients are in, the machine has started and the task is over,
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
  const expect = recordsIn(params?.expect)
  const same = (e: Record<string, unknown>, m: Record<string, unknown>): boolean => e.id === m.id && (typeof e.meta !== 'number' || e.meta === m.meta)
  const other = expect.length > 0 && !expect.some((e) => list.some((m) => same(e, m)))
  return `when it started it set out to make ${kindsText(list)}${other ? `: NOT what this batch was for (${kindsText(expect)}). Something else was in the machine (a pipe or cover feeding it), or it ran with the circuit it had` : ''}`
}

/** What a machine was busy with when it was loaded all the same (override): the body's own words for each. */
function busyFoundText(busy: unknown): string {
  const found = recordsIn(busy).map((b) => (typeof b.text === 'string' ? b.text : compactJson(b, 200)))
  return found.length > 0 ? `Loaded with override although the machine was busy with something else: ${found.join('; ')}` : ''
}

/** Whose products were still in the machine when the turn came, their claim having lapsed. */
function lapsedText(lapsed: unknown): string {
  return isRecord(lapsed) && typeof lapsed.bot === 'string' ? `When your turn came the machine still held products of ${lapsed.bot}, whose claim had lapsed: they are not yours` : ''
}

export function processLeftLines(result: Record<string, unknown>, params: Record<string, unknown> | undefined): string[] {
  const { put, cellsPoured, left: _left, note: _note, machine, circuit, freeSlots, making, notPut, inputSlots, busy, lapsed, ...rest } = result
  const batch = isRecord(params?.recipe) ? params.recipe : {}
  const rounds = typeof batch.rounds === 'number' && batch.rounds >= 1 ? batch.rounds : undefined
  const at = isRecord(params?.machine) && typeof params.machine.x === 'number' ? formatPos(params.machine as { x: number; y: number; z: number }) : undefined
  const started = isRecord(machine)
  const max = started ? count(machine.maxProgress) : 0
  const done = started ? Math.min(max, count(machine.progress)) : 0
  // Don't mention it when the circuit didn't change (the recipe needs none and the machine had none)
  const circuitText = (n: number): string => (n === 0 ? '0 (none)' : String(n))
  const changed = isRecord(circuit) && typeof circuit.now === 'number' && circuit.now !== count(circuit.was) ? { now: circuitText(circuit.now), was: circuitText(count(circuit.was)), setBack: circuit.setBack === true } : undefined
  const told = joined(
    '. ',
    `put ${count(put)} item(s) into the machine${count(cellsPoured) > 0 ? `, poured ${count(cellsPoured)} cell(s) into it` : ''}${notPutText(notPut, inputSlots)}; ${
      started ? 'it started, and the task ended there without waiting for it' : 'the task ended there without waiting, and whether this machine started cannot be read (it is not a machine the body knows)'
    }`,
    max > 0 &&
      `On this machine a round takes ${ticksText(max)}; the one running has about ${ticksText(max - done)} left${rounds === undefined ? ' (how many rounds these inputs make is not known here)' : rounds > 1 ? `, all ${rounds} rounds about ${ticksText(rounds * max - done)} from now` : ''}`,
    !started && typeof batch.ticks === 'number' && batch.ticks > 0 && `By the recipe book a round takes ${ticksText(batch.ticks)}${rounds !== undefined && rounds > 1 ? `, ${rounds} rounds ${ticksText(rounds * batch.ticks)}` : ''}`,
    joined(
      '; ',
      `Nothing reports when it finishes (find_machines shows whether it is still busy; set_reminder can wake you). Products and what is not used up (a mold) stay in the machine: withdraw_items with ${at ? `container ${at}` : 'the machine as the container'} takes the products (a multiblock: from its output bus), and with fromInputs: true what sits in its input slots`,
      makingText(making, params),
    ),
    // The turn: the body keeps the machine for this bot until the products are out
    'The machine stays yours until its products are out: taken by you, or gone by themselves (auto-output, a pipe). Products left untouched long after it finishes lapse that, and the next in line gets the machine',
    // Set back by this bot itself, when it is at the machine again to take things out and the batch is done; a
    // message comes then, whether or not it could be set back
    changed &&
      `Programmed circuit: now ${changed.now}, it was ${changed.was}; it stays ${changed.now} ${changed.setBack
        ? `for the rounds still to come, and is set back to ${changed.was} when you are next at this machine to take things out (withdraw_items, process_items with collect) and the batch is done; you are told then. It stays ${changed.now} if you never collect here`
        : 'until someone sets it again'}`,
    busyFoundText(busy),
    lapsedText(lapsed),
  )
  return [joined('; ', told, typeof freeSlots === 'number' && `freeSlots ${freeSlots}`, restLines(rest, 200))]
}

/**
 * A container the products were delivered to (an entry of elsewhere in a process result): how many, which container,
 * and on which side of the machine (of the output bus for a multiblock) it is.
 */
function elsewhereText(p: Record<string, unknown>): string {
  const where = typeof p.x === 'number' ? ` at ${formatPos(p as { x: number; y: number; z: number })}` : ''
  const bus = isRecord(p.bus) && typeof p.bus.x === 'number' ? ` of the output bus at ${formatPos(p.bus as { x: number; y: number; z: number })}` : ''
  const against = typeof p.side === 'string' ? `, against the ${p.side} face${bus || ' of the machine'}` : bus ? `, reached from the output bus at ${formatPos(p.bus as { x: number; y: number; z: number })} through a hopper` : ', reached from the machine through a hopper'
  return `${kindsText(p.items)} in${quoted(p, { block: true }) || ' a container'}${where}${against}`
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
  return ` — NOT everything went in: ${parts.join('; ')}. Its input slots then held ${kindsText(inputSlots) || 'nothing that could be read'}`
}

// Old bodies recorded only positive inventory deltas since loading. Do not attribute those to output-slot clicks.
function otherNetGains(outputs: unknown, returns: unknown): Record<string, unknown>[] {
  return kindList(outputs).map(o => {
    const back = kindList(returns).filter(r => r.id === o.id && count(r.meta) === count(o.meta)).reduce((n, r) => n + count(r.count), 0)
    return { ...o, count: count(o.count) - back }
  }).filter(o => o.count > 0)
}

function processFluidFacts(fluids: unknown, changes: unknown, made: unknown, taken?: unknown): string[] {
  const products = recordsIn(made), stockChanges = recordsIn(changes)
  // What went into carried containers left the tank by the task's own hand: it is accounted for
  const takenOf = (fluid: unknown): number => recordsIn(taken).filter((t) => t.fluid === fluid).reduce((n, t) => n + count(t.amount), 0)
  const stock = (f: Record<string, unknown>): string => {
    const hatch = typeof f.x === 'number'
    const t = tankText({ fluid: typeof f.fluid === 'string' ? f.fluid : undefined, name: typeof f.fluidName === 'string' ? f.fluidName : typeof f.name === 'string' && !hatch ? f.name : undefined, amount: count(f.amount), capacity: typeof f.capacity === 'number' ? f.capacity : undefined } as Tank)
    return hatch ? `${String(f.kind ?? 'hatch')} ${formatPos(f as { x: number; y: number; z: number })}: ${f.unreadable ? 'unreadable' : t}` : t
  }
  return parts(
    products.length > 0 && `fluid products of observed completed rounds: ${products.map(f => tankText({ fluid: String(f.fluid), amount: count(f.amount) })).join(', ')}`,
    stockChanges.length > 0 && `net tank change: ${stockChanges.map(f => `${f.before} → ${f.after} (${count(f.delta) > 0 ? '+' : ''}${f.delta} mB) [fluid ${f.fluid}]`).join(', ')}`,
    Array.isArray(fluids) && `tank stock at end: ${recordsIn(fluids).map(stock).join('; ') || 'no tank reading'}`,
    products.length > 0 && !Array.isArray(changes)
      ? 'no comparable before/after tank readings; fluid destination unobserved'
      : products.some(f => count(f.amount) > count(stockChanges.find(c => c.fluid === f.fluid)?.delta) + takenOf(f.fluid)) && 'not all fluid production appears as a net tank increase; destination unobserved',
  )
}

/**
 * What a collecting process task took by the routes besides the output slots, and what it left where: out of the
 * containers the machine pushed products into, off the ground around it, and fluid into carried containers.
 */
function processRouteFacts(r: { takenNearby?: unknown; pickedUp?: unknown; dropsLeft?: unknown; dropsFailure?: unknown; fluidsTaken?: unknown; fluidsLeft?: unknown }): string[] {
  const at = (p: Record<string, unknown>): string => (typeof p.x === 'number' ? ` at ${formatPos(p as { x: number; y: number; z: number })}` : '')
  const fluid = (f: Record<string, unknown>): string => tankText({ fluid: String(f.fluid), amount: count(f.amount) })
  const nearby = recordsIn(r.takenNearby)
  const lying = kindList(r.dropsLeft)
  return parts(
    nearby.length > 0 &&
      `taken out of where the machine pushed them: ${nearby
        .map((p) => `${kindsText(p.items) || 'nothing'} from${quoted(p, { block: true }) || ' a container'}${at(p)}${typeof p.failure === 'string' ? ` (stopped: ${p.failure})` : ''}`)
        .join('; ')}`,
    isListed(r.pickedUp) && `picked up off the ground around it: ${kindsText(r.pickedUp)}`,
    lying.length > 0 && `still lying on the ground around it: ${lying.map((d) => `${kindText(d.count, d)}${at(d)}${typeof d.reason === 'string' ? ` (${d.reason})` : ''}`).join('; ')}`,
    typeof r.dropsFailure === 'string' && `picking up stopped: ${r.dropsFailure}`,
    isListed(r.fluidsTaken) && `filled into the containers you carry: ${recordsIn(r.fluidsTaken).map((f) => `${fluid(f)} from the tank${at(f)}`).join('; ')}`,
    isListed(r.fluidsLeft) && `fluid NOT taken: ${recordsIn(r.fluidsLeft).map((f) => `${fluid(f)} still in the tank${at(f)}${typeof f.reason === 'string' ? ` (${f.reason})` : ''}`).join('; ')}`,
  )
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
  const { put, outputs, outputsBasis: _outputsBasis, collected, timedOut, freeSlots, fluids, fluidChanges, madeFluids, making, rounds, made, elsewhere, autoOutput, attached, notPut, inputSlots, returnedInputs, inputsNotReturned, returnFailure, passedTo, takenNearby, pickedUp, dropsLeft, dropsFailure, fluidsTaken, fluidsLeft, busy, lapsed, ...rest } = result
  const got = kindList(collected)
  const finished = count(rounds)
  const products = kindList(made)
  const returned = kindList(returnedInputs)
  const other = kindsText(otherNetGains(outputs, returnedInputs))
  const places = recordsIn(elsewhere)
  const nothingTaken = got.length === 0 && finished > 0
  // Ways things leave the machine by themselves: its own auto output, and pipes and hoppers attached to it
  const leaves = places.length > 0 || nothingTaken
  // The body's English note says again what is said in full here: where the products went, or that the wait ended.
  // Older bodies asserted delivery based only on the connection to the output bus, and called a tank snapshot proof
  // of fluid production.
  const noteSaid = leaves || isListed(passedTo) || Array.isArray(fluids) || (timedOut === true && got.length === 0)
  return [
    joined(
      '; ',
      `put ${count(put)} item(s) into the machine${notPutText(notPut, inputSlots)}`,
      // Recorded by the machine itself: how many rounds it was seen finishing this time and what it made (separate
      // from how much was taken back: products may have been moved out by the machine itself, a cover or a pipe)
      finished > 0 && `it finished ${finished} round(s) of a recipe${products.length > 0 ? `, making ${kindsText(made)} in all` : ''}`,
      Array.isArray(collected)
        ? `collected from output: ${kindsText(got) || 'nothing'}`
        : (other || !returned.length) && `${returned.length ? 'other net inventory gain' : 'net inventory gain'}: ${other || 'none'}`,
      Array.isArray(returnedInputs) && `inputs actually returned: ${kindsText(returnedInputs) || 'none'}`,
      isListed(inputsNotReturned) && `inputs NOT returned (consumed, moved on, or still inside): ${kindsText(inputsNotReturned)}`,
      typeof returnFailure === 'string' && `return attempt stopped: ${returnFailure}`,
      makingText(making, params),
      places.length > 0
        ? `nearby containers gained${products.length > 0 ? ' matching items' : ' items while it ran'}: ${places.map(elsewhereText).join('; ')}`
        : nothingTaken && products.length > 0 && (Array.isArray(collected) || !kindList(outputs).length) && 'no matching gain observed nearby; item destination unknown',
      leaves && [autoOutputText(isRecord(autoOutput) ? (autoOutput as AutoOutput) : undefined, true), attachedText(Array.isArray(attached) ? (attached as AttachedBlock[]) : undefined)],
      isListed(passedTo) && `containers connected to output bus (routing, not delivery): ${compactJson(passedTo)}`,
      processRouteFacts({ takenNearby, pickedUp, dropsLeft, dropsFailure, fluidsTaken, fluidsLeft }),
      processFluidFacts(fluids, fluidChanges, madeFluids, fluidsTaken),
      timedOut === true && 'timedOut: the wait limit was reached; later production and delivery were not observed; the machine stays yours until its products are out',
      busyFoundText(busy),
      lapsedText(lapsed),
      typeof freeSlots === 'number' && `freeSlots ${freeSlots}`,
      restLines(noteSaid ? without(rest, ['note']) : rest, 200),
    ),
  ]
}
