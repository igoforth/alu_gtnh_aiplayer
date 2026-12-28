// The local path of the recipe book: finding items, looking up how something is made (NEI's R) and used (NEI's U),
// and turning a recipe into the parameters of a crafting or processing task.
// The data is the item table and recipe book in the local packdata (packdata/), and the server isn't asked; only
// "which of them the base can make now" takes a look at nearby machines and crafting tables.
//
// An item often has many recipes: different ways of processing take different amounts of material, and tools have one
// per material. So they are first summarized by recipe page (one way of processing),
// working out how much material each product takes, which voltage it needs and whether a machine nearby can make it,
// and then the model filters by way or ingredient and pages through the details.
// The results are for the model: the explanations are English, and item names are the display names in the item
// table.

import { BridgeError } from '../bridge/protocol.ts'
import type { AttachedBlock, BlockPos, ContainerInfo, FindMatch, InventoryItem, MachineHatch, MachineInfo } from '../bridge/protocol.ts'
import { ANY_META, CIRCUIT_ID } from '../packdata/index.ts'
import { VENDING_HANDLER, isCertain, isProduct } from '../packdata/recipes.ts'
import type { CarvingBook, FluidInfo, FluidTable, GuideBook, PackData, Recipe, RecipeBook, RecipeFluid, RecipeHandler, RecipeSlot, RecipeStack } from '../packdata/index.ts'
import type { ItemTable, PackItemInfo } from '../packdata/items.ts'
import type { ItemTooltip, TooltipHit, TooltipTable } from '../packdata/tooltips.ts'
import { englishNames, gameName, otherName, ownName } from '../packdata/names.ts'
import { t } from '../i18n/agent.ts'
import { CHISEL_WAY, chiselData, chiselDetail, chiselMatches, chiselSummary, isChiselWay } from './chisel.ts'
import { anyMetaKey, formatPos, itemKey, nameOf } from './format.ts'
import { guideNote } from './guide.ts'
import { answered, unlessRefused } from './refusals.ts'
import { fail } from './types.ts'
import type { ToolContext, ToolResult } from './types.ts'
import { gtFluidUnitNote } from './unit-notes.ts'

const RECIPES_PER_PAGE = 10
export const ITEMS_PER_PAGE = 12
/**
 * How many recipes at most are listed directly under one way in the summary; beyond that only examples are given, and
 * the model filters.
 */
const WAY_RECIPES_SHOWN = 3
const WAYS_SHOWN = 20
const USE_WAYS_SHOWN = 30
// A base is often larger than what the body sees in one query (the storage at one end, the blast furnace at the
// other, sixty or seventy blocks apart). So to see "what the base has",
// queries are made around where it stands, offset a little in four directions, and put together: the REACH below is
// how far each way that sees in total.
/** The body's world.machines sees at most 64 blocks at a time, world.find at most 48. */
const MACHINES_QUERY_RADIUS = 64
const MACHINES_QUERY_STEP = 48
export const TABLES_RADIUS = 48
const TABLES_QUERY_STEP = 40
export const MACHINES_REACH = MACHINES_QUERY_STEP + MACHINES_QUERY_RADIUS
const TABLES_REACH = TABLES_QUERY_STEP + TABLES_RADIUS
/**
 * Blocks with a 3×3 crafting grid that the body looks for itself when no table is given (the same table as the mod's
 * CraftTask.TABLES).
 */
export const CRAFTING_TABLES = ['minecraft:crafting_table', 'TConstruct:CraftingStation', 'TConstruct:CraftingSlab', 'Natura:Natura.workbench']

// GregTech's voltage tiers: a machine of this tier can run recipes that use no more than this per tick
// (each four times the one below, the last at the largest number the game can hold)
const TIERS = ['ULV', 'LV', 'MV', 'HV', 'EV', 'IV', 'LuV', 'ZPM', 'UV', 'UHV', 'UEV', 'UIV', 'UMV', 'UXV', 'MAX'].map((name, n) => [name, Math.min(8 * 4 ** n, 2147483647)] as const)

/** The lowest tier of machine that a recipe using this much power per tick needs. */
export function tierOf(eut: number): string {
  return (TIERS.find(([, volts]) => eut <= volts) ?? TIERS[TIERS.length - 1]!)[0]
}

function voltsOf(tier: string | undefined): number | undefined {
  return TIERS.find(([name]) => name === tier)?.[1]
}

/** An amount: whole numbers as they are, others with two decimals. */
export function quantity(n: number): string {
  return Number.isInteger(n) ? String(n) : String(Math.round(n * 100) / 100)
}

function seconds(ticks: number): string {
  return `${quantity(Math.round(ticks / 2) / 10)} s`
}

// ── Names ──

export interface Namer {
  /** Display name; id/meta when the item table doesn't have it. */
  name(id: string, meta: number): string
  /** "Steel Plate [gregtech:gt.metaitem.01/17305]" */
  label(id: string, meta: number): string
  /** A thing whose own record names it in Chinese (a chisel variant): in English its item's English name, else that name. */
  own(id: string, meta: number, own: string | undefined): string
  /** A fluid of a recipe (its registry name and the recipe book's Chinese name), by its name in the bot's language. */
  fluid(f: { f: string; name: string }): string
  /** Whether a fluid of a recipe, or one of its alternatives, has this text (lower case) in its registry name or in its name in either language. */
  fluidHas(f: RecipeFluid, text: string): boolean
  item(id: string, meta: number): PackItemInfo | undefined
  interchangeable(id: string, meta: number): { ore: string; others: PackItemInfo[] } | undefined
}

/** An item as the body takes it: without a meta when any will do. */
export function itemRef(id: string, meta: number): { id: string; meta?: number } {
  return meta === ANY_META ? { id } : { id, meta }
}

/** How an item of a recipe is written, in text and in data: "mod:name/meta", or "mod:name/*" when any meta will do. */
export function idText(id: string, meta: number): string {
  return meta === ANY_META ? anyMetaKey(id) : itemKey({ id, meta })
}

/** What fills an ingredient slot, as data. */
export function slotRef(slot: RecipeSlot): Record<string, unknown> {
  return slot.kind === 'item' ? { id: idText(slot.id, slot.meta) } : slot.kind === 'ore' ? { ore: slot.ore } : { any: slot.any.map(([id, meta]) => idText(id, meta)) }
}

/** The fluids that fit one fluid slot, each with its own amount: usually one, several when the recipe takes any of them. */
export function fluidOptions(f: RecipeFluid): readonly { f: string; name: string; mb: number }[] {
  return f.alt ?? [f]
}

/** "144 mB Molten Tin or 72 mB Molten Solder"; made: divide the amounts by this many products. */
export function fluidText(f: RecipeFluid, nm: Namer, made = 1): string {
  const text = fluidOptions(f).map((c) => `${quantity(c.mb / made)} mB ${nm.fluid(c)}`).join(' or ')
  return f.chance !== undefined ? `${text} (${quantity(f.chance * 100)}% chance)` : text
}

/** How many of the items a product slot can give are named in the text; the data has them all. */
const PRODUCT_CHOICES_SHOWN = 4

/** What one product slot gives, by name: an item, or the items it is one of. */
export function productName(o: RecipeStack, nm: Namer): string {
  if (o.alt) {
    // Items the table has no name for are called by their id: those go last
    const unnamed = (name: string): number => (o.alt!.some(([id]) => name.startsWith(id)) ? 1 : 0)
    const names = [...new Set(o.alt.map(([id, meta]) => nm.name(id, meta)))].sort((a, b) => unnamed(a) - unnamed(b))
    const more = names.length - PRODUCT_CHOICES_SHOWN
    return `one of ${o.alt.length} items: ${names.slice(0, PRODUCT_CHOICES_SHOWN).join(' / ')}${more > 0 ? ` / ${more} more` : ''} (the book does not say which)`
  }
  return `${nm.name(o.id, o.meta)}${o.sameAsInput ? ' (the same kind as the one put in)' : ''}`
}

/** A product slot as an ingredient-style slot, so that a search sees every item it can give. */
const productSlot = (o: RecipeStack): RecipeSlot => (o.alt ? { kind: 'any', n: o.n, any: o.alt, more: 0 } : { kind: 'item', id: o.id, meta: o.meta, n: o.n })

export function namer(items: ItemTable | undefined, fluids?: FluidTable): Namer {
  const known = (id: string, meta: number): string | undefined => {
    const info = items?.get(id, meta)
    return info ? gameName(info) : undefined
  }
  const name = (id: string, meta: number): string => known(id, meta) ?? idText(id, meta)
  return {
    name,
    label: (id, meta) => {
      const shown = known(id, meta)
      return shown ? `${shown} [${idText(id, meta)}]` : idText(id, meta)
    },
    own: (id, meta, own) => (own !== undefined ? ownName(own, () => items?.get(id, meta)?.en) : name(id, meta)),
    fluid: (f) => ownName(f.name, () => fluids?.get(f.f)?.en),
    fluidHas: (f, text) => fluidOptions(f).some((c) => [c.f, c.name, fluids?.get(c.f)?.en ?? ''].some((n) => n.toLowerCase().includes(text))),
    item: (id, meta) => items?.get(id, meta),
    interchangeable: (id, meta) => interchangeable(items, id, meta),
  }
}

/**
 * The same names for one result, with an item's id written the first time it is named and left out after that.
 * Two items of one name keep their ids every time, so that it stays clear which is meant.
 */
export function idsOnce(nm: Namer): Namer {
  const keyOfName = new Map<string, string>()
  const shared = new Set<string>()
  return {
    ...nm,
    label: (id, meta) => {
      const name = nm.name(id, meta)
      const key = idText(id, meta)
      const first = keyOfName.get(name)
      if (first === undefined) keyOfName.set(name, key)
      else if (first !== key) shared.add(name)
      return first === key && !shared.has(name) ? name : nm.label(id, meta)
    },
  }
}

// GregTech treats items registered under the same "material part" ore dictionary name as the same thing (dark steel
// ingots have two ids, EnderIO's and GregTech's;
// machine recipes name one of them and accept either, and the blast furnace makes one of them too). Only ore
// dictionary names with these prefixes are like that.
const UNIFIED_ORE = /^(ingot|ingotHot|plate|plateDouble|plateDense|dust|dustSmall|dustTiny|gem|nugget|block|stick|stickLong|bolt|screw|ring|gear|gearGt|gearGtSmall|foil|rotor|spring|springSmall|round|wireFine|lens)[A-Z]/
const CIRCUIT_PLACEHOLDER_ID = /^dreamcraft:Circuit(?!Array)[A-Z]+$/
const CIRCUIT_ORE = /^circuit[A-Z]/

/**
 * The item's "material part" ore dictionary name (if it has one): other items under the same name are interchangeable
 * with it.
 */
export function unifiedOre(info: PackItemInfo | undefined): string | undefined {
  return info?.ores?.find((o) => UNIFIED_ORE.test(o))
}

/**
 * Ore dictionary name of a recipe-only circuit placeholder item ("Any MV Circuit" = dreamcraft:CircuitMV/0,
 * registered under circuitGood): players carry real circuits of that tier rather than the placeholder item.
 */
export function placeholderOre(info: PackItemInfo | undefined): string | undefined {
  return info && CIRCUIT_PLACEHOLDER_ID.test(info.id) ? info.ores?.find((o) => CIRCUIT_ORE.test(o)) : undefined
}

/** Other items interchangeable with it (under the same material part's or circuit placeholder's ore dictionary name). */
function interchangeable(items: ItemTable | undefined, id: string, meta: number): { ore: string; others: PackItemInfo[] } | undefined {
  const info = items?.get(id, meta)
  const ore = placeholderOre(info) ?? unifiedOre(info)
  if (!ore || !items) return undefined
  const others = items.withOre(ore).filter((o) => !(o.id === id && o.meta === meta) && o.meta !== ANY_META && !CIRCUIT_PLACEHOLDER_ID.test(o.id))
  return others.length > 0 ? { ore, others } : undefined
}

export const isTool = (slot: RecipeSlot): boolean => slot.kind === 'ore' && slot.ore.startsWith('craftingTool')
/**
 * Programmed circuit: the item with n of 0 in a recipe, whose meta is the circuit number. Returns undefined when it
 * isn't such a slot.
 */
export const circuitOf = (slot: RecipeSlot): number | undefined => (slot.kind === 'item' && slot.id === CIRCUIT_ID && slot.n === 0 ? slot.meta : undefined)

/** What an ingredient slot is called. ids: whether to include the id (needed for finding and fetching it). */
export function slotName(slot: RecipeSlot, nm: Namer, ids: boolean): string {
  if (slot.kind === 'item') return ids ? nm.label(slot.id, slot.meta) : nm.name(slot.id, slot.meta)
  // Which one to use as the example: GregTech's own is the most common (the first listed is often something from
  // another mod registered under the same ore dictionary name)
  const first = slot.any.find(([id]) => id.startsWith('gregtech:')) ?? slot.any[0]
  const example = first ? nm.name(first[0], first[1]) : undefined
  if (slot.kind === 'ore') return `any ${slot.ore}${example ? ` (e.g. ${ids && first ? nm.label(first[0], first[1]) : example})` : ''}`
  const others = slot.any.length + slot.more - 1
  return `${ids && first ? nm.label(first[0], first[1]) : (example ?? 'one of several items')}${others > 0 ? ` or ${others} similar` : ''}`
}

function slotKey(slot: RecipeSlot): string {
  return slot.kind === 'item' ? `${slot.id}/${slot.meta}` : slot.kind === 'ore' ? `ore:${slot.ore}` : `any:${slot.any.map((a) => a.join('/')).join(',')}`
}

/** Merges slots with the same ingredient into one entry (4 slots of the same thing in a crafting table recipe). */
export function mergedSlots(slots: readonly RecipeSlot[]): RecipeSlot[] {
  const merged = new Map<string, RecipeSlot>()
  for (const s of slots) {
    const key = `${slotKey(s)}|${s.n === 0 ? 0 : 1}`
    const seen = merged.get(key)
    if (seen) seen.n += s.n
    else merged.set(key, { ...s })
  }
  return [...merged.values()]
}

/** Whether two recipes are exactly the same (the exported recipe book often repeats the same one several times). */
export function signature(r: Recipe): string {
  return JSON.stringify([r.handler.key, r.in.map((s) => [slotKey(s), s.n, s.g ?? -1]), r.out.map((o) => [o.alt ?? [o.id, o.meta], o.n, o.chance ?? 1]), r.fin.map((f) => fluidOptions(f).map((c) => [c.f, c.mb])), r.fout.map((f) => fluidOptions(f).map((c) => [c.f, c.mb])), r.eut ?? 0, r.ticks ?? 0, r.special ?? 0])
}

// ── How much is carried ──

export interface Carried {
  /** How many of this item are carried (any meta when meta is ANY_META). */
  of(id: string, meta: number): number
  /**
   * How many are carried for this slot of the recipe. unified: a GregTech machine recipe, where other items under the
   * same material part's ore dictionary name count too.
   */
  ofSlot(slot: RecipeSlot, unified?: boolean): number
  /** What is carried that is registered under this ore dictionary name, the most numerous first. */
  underOre(ore: string): { id: string; meta: number; count: number }[]
}

export function carried(inventory: readonly InventoryItem[], items: ItemTable | undefined): Carried {
  const exact = new Map<string, number>()
  const byId = new Map<string, number>()
  const byOre = new Map<string, { id: string; meta: number; count: number }[]>()
  for (const it of inventory) {
    if (!it || typeof it.id !== 'string') continue
    const n = typeof it.count === 'number' ? it.count : 1
    const meta = it.meta ?? 0
    const key = `${it.id}/${meta}`
    const first = !exact.has(key)
    exact.set(key, (exact.get(key) ?? 0) + n)
    byId.set(it.id, (byId.get(it.id) ?? 0) + n)
    for (const ore of items?.get(it.id, meta)?.ores ?? []) {
      let list = byOre.get(ore)
      if (!list) byOre.set(ore, (list = []))
      const seen = first ? undefined : list.find((x) => x.id === it.id && x.meta === meta)
      if (seen) seen.count += n
      else list.push({ id: it.id, meta, count: n })
    }
  }
  const of = (id: string, meta: number): number => (meta === ANY_META ? (byId.get(id) ?? 0) : (exact.get(`${id}/${meta}`) ?? 0))
  const underOre = (ore: string) => [...(byOre.get(ore) ?? [])].sort((a, b) => b.count - a.count)
  const oreCount = (ore: string): number => (byOre.get(ore) ?? []).reduce((sum, x) => sum + x.count, 0)
  return {
    of,
    underOre,
    ofSlot: (slot, unified = false) => {
      if (slot.kind === 'item') {
        const info = items?.get(slot.id, slot.meta)
        const ore = placeholderOre(info) ?? (unified ? unifiedOre(info) : undefined)
        return ore ? Math.max(of(slot.id, slot.meta), oreCount(ore)) : of(slot.id, slot.meta)
      }
      const listed = slot.any.reduce((sum, [id, meta]) => sum + of(id, meta), 0)
      // Ore dictionary name: only the first 12 kinds are listed, so what is carried is checked again by the ore
      // dictionary names the item table registers it under, and the larger number is taken
      return slot.kind === 'ore' ? Math.max(listed, oreCount(slot.ore)) : listed
    },
  }
}

// ── Which machines and crafting tables are nearby ──

/**
 * A machine whose state the body can't read: another mod's machine, a vanilla furnace, or a GregTech block that isn't
 * a "processing machine".
 * In the world it is a container (world.containers lists it), and the recipe book has a page that lists it (id + meta
 * as an item) as a machine for that kind of recipe.
 * The body uses it as a player does: click the ingredients in, wait until nothing inside changes any more, and take
 * what is in the output slots.
 */
export interface OtherMachine {
  x: number
  y: number
  z: number
  /** Block id and the English name from the server. */
  id: string
  name?: string
  /** Which item of the recipe book it is (the pair in a recipe page's machines). */
  item: { id: string; meta: number }
  /** Which recipe pages it can do (recipe page keys). */
  ways: string[]
  attached?: AttachedBlock[]
  dist?: number
}

export interface Surroundings {
  /**
   * Machines whose state the body can read (GregTech's single-block processing machines and multiblock controllers),
   * nearest first (dist is the distance from where it stands).
   */
  machines: MachineInfo[]
  /**
   * Machines whose state the body can't read but which the recipe book says can do some kind of recipe. undefined
   * when not looked up yet (that takes scanning the containers around, see findOthers).
   */
  others?: OtherMachine[]
  /** How many machines there are in range in all (machines has only the nearest ones of each query). */
  machinesTotal: number
  /** Crafting tables, nearest first. */
  tables: FindMatch[]
  /** Why it couldn't be looked at (not connected to the game, the bot isn't online). */
  error?: string
}

/**
 * Nearby machines and crafting tables, remembered for a little while: looking up several items in a row needn't ask
 * the body every time.
 */
export class SurroundingsCache {
  private at = 0
  private value: Surroundings | undefined
  private readonly ttlMs: number
  private readonly now: () => number

  constructor(now: () => number, ttlMs = 20_000) {
    this.now = now
    this.ttlMs = ttlMs
  }

  get(): Surroundings | undefined {
    return this.value && this.now() - this.at < this.ttlMs ? this.value : undefined
  }

  set(value: Surroundings): void {
    this.value = value
    this.at = this.now()
  }

  clear(): void {
    this.value = undefined
  }
}

export interface Spot {
  x: number
  y: number
  z: number
  dim?: number
}

/** Where it stands now. undefined when it isn't online or has no position. */
export async function whereItStands(ctx: ToolContext): Promise<Spot | undefined> {
  const status = await ctx.bridge.botStatus(ctx.botName)
  const at = status.block ?? status.pos
  if (status.online === false || !at) return undefined
  return { x: Math.floor(at.x), y: Math.floor(at.y), z: Math.floor(at.z), ...(status.dim !== undefined ? { dim: status.dim } : {}) }
}

/**
 * Query points laid out horizontally as an n×n grid around me, neighbors step apart (with n = 2, each offset by step
 * in the four diagonal directions).
 */
export function spread(me: Spot, step: number, n: 2 | 3 = 2): Spot[] {
  const offsets = n === 2 ? [-step, step] : [-step, 0, step]
  return offsets.flatMap((dx) => offsets.map((dz) => ({ ...me, x: me.x + dx, z: me.z + dz })))
}

type Point = { x: number; y: number; z: number }

/** A position as the key of a map or a set. */
export const spotKey = (p: Point): string => `${p.x},${p.y},${p.z}`

const byDistance = (a: { dist?: number }, b: { dist?: number }): number => (a.dist ?? 0) - (b.dist ?? 0)

/** The buses and hatches of a multiblock machine. */
export const machineParts = (m: MachineInfo): MachineHatch[] => [...(m.inputBuses ?? []), ...(m.outputBuses ?? []), ...(m.inputHatches ?? []), ...(m.outputHatches ?? [])]

const distance = (a: Spot, b: Point): number => Math.round(Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z) * 10) / 10

/** Crafting tables around it (within TABLES_REACH blocks each way), nearest first. */
export async function findTables(ctx: ToolContext, me: Spot, limit = 4): Promise<FindMatch[]> {
  const found = await Promise.all(spread(me, TABLES_QUERY_STEP).map((at) => ctx.bridge.worldFind(at, { blocks: CRAFTING_TABLES, radius: TABLES_RADIUS, limit })))
  const tables = new Map<string, FindMatch>()
  for (const t of found.flatMap((f) => f.matches ?? [])) tables.set(spotKey(t), { ...t, dist: distance(me, t) })
  return [...tables.values()].sort(byDistance)
}

export async function lookAround(ctx: ToolContext): Promise<Surroundings> {
  const nothing = (error: string): Surroundings => ({ machines: [], machinesTotal: 0, tables: [], error })
  return ctx.surroundings?.get() ?? answered(async () => {
    const me = await whereItStands(ctx)
    if (!me) return nothing(`offline: ${ctx.botName} is not in the game world`)
    const [sets, tables] = await Promise.all([
      Promise.all(spread(me, MACHINES_QUERY_STEP).map((at) => ctx.bridge.worldMachines(at, { radius: MACHINES_QUERY_RADIUS, limit: 60 }))),
      findTables(ctx, me),
    ])
    const machines = new Map<string, MachineInfo>()
    let missed = 0
    for (const set of sets) {
      const got = set.machines ?? []
      missed += Math.max(0, (set.total ?? 0) - got.length)
      for (const m of got) machines.set(spotKey(m), { ...m, dist: distance(me, m) })
    }
    const around: Surroundings = { machines: [...machines.values()].sort(byDistance), machinesTotal: machines.size + missed, tables }
    // Only a look that worked is remembered: a failed one is tried again next time
    ctx.surroundings?.set(around)
    return around
  }, (e) => (e instanceof BridgeError ? nothing(`${e.code}: ${e.message}`) : undefined))
}

/** The sentence for when not every machine in range was looked at. */
export function uncheckedNote(around: Surroundings): string[] {
  return around.machinesTotal > around.machines.length ? [`(Only ${around.machines.length} of about ${around.machinesTotal} machines within ${MACHINES_REACH} blocks were checked.)`] : []
}

// ── Machines the body doesn't know: recognized by the recipe book ──

/**
 * Under a block id, the items the recipe book lists as "machines" (meta, English name) and which recipe pages each
 * can do.
 */
type Catalog = Map<string, { meta: number; en?: string; ways: string[] }[]>
const CATALOGS = new WeakMap<RecipeBook, Catalog>()

function catalogOf(book: RecipeBook, items: ItemTable | undefined): Catalog {
  let catalog = CATALOGS.get(book)
  if (catalog) return catalog
  catalog = new Map()
  for (const h of book.handlers) {
    // Crafting tables aren't "machines"; pages that list no machine (info pages, charts) aren't either
    if (wayKind(h) === 'craft' || wayKind(h) === 'other') continue
    for (const m of h.machines) {
      let list = catalog.get(m.id)
      if (!list) catalog.set(m.id, (list = []))
      let entry = list.find((e) => e.meta === m.meta)
      if (!entry) {
        const en = items?.get(m.id, m.meta)?.en
        list.push((entry = { meta: m.meta, ...(en ? { en } : {}), ways: [] }))
      }
      if (!entry.ways.includes(h.key)) entry.ways.push(h.key)
    }
  }
  CATALOGS.set(book, catalog)
  return catalog
}

/** A burning furnace has another block id (minecraft:lit_furnace): treat it as the unlit one. */
const unlit = (id: string): string => id.replace(/:lit_/, ':')

/**
 * Whether this container is a machine in the recipe book. world.containers gives only block id and name, without
 * meta, so it is recognized like this:
 * when the id has only one kind of machine (a furnace), it is that; when it has several (IC2:blockMachine,
 * gregtech:gt.blockmachines), match by name.
 */
function asOtherMachine(c: ContainerInfo, catalog: Catalog): OtherMachine | undefined {
  if (typeof c.id !== 'string') return undefined
  const id = unlit(c.id)
  const listed = catalog.get(id)
  if (!listed) return undefined
  const hits = listed.length === 1 ? listed : listed.filter((e) => e.en !== undefined && e.en === c.name)
  if (hits.length === 0) return undefined
  return {
    x: c.x,
    y: c.y,
    z: c.z,
    id,
    ...(c.name ? { name: c.name } : {}),
    item: { id, meta: hits[0]!.meta },
    ways: [...new Set(hits.flatMap((e) => e.ways))],
    ...(c.attached && c.attached.length > 0 ? { attached: c.attached } : {}),
  }
}

/**
 * Among a batch of containers, the machines the body doesn't know but the recipe book does. known are those the body
 * knows (with their buses and hatches), which aren't counted again.
 */
export function otherMachines(containers: readonly ContainerInfo[], known: readonly MachineInfo[], book: RecipeBook, items: ItemTable | undefined, from?: Spot): OtherMachine[] {
  const catalog = catalogOf(book, items)
  const taken = new Set<string>()
  for (const m of known) {
    taken.add(spotKey(m))
    for (const h of machineParts(m)) taken.add(spotKey(h))
  }
  const out: OtherMachine[] = []
  for (const c of containers) {
    if (taken.has(spotKey(c)) || c.kind === 'drawers' || c.kind === 'drawer_controller' || c.kind === 'deep_storage') continue
    const found = asOtherMachine(c, catalog)
    if (found) out.push(from ? { ...found, dist: distance(from, found) } : found)
  }
  return out.sort(byDistance)
}

const CONTAINERS_QUERY_RADIUS = 32
const CONTAINERS_QUERY_STEP = 64
const CONTAINERS_PAGE = 100
/** At most this many containers are looked at when scanning those around. */
export const CONTAINERS_SCAN_MAX = 1200

/**
 * Scans the containers around (world.containers sees at most 32 blocks at a time: nine points in 3×3 around me are
 * each queried once, seeing 96 blocks each way).
 * cut: there were too many containers to read them all.
 */
export async function scanContainers(ctx: ToolContext, me: Spot): Promise<{ containers: ContainerInfo[]; cut: boolean }> {
  const seen = new Map<string, ContainerInfo>()
  let cut = false
  const scanFrom = async (at: Spot): Promise<void> => {
    for (let offset = 0; seen.size < CONTAINERS_SCAN_MAX; ) {
      const res = await ctx.bridge.worldContainers(at, { radius: CONTAINERS_QUERY_RADIUS, offset, limit: CONTAINERS_PAGE })
      const got: ContainerInfo[] = res.containers ?? []
      const total = res.total ?? offset + got.length
      // Neighboring queries overlap at their edges: a container counts once
      for (const c of got) if (!seen.has(spotKey(c))) seen.set(spotKey(c), c)
      if (got.length === 0 || res.offset === undefined || offset + got.length >= total) break
      offset += got.length
      if (seen.size >= CONTAINERS_SCAN_MAX) cut = true
    }
  }
  await Promise.all(spread(me, CONTAINERS_QUERY_STEP, 3).map(scanFrom))
  return { containers: [...seen.values()], cut }
}

/**
 * Which machines the body doesn't know are around (kept in around once looked up; when the game can't be asked it
 * counts as none).
 */
export async function findOthers(ctx: ToolContext, around: Surroundings): Promise<OtherMachine[]> {
  if (around.others) return around.others
  const book = ctx.packdata?.recipes
  if (!book || around.error) return []
  const found = await unlessRefused(async () => {
    const me = await whereItStands(ctx)
    return me && otherMachines((await scanContainers(ctx, me)).containers, around.machines, book, ctx.packdata?.items, me)
  })
  if (found) around.others = found
  return found ?? []
}

export function otherText(m: OtherMachine): string {
  return `${nameOf(m, { block: true }) ?? 'machine'} at ${formatPos(m)}`
}

/**
 * Burns steam instead of using power: how much power is stored and whether the voltage is enough don't apply. The
 * body has no separate field for it yet, so it is recognized by name (Steam Macerator, High Pressure Steam Furnace).
 */
export function runsOnSteam(m: MachineInfo): boolean {
  return m.steam === true || /\bSteam\b/.test(m.name ?? '')
}

/**
 * The body can't read this machine's power: a steam machine, or a multiblock that is formed but has no energy hatch
 * (a steam multiblock).
 */
function powerUnread(m: MachineInfo): boolean {
  return runsOnSteam(m) || (m.kind === 'multiblock' && m.formed !== false && (m.inputVoltage ?? 0) === 0)
}

export function runsWay(m: MachineInfo, h: RecipeHandler): boolean {
  return m.recipeKey === h.key || (m.id !== undefined && h.machines.some((x) => x.id === m.id && x.meta === m.meta))
}

export function machineText(m: MachineInfo): string {
  const tier = m.tier ? ` ${m.tier}` : ''
  return `${nameOf(m) ?? 'machine'} at ${formatPos(m)}${tier}${m.active === true ? ', busy right now' : ''}`
}

/** Why this machine can't do this recipe now; empty when it can. */
function machineProblems(m: MachineInfo, recipe: Recipe | undefined): string[] {
  const problems: string[] = []
  if (m.unreadable === true) return ['its state cannot be read']
  if (m.kind === 'multiblock' && m.formed === false) problems.push(`its structure is not complete${m.idleReason ? ` (${m.idleReason})` : ''}`)
  // Steam machines don't use power: "no power" and "voltage too low" don't apply (whether it has steam at sufficient
  // pressure can't be read by the body, only tried)
  const unread = powerUnread(m)
  if (m.kind !== 'multiblock' && m.storedEU === 0 && !unread) problems.push('NO POWER')
  if (m.kind !== 'multiblock' && unread && m.storedSteam === 0) problems.push('NO STEAM')
  if (m.ventBlocked === true) problems.push(`steam exhaust blocked${m.ventSide ? ` (${m.ventSide} face)` : ''}`)
  if (m.switchedOff === true) problems.push(m.shutdownReason ? `switched off (${m.shutdownReason})` : 'switched off')
  const volts = m.kind === 'multiblock' ? m.inputVoltage : (voltsOf(m.tier) ?? m.inputVoltage)
  if (!unread && recipe?.eut !== undefined && volts !== undefined && recipe.eut > volts) problems.push(`the recipe needs ${tierOf(recipe.eut)}, it is ${m.tier ?? `${volts} V`}`)
  if (recipe?.special !== undefined && m.heat !== undefined && recipe.special > m.heat) problems.push(`the recipe needs ${recipe.special} K, its coils reach ${m.heat} K`)
  return problems
}

/**
 * Whether a shaped recipe fits into 2×2 (the carried crafting grid); a shapeless one, whether it has at most 4 slots.
 */
export function fitsPocketGrid(recipe: Recipe): boolean {
  const cells = recipe.in.filter((s) => s.g !== undefined).map((s) => s.g!)
  if (cells.length === 0) return recipe.in.reduce((n, s) => n + Math.max(1, s.n), 0) <= 4
  if (cells.some((g) => g > 8)) return false
  const rows = cells.map((g) => Math.floor(g / 3))
  const columns = cells.map((g) => g % 3)
  return Math.max(...rows) - Math.min(...rows) <= 1 && Math.max(...columns) - Math.min(...columns) <= 1
}

/** Recipes that can be crafted by hand: crafting table pages whose grid is within 3×3. */
export function isHandCraft(recipe: Recipe): boolean {
  return recipe.handler.grid && recipe.in.length > 0 && recipe.in.reduce((n, s) => n + Math.max(1, s.g === undefined ? s.n : 1), 0) <= 9 && recipe.in.every((s) => s.g === undefined || s.g <= 8)
}

/**
 * Which kind this way is:
 *   craft   crafting by hand;
 *   machine a GregTech machine recipe (the body can read this kind of machine's state; anything under the same
 *   material part's ore dictionary name can be put in);
 *   device  another machine (a vanilla furnace, another mod's machine): the recipe page lists the machines for it,
 *   and the body uses them as a player does: click the ingredients in, wait, take the products;
 *   other   a page without a supported crafting or machine mapping: it can't be given to a crafting or processing
 *   task by number, which says nothing about whether other player actions can do it.
 */
export function wayKind(h: RecipeHandler): 'machine' | 'device' | 'craft' | 'other' {
  if (h.grid) return 'craft'
  if (h.key === VENDING_HANDLER) return 'other' // Exchanging through its own trade interface is not input/wait/output processing.
  if (h.gregtech) return 'machine'
  // A page that lists crafting tables is really crafting (AE2's and ProjectRed's own crafting pages, not marked as
  // crafting grids in the export): it isn't a machine to "click the ingredients into and wait"
  return h.machines.length > 0 && !h.machines.some((m) => CRAFTING_TABLES.includes(m.id)) ? 'device' : 'other'
}

/** Made with a machine (whether or not the body knows that kind of machine). */
export const isMachineWay = (h: RecipeHandler): boolean => wayKind(h) === 'machine' || wayKind(h) === 'device'

/** What should be known before starting a machine whose state the body can't read, in one sentence. */
const UNREAD_NOTE = 'its state cannot be read (not a machine the body knows); if it needs fuel or anything else the recipe does not list, add that to "inputs"'

interface Availability {
  /**
   * For sorting: 0 passed the listed conditions, 1 a hand tool recipe or one that can be tried, 2 there is a machine
   * but it can't right now, 3 none nearby, 4 can't be crafted or processed by number.
   */
  rank: number
  text: string
}

export function availability(h: RecipeHandler, recipes: readonly Recipe[], around: Surroundings): Availability {
  const kind = wayKind(h)
  if (h.key === VENDING_HANDLER) return { rank: 4, text: 'trade through the vending interface, not craft_item/process_items; check the static rules and current player eligibility separately' }
  if (kind === 'other') return { rank: 4, text: 'not a craft_item or process_items recipe: this page may describe information or a world interaction; other player actions may apply' }
  if (kind === 'craft') {
    const craftable = recipes.filter(isHandCraft)
    if (craftable.length === 0) return { rank: 4, text: 'not supported by craft_item: this page has no readable recipe fitting its crafting grid' }
    // A hand tool recipe (such as plates hammered by hand): say truthfully that it needs tools; whether to use it is
    // the model's decision
    const tools = craftable.every((r) => r.in.some(isTool))
    const say = (rank: number, text: string): Availability => ({ rank, text: tools ? `${text}; uses hand tools (may wear out or be consumed)` : text })
    const rank = tools ? 1 : 0
    if (craftable.some(fitsPocketGrid)) return say(rank, 'in your own 2x2 grid')
    if (around.error) return say(rank, 'by hand at a crafting table')
    const table = around.tables[0]
    if (!table) return say(3, `needs a crafting table: none within ${TABLES_REACH} blocks`)
    // No coordinates: when crafting, craft_item finds the one nearest to it at that moment (looking up a recipe and
    // crafting often don't happen in the same place)
    const far = typeof table.dist === 'number' ? `, the nearest ${Math.max(1, Math.round(table.dist))} block(s) from here` : ''
    return say(rank, `at a crafting table${far}`)
  }
  // When nearby machines can't be looked at: machine methods still come before hand tool recipes
  if (around.error) return { rank: 0, text: 'machine recipe' }
  const candidates = around.machines.filter((m) => runsWay(m, h))
  // Machines the body doesn't know but the recipe book does: they can be tried
  const untested = (around.others ?? []).filter((o) => o.ways.includes(h.key))
  const tryOn = untested.length > 0 ? `on ${otherText(untested[0]!)}${untested.length > 1 ? ` (and ${untested.length - 1} more)` : ''}: ${UNREAD_NOTE}` : undefined
  if (candidates.length === 0) return tryOn ? { rank: 1, text: tryOn } : { rank: 3, text: `no such machine within ${MACHINES_REACH} blocks` }
  // Compare with the recipe that uses the least power: if even that can't be done, neither can the others
  const easiest = [...recipes].sort((a, b) => (a.eut ?? 0) - (b.eut ?? 0) || (a.special ?? 0) - (b.special ?? 0))[0]
  const judged = candidates.map((m) => ({ m, problems: machineProblems(m, easiest) }))
  const ready = judged.filter((j) => j.problems.length === 0)
  if (ready.length > 0) {
    const idle = ready.find((j) => j.m.active !== true) ?? ready[0]!
    const steam = powerUnread(idle.m) ? ' (steam-powered: whether it has steam, and whether this recipe is within its pressure, cannot be read — try it)' : ''
    return { rank: 0, text: `on ${machineText(idle.m)}${ready.length > 1 ? ` (and ${ready.length - 1} more)` : ''}${steam}` }
  }
  if (tryOn) return { rank: 1, text: tryOn }
  const best = judged[0]!
  return { rank: 2, text: `machine here but not usable now: ${machineText(best.m)}: ${best.problems.join(', ')}` }
}

/**
 * How much of this fluid the machine holds now: for multiblocks look at the input hatches, for single blocks at their
 * own tanks. undefined when it can't be read (the body reported no tanks).
 */
export function fluidInside(m: MachineInfo, fluid: string): number | undefined {
  if (m.kind === 'multiblock') return (m.inputHatches ?? []).filter((h) => h.fluid === fluid).reduce((n, h) => n + (h.amount ?? 0), 0)
  if (m.tanks === undefined) return undefined
  return m.tanks.filter((t) => t.fluid === fluid).reduce((n, t) => n + (t.amount ?? 0), 0)
}

/**
 * Whether the nearby machines for this recipe now hold the fluid it needs: input hatches for multiblocks, their own
 * tanks for single blocks (the tanks the body reports).
 * Whatever is in the tanks is told; only when the body reported no tanks for the machine does it say they can't be
 * read.
 */
function fluidFact(recipe: Recipe, candidates: readonly MachineInfo[], nm: Namer): string {
  if (recipe.fin.length === 0 || candidates.length === 0) return ''
  // Multiblocks first, then single blocks that reported tanks; with neither, it can't be read
  const m = candidates.find((c) => c.kind === 'multiblock') ?? candidates.find((c) => c.tanks !== undefined) ?? candidates[0]!
  const where = m.kind === 'multiblock' ? `the input hatches of the ${nameOf(m) ?? 'machine'} at ${formatPos(m)}` : `the tanks of the ${nameOf(m) ?? 'machine'} at ${formatPos(m)}`
  if (m.kind !== 'multiblock' && m.tanks === undefined) return ` [what ${where} hold cannot be read; inspect_block with "detail" shows everything the machine keeps]`
  const have = recipe.fin.map((f) => fluidOptions(f).map((c) => `${quantity(fluidInside(m, c.f) ?? 0)} mB ${nm.fluid(c)} (one round takes ${quantity(c.mb)})`).join(' or '))
  return ` [${where} now hold ${have.join(', ')}]`
}

// ── A recipe as one line ──

interface LineOptions {
  /**
   * Which item is being looked up: when given, "how much each product takes" is worked out at the end. same are other
   * ids interchangeable with it, and making those counts too.
   */
  target?: { id: string; meta: number; same?: readonly { id: string; meta: number }[] }
  have?: Carried
}

function outputText(recipe: Recipe, nm: Namer): string {
  const items = recipe.out.map((o) => `${quantity(o.n)}× ${productName(o, nm)}${o.chance !== undefined ? ` (${quantity(o.chance * 100)}% chance)` : ''}`)
  const fluids = recipe.fout.map((f) => fluidText(f, nm))
  return [...items, ...fluids].join(', ') || 'nothing listed'
}

/** How many of the item being looked up this recipe makes (the expected number for those that come with a chance). */
export function yieldOf(recipe: Recipe, target: { id: string; meta: number; same?: readonly { id: string; meta: number }[] }): number {
  const is = (o: RecipeStack): boolean => o.alt === undefined && [target, ...(target.same ?? [])].some((t) => isProduct(o, t.id, t.meta))
  return recipe.out.reduce((n, o) => (is(o) ? n + o.n * (o.chance ?? 1) : n), 0)
}

/** GregTech's marks for where a recipe has to run, kept in the recipe's special value. */
const PLACE_NEEDED: Readonly<Record<number, string>> = { [-100]: 'needs low gravity', [-200]: 'needs a cleanroom', [-300]: 'needs a cleanroom and low gravity' }

/**
 * A recipe's special value in words. The number means something different for each kind of machine: the coil heat
 * of a blast furnace, a place the recipe has to run in; where its meaning isn't known here, the number is given as
 * it is.
 */
function specialText(recipe: Recipe): string {
  const value = recipe.special!
  if (/blast/i.test(recipe.handler.key)) return `coil heat ${value} K`
  return PLACE_NEEDED[value] ?? `special value ${value}`
}

export function recipeLine(recipe: Recipe, nm: Namer, opts: LineOptions = {}): string {
  const slots = mergedSlots(recipe.in)
  if (recipe.handler.key === VENDING_HANDLER) {
    return `#${recipe.ref}: ${slots.map((s) => `${quantity(s.n)}× ${slotName(s, nm, true)}`).join(' + ') || 'no NEI inputs'} → ${outputText(recipe, nm)} [NEI trade requirements, including any retained items; native trade rules distinguish consumed inputs from nonConsumedItems]`
  }
  const consumed = slots.filter((s) => s.n > 0 && !isTool(s))
  const machine = recipe.handler.gregtech
  const have = (s: RecipeSlot): string => (opts.have ? ` (you carry ${opts.have.ofSlot(s, machine)})` : '')
  // A material part named in a machine recipe: other items under the same ore dictionary name can be put in too,
  // which is stated so it doesn't believe only this id will do
  const orAny = (s: RecipeSlot): string => {
    if (!machine || s.kind !== 'item') return ''
    const same = nm.interchangeable(s.id, s.meta)
    return same ? ` (or any ${same.ore})` : ''
  }
  const parts = [...consumed.map((s) => `${quantity(s.n)}× ${slotName(s, nm, true)}${orAny(s)}${have(s)}`), ...recipe.fin.map((f) => `${fluidText(f, nm)}`)]
  const needs: string[] = []
  for (const s of slots) {
    if (circuitOf(s) !== undefined) needs.push(`programmed circuit ${circuitOf(s)}`)
    else if (isTool(s)) needs.push(`tool ${slotName(s, nm, true)}${have(s)} (may wear out or be consumed)`)
    else if (s.n === 0) needs.push(`${slotName(s, nm, true)}${have(s)} (stays in the machine, not used up)`)
  }
  let line = `#${recipe.ref}: ${parts.join(' + ') || 'nothing consumed'}${needs.length > 0 ? `; needs ${needs.join(', ')}` : ''} → ${outputText(recipe, nm)}`
  if (opts.target) {
    const made = yieldOf(recipe, opts.target)
    if (made > 0 && made !== 1) {
      const each = [...consumed.map((s) => `${quantity(s.n / made)} ${slotName(s, nm, false)}`), ...recipe.fin.map((f) => fluidText(f, nm, made))]
      if (each.length > 0) line += ` (per ${nm.name(opts.target.id, opts.target.meta)}: ${each.join(' + ')})`
    }
  }
  const power: string[] = []
  if (recipe.eut !== undefined) power.push(`${tierOf(recipe.eut)} (${recipe.eut} EU/t)`)
  if (recipe.ticks !== undefined) power.push(seconds(recipe.ticks))
  if (recipe.special !== undefined) power.push(specialText(recipe))
  if (recipe.handler.grid) power.push(isHandCraft(recipe) ? (fitsPocketGrid(recipe) ? 'fits your 2x2 grid' : 'needs a crafting table (3x3)') : 'grid too big for you')
  // Those the game marks as "for display in NEI": listed as usual with a tag, and what that means is said once at the
  // end of the result (FAKE_FACT)
  return `${power.length > 0 ? `${line} — ${power.join(', ')}` : line}${recipe.fake ? ` ${FAKE_TAG}` : ''}`
}

/** The tag after a recipe line and what it means (GregTech's mFakeRecipe: recipes for display in NEI). */
export const FAKE_TAG = '[NEI display]'
export const FAKE_FACT = `${FAKE_TAG}: shown in NEI for display; the machine finds what to make its own way, not by matching this exact line (a cutting machine shows one line per coolant). process_items can try them like any other.`

// ── Finding items ──

/** How a fluid is written for the model: name plus registry name (recipe lookups accept both). */
export const fluidLabel = (f: FluidInfo): string => `${gameName(f)} [fluid ${f.fluid}]`

/** A thing's recipes together with those of the other forms it goes by: each once, in the recipe book's order. */
function mergedRefs(own: readonly number[], others: readonly (readonly number[])[]): number[] {
  return others.length === 0 ? [...own] : [...new Set([...own, ...others.flat()])].sort((a, b) => a - b)
}

/** The fluid with this registry name, otherwise those with exactly this name. */
export function fluidsNamed(fluids: FluidTable | undefined, text: string): readonly FluidInfo[] {
  const direct = fluids?.get(text)
  return direct ? [direct] : (fluids?.search(text).exact ?? [])
}

/** The one fluid this text names, or why it is none. */
export function fluidNamed(fluids: FluidTable | undefined, text: string): FluidInfo | { error: string } {
  const found = fluidsNamed(fluids, text)
  if (found.length === 1) return found[0]!
  return { error: found.length === 0 ? `No fluid is named "${text}": give its internal name (find_item shows it in brackets).` : `${found.length} fluids are named "${text}": ${found.map(fluidLabel).join(', ')}. Give the internal name in the brackets.` }
}

/**
 * Recipes that make (or use) this fluid: GregTech's pages have it in fout / fin; other pages draw fluids as "fluid
 * display" items, which count too.
 */
export function fluidRefs(recipes: RecipeBook, fluids: FluidTable | undefined, fluid: string, which: 'makes' | 'uses'): number[] {
  const display = fluids?.displayItems(fluid) ?? []
  return which === 'makes'
    ? mergedRefs(recipes.makesFluid(fluid), display.map((d) => recipes.makesOf(d.id, d.meta)))
    : mergedRefs(recipes.usesFluid(fluid), display.map((d) => recipes.usesOf(d.id, d.meta)))
}

/** At most this many fluids are listed by find_item at a time. */
const FLUIDS_SHOWN = 8

/**
 * Fluids found along with items: a fluid isn't an item, but it is often what the owner means or what a machine holds.
 */
function fluidLines(fluids: FluidTable, recipes: RecipeBook | undefined, found: readonly FluidInfo[]): string[] {
  const lines = found.slice(0, FLUIDS_SHOWN).map((f) => {
    const facts = recipes ? `: ${fluidRefs(recipes, fluids, f.fluid, 'makes').length} recipe(s) make it; used in ${fluidRefs(recipes, fluids, f.fluid, 'uses').length}` : ''
    const other = otherName(f)
    return `- ${fluidLabel(f)}${other ? ` (${other})` : ''}${facts}`
  })
  if (found.length > FLUIDS_SHOWN) lines.push(`- … and ${found.length - FLUIDS_SHOWN} more fluid(s): add a word to narrow it`)
  return lines
}

const FLUID_HOW = 'A fluid is not an item: find_recipes takes it as "query" all the same, by its name or the internal name in the brackets: how it is made, and with "uses": true what takes it.'

/**
 * When a page of find_item has no more than this many items, each comes with its tooltip and "the guide has a page on
 * this"; with more they don't, and the end says how to see it for one of them.
 */
export const FEW_ITEMS = 5
/**
 * With two or more items on a page, each screen of a tooltip gives at most this many lines (all of them when there is
 * only one item).
 */
const TIP_LINES_SHOWN = 12

const TIP_SCREENS = [
  ['tip', 'tooltip'],
  ['shift', 'tooltip while Shift is held (it replaces the lines above)'],
  ['ctrl', 'tooltip while Ctrl is held (it replaces the lines above)'],
] as const

/** Who saw the tooltips: a fact, said once at the end of results that have them. */
export const TOOLTIP_FACT =
  'Tooltips are those of a fresh sample of the item: lines about charge, stored amount, bindings or a tool\'s level are the sample\'s, not those of the one you hold.'

/**
 * An item's tooltip as a few lines indented below it: the three screens are separate, each labeled; leading spaces
 * are kept (what follows the bar is the line itself).
 */
function tooltipLines(tooltip: ItemTooltip, item: { id: string; meta: number }, whole: boolean): string[] {
  const out: string[] = []
  for (const [key, label] of TIP_SCREENS) {
    const lines = tooltip[key]
    if (lines === undefined || (key === 'tip' && lines.length === 0)) continue
    const shown = whole ? lines : lines.slice(0, TIP_LINES_SHOWN)
    out.push(`    ${label}:`, ...shown.map((line) => `      | ${line}`))
    if (shown.length < lines.length) out.push(`      | … ${lines.length - shown.length} more line(s): find_item {query: "${item.id}/${item.meta}"} gives all of it`)
  }
  return out
}

/**
 * The other data find_item uses: chisel groups, fluid table, in-game guide, item tooltips. What isn't available is
 * simply absent from the result.
 */
export interface ItemExtras {
  carving?: CarvingBook | undefined
  fluids?: FluidTable | undefined
  guide?: GuideBook | undefined
  tooltips?: TooltipTable | undefined
}

/**
 * Finds items. query: words in the name, id or ore dictionary names; tip: words in the tooltip (searched separately
 * from the name; when both are given, both have to match).
 * When query is exactly an item's id/meta, it is that one item (items are written that way everywhere else).
 */
export function findItemLocal(items: ItemTable, recipes: RecipeBook | undefined, input: { query?: string; tip?: string; page?: number; limit?: number }, extras: ItemExtras = {}): ToolResult | string {
  const { carving, fluids, guide, tooltips } = extras
  const query = (input.query ?? '').trim()
  const tip = (input.tip ?? '').trim()
  if (query.length < 1 && tip.length < 1) return fail('Give a word of the name (Chinese, English, an id or an ore-dictionary name) as "query", or words of its tooltip as "tip".')
  if (tip.length > 0 && !tooltips) return fail('This brain has no tooltips of the items: its packdata has none. "query" searches names.')
  const limit = input.limit ?? ITEMS_PER_PAGE
  const page = Math.max(1, input.page ?? 1)
  const offset = (page - 1) * limit

  let hits: PackItemInfo[]
  let total: number
  /** When searching by tooltip: which line matched for each item. */
  const matched = new Map<string, TooltipHit>()
  // An item id can contain spaces and bars; what follows the last slash is the meta
  const exact = /^(\S.*:.*\S)\/(\d+)$/.exec(query)
  const one = exact ? items.get(exact[1]!, Number(exact[2])) : undefined
  if (tip.length > 0) {
    for (const hit of tooltips!.search(tip)) matched.set(`${hit.id}/${hit.meta}`, hit)
    // When a name is given too, both have to match, sorted by how close the name is; with only a tooltip given, in
    // the item table's order
    const named = query.length > 0 ? (one ? [one] : items.search(query, { limit: Number.MAX_SAFE_INTEGER }).hits).filter((i) => matched.has(itemKey(i))) : [...matched.values()].map((h) => items.get(h.id, h.meta) ?? { id: h.id, meta: h.meta, name: itemKey(h) })
    total = named.length
    hits = named.slice(offset, offset + limit)
  } else if (one) {
    total = 1
    hits = page === 1 ? [one] : []
  } else {
    const found = items.search(query, { limit, offset })
    hits = found.hits
    total = found.total
  }

  // Fluids whose name matches (display, English and internal names all count) are listed at the end of the first
  // page. Searches by tooltip ignore fluids (they have no tooltip)
  const liquid = fluids && query.length > 0 && tip.length === 0 ? fluids.search(query) : { exact: [], partial: [] }
  const liquids = [...liquid.exact, ...liquid.partial]
  const fluidPart = fluids && liquids.length > 0 && page === 1 ? [`Fluids matching "${query}" (${liquids.length}):`, ...fluidLines(fluids, recipes, liquids), FLUID_HOW] : []
  const what = tip.length > 0 ? `"${tip}" in ${query.length > 0 ? `its tooltip and "${query}" in its name` : 'its tooltip'}` : `"${query}"`
  if (total === 0) {
    if (fluidPart.length > 0) return { content: [`No item matches "${query}".`, ...fluidPart].join('\n'), keepWhole: true }
    if (tip.length > 0) return `No item has ${what} (every word must be there; a tooltip is the text a player reads hovering over the item).${query.length > 0 ? ` ${matched.size} item(s) have "${tip}" in their tooltip under any name.` : ''}`
    // Nothing matched: list names that differ by only a character or two (misremembered or mistyped)
    const near = [...items.closest(query, 5).map((i) => `${gameName(i)} [${itemKey(i)}]`), ...(fluids?.closest(query, 5) ?? []).map(fluidLabel)]
    return `No item or fluid matches "${query}".${near.length > 0 ? ` Names one or two characters away: ${near.join(', ')}.` : ''} Try fewer or other words: part of the Chinese name, of the English name, of the id, or an ore-dictionary name such as plateSteel.`
  }
  if (hits.length === 0) return fail(`${what} matches ${total} item(s): there is no page ${page} (${Math.ceil(total / limit)} page(s)).`)
  // The other name is included only when it helps: display names repeat on this page, or the search was in the other
  // language
  // (In English the other name is the Chinese one, shown when English names repeat or the query is in Chinese.)
  const names = new Map<string, number>()
  for (const h of hits) names.set(gameName(h), (names.get(gameName(h)) ?? 0) + 1)
  const asked = query.toLowerCase()
  const inOther = englishNames() ? /[^\x00-\x7f]/.test(query) : /[a-z]{2}/i.test(query)
  // With few items each comes with its tooltip and "the guide has a page on this"; with many they don't, and the end
  // says how many have one and how to see it for one of them
  const few = hits.length <= FEW_ITEMS
  let tipsShown = false
  const lines = hits.flatMap((h) => {
    const other = otherName(h)
    const en = other && (names.get(gameName(h))! > 1 || (inOther && other.toLowerCase().includes(asked.split(/\s+/)[0]!))) ? ` (${other})` : ''
    // NEI's "fluid display" items can't be held in the hand: they are the picture that stands for a fluid on the
    // recipe screen. Say which fluid it is instead of "no recipe"
    const pictured = fluids?.ofDisplayItem(h.id, h.meta)
    if (pictured !== undefined) {
      const which = pictured.length > 0 ? `the fluid ${pictured.map(fluidLabel).join(' or ')}` : 'a fluid no recipe in the book handles'
      return [`- ${gameName(h)} [${itemKey(h)}]${en}: not an item you can hold — NEI's picture of ${which}`]
    }
    const facts: string[] = []
    if (recipes) {
      const made = recipes.makesOf(h.id, h.meta).length
      const used = recipes.usesOf(h.id, h.meta, h.ores).length
      facts.push(made > 0 ? `${made} recipe(s) make it` : 'no recipe makes it', used > 0 ? `used in ${used}` : 'used in none')
    }
    if (h.ores && h.ores.length > 0) facts.push(`ore names: ${h.ores.slice(0, 4).join(', ')}${h.ores.length > 4 ? ` +${h.ores.length - 4}` : ''}`)
    // Chisel groups: written out when it is a member of one (the recipe book often has no way to make such things)
    const groups = (carving?.groupsOf(h.id, h.meta) ?? []).map((m) => `"${m.group.group}"`)
    if (groups.length > 0) facts.push(`chisel group ${groups.join(', ')}`)
    if (h.variants) facts.push(`${h.variants} variants that differ only in their data (same id/meta)`)
    // The in-game guide has a page on it: write the page's name and how to read it
    const guidePage = few ? guideNote(guide, h.id, h.meta) : undefined
    if (guidePage !== undefined) facts.push(guidePage)
    const tooltip = tooltips?.get(h.id, h.meta)
    // Many items, found by tooltip: give only the line that matched
    const hit = matched.get(itemKey(h))
    if (!few && hit && hit.line.length > 0) facts.push(`tooltip${hit.screen === 'tip' ? '' : ` while ${hit.screen === 'shift' ? 'Shift' : 'Ctrl'} is held`} has: "${hit.line.trim()}"`)
    const head = `- ${gameName(h)} [${itemKey(h)}]${en}${facts.length > 0 ? `: ${facts.join('; ')}` : ''}`
    if (!few || !tooltip) return [head]
    tipsShown = true
    return [head, ...tooltipLines(tooltip, h, hits.length === 1)]
  })
  const first = offset + 1
  const head =
    total > hits.length
      ? `${what} matches ${total} items; these are ${first}–${first + hits.length - 1}${tip.length > 0 && query.length === 0 ? '' : ', most alike first'} (page ${page} of ${Math.ceil(total / limit)}). Add a word to narrow it, or ask for the next page.`
      : `${what} matches ${total} item(s)${tip.length > 0 && query.length === 0 ? '' : ', most alike first'}.`
  const tail: string[] = []
  if (tipsShown) tail.push(TOOLTIP_FACT)
  const unitNote = hits.map((h) => {
    const tooltip = tooltips?.get(h.id, h.meta)
    return gtFluidUnitNote(h.id, TIP_SCREENS.flatMap(([key]) => tooltip?.[key] ?? []))
  }).find((note) => note !== undefined)
  if (unitNote) tail.push(unitNote)
  if (!few) {
    const inGuide = guide ? hits.filter((h) => guide.about(h.id, h.meta).length > 0).length : 0
    if (inGuide > 0) tail.push(`${inGuide} of these have a page in the in-game guide: read_guide {query: "id/meta"} lists the pages about one.`)
    if (tooltips && hits.some((h) => tooltips.get(h.id, h.meta) !== undefined)) tail.push(`Tooltips are given when ${FEW_ITEMS} or fewer items are listed: find_item {query: "<id/meta>"} is that one item.`)
  }
  // data: the items on this page, each with its complete tooltip (all three screens, uncut)
  const data = {
    total,
    page,
    pages: Math.ceil(total / limit),
    ...(unitNote ? { unitNotes: [unitNote] } : {}),
    items: hits.map((h) => {
      const tooltip = tooltips?.get(h.id, h.meta)
      return { id: h.id, meta: h.meta, name: gameName(h), ...(h.en !== undefined ? { en: h.en } : {}), ...(h.ores && h.ores.length > 0 ? { ores: h.ores } : {}), ...(tooltip ? { tooltip } : {}) }
    }),
  }
  return { content: [head, ...lines, ...fluidPart, ...tail].join('\n'), data, keepWhole: true }
}

// ── How something is made and used ──

interface Way {
  handler: RecipeHandler
  /** The recipes of this way (exact duplicates removed when looking up how something is made). */
  recipes: Recipe[]
}

/** What find_recipes is asked: one thing, and the filters that narrow its recipes. */
export interface RecipeQuery {
  /** An item id (with /meta), a name, a fluid's name or internal name, or a recipe # number. */
  query: string
  /** The recipes that take it, in place of those that make it. */
  uses?: boolean
  way?: string
  /** Only recipes with an ingredient whose name, id or ore name contains this. */
  input?: string
  /** Only recipes with a product whose name or id contains this. */
  output?: string
  /** Only recipes that set this programmed circuit number. */
  circuit?: number
  /** Only recipes a machine of this voltage tier can run. */
  maxTier?: string
  /** Only ways a machine or crafting table near the bot can do now. */
  runnable?: boolean
  /** Only recipes whose item ingredients the bot carries. */
  have?: boolean
  sort?: RecipeOrder
  page?: number
  /** How many recipes a page holds. */
  limit?: number
  machine?: BlockPos
  tier?: string
}

export const RECIPE_ORDERS = ['time', 'power', 'yield'] as const
type RecipeOrder = (typeof RECIPE_ORDERS)[number]

/** What is being asked about: an item, or a fluid. */
export type Asked = { kind: 'item'; id: string; meta: number; info?: PackItemInfo; label: string; note: string } | { kind: 'fluid'; fluid: FluidInfo; label: string; note: string }
/** What a query names: a thing, or one recipe by its number. */
export type Named = Asked | { kind: 'recipe'; recipe: Recipe }

/** The programmed circuit number this recipe sets (undefined when there is none). */
function circuitNumber(r: Recipe): number | undefined {
  return r.in.map(circuitOf).find((c) => c !== undefined)
}

/** A fluid to choose among several, with how many recipes it has. */
const fluidChoice = (recipes: RecipeBook, fluids: FluidTable | undefined, f: FluidInfo): string =>
  `${fluidLabel(f)} (${fluidRefs(recipes, fluids, f.fluid, 'makes').length} recipe(s) make it, ${fluidRefs(recipes, fluids, f.fluid, 'uses').length} use it)`

/** Several fluids listed in one sentence, each with how many recipes it has (to choose from). */
function fluidChoices(recipes: RecipeBook, fluids: FluidTable, list: readonly FluidInfo[]): string {
  const shown = list.slice(0, 12).map((f) => fluidChoice(recipes, fluids, f))
  return `${shown.join('; ')}${list.length > 12 ? `; and ${list.length - 12} more` : ''}`
}

/** How many things a name that fits several is answered with, to choose from. */
const CHOICES_SHOWN = 12

/**
 * The parameter a query was written in and what its tool reads there, so that a refusal names that parameter and
 * only the forms it takes. where: the parameter as the model wrote it (query, items[2], trigger.query).
 */
export interface AskedAs {
  where: string
  /** Items are read there (default true). */
  items?: boolean
  fluids?: boolean
  /** A recipe # number is read there. */
  recipes?: boolean
  /** An ore-dictionary name is read there (by the caller, before the resolver). */
  ores?: boolean
}

/** find_recipes' own "query": every form. */
const ANY_QUERY: AskedAs = { where: 'query', fluids: true, recipes: true }

/** The forms a parameter takes, as one phrase: "an item id (id/meta), a Chinese or English name, or …". */
export function formsOf(as: AskedAs): string {
  const items = as.items !== false
  const forms = [
    items && 'an item id (id/meta)',
    as.ores === true && 'an ore-dictionary name',
    items && (as.fluids === true ? 'a Chinese or English name' : 'an item\'s Chinese or English name'),
    as.fluids === true && (items ? 'a fluid\'s internal name' : 'a fluid\'s name or its internal name'),
    as.recipes === true && 'a recipe # number',
  ].filter((form): form is string => typeof form === 'string')
  return forms.length > 1 ? `${forms.slice(0, -1).join(', ')}${forms.length > 2 ? ',' : ''} or ${forms.at(-1)}` : (forms[0] ?? '')
}

/**
 * Recognizes what a query names, in this order: a recipe number (#123), a fluid's internal name, an item id (with
 * /meta, or alone for meta 0), then a name of an item or fluid.
 * A name is that thing when exactly one item or fluid is called that, or when it is the only match; several are
 * listed to choose from.
 * When an id is NEI's "fluid display" item, the fluid is what is really being asked about.
 */
export function resolveAsked(packdata: PackData, recipes: RecipeBook, query: string, nm: Namer, as: AskedAs = ANY_QUERY): Named | ToolResult {
  const text = query.trim()
  const takes = `"${as.where}" takes ${formsOf(as)}`
  if (text.length === 0) return fail(`Give "${as.where}": ${formsOf(as)}.`)
  const number = /^#?(\d+)$/.exec(text)
  if (number) {
    if (as.recipes !== true) return fail(`"${text}" is a number, not a thing: ${takes}.`)
    const recipe = recipes.get(Number(number[1]))
    return recipe ? { kind: 'recipe', recipe } : fail(`There is no recipe #${number[1]}.`)
  }
  const wantsItems = as.items !== false
  const wantsFluids = as.fluids === true
  const { fluids, items } = packdata
  const asFluid = (fluid: FluidInfo, note = ''): Asked => ({ kind: 'fluid', fluid, label: fluidLabel(fluid), note })
  const asItem = (item: { id: string; meta: number; info?: PackItemInfo }): Asked => ({ kind: 'item', ...item, label: nm.label(item.id, item.meta), note: '' })
  const direct = fluids?.get(text)
  if (direct) return asFluid(direct)
  // An item id can contain spaces and bars; what follows the last slash is the meta
  const withMeta = /^(\S.*:.*\S)\/(\d+)$/.exec(text)
  const id = withMeta ? withMeta[1]! : /^[^\s:]+:\S+$/.test(text) ? text : undefined
  if (id !== undefined) {
    const meta = withMeta ? Number(withMeta[2]) : 0
    const pictured = fluids?.ofDisplayItem(id, meta)
    if (fluids && pictured !== undefined && pictured.length > 0) {
      const picture = nm.label(id, meta)
      if (pictured.length === 1) return asFluid(pictured[0]!, ` (${picture} is NEI's picture of this fluid, not an item you can hold: this is about the fluid itself.)`)
      return fail(`${picture} is NEI's picture of a fluid, not an item you can hold, and ${pictured.length} fluids have that name: ${fluidChoices(recipes, fluids, pictured)}. ${wantsFluids ? `Ask with the internal name in the brackets as "${as.where}".` : `${takes}.`}`)
    }
    const item = resolveItem(recipes, { id, meta }, nm, packdata.carving)
    return 'content' in item ? item : asItem(item)
  }
  const lower = text.toLowerCase()
  const liquid = (wantsFluids ? fluids?.search(text) : undefined) ?? { exact: [], partial: [] }
  // NEI's picture of a fluid is an item with the fluid's name: the fluid itself is found below, so the picture is
  // not a second thing to choose from
  const searched = (wantsItems ? items?.search(text, { limit: CHOICES_SHOWN }) : undefined) ?? { hits: [], total: 0 }
  const hits = searched.hits.filter((i) => !fluids?.ofDisplayItem(i.id, i.meta)?.length)
  const found = { hits, total: searched.total - (searched.hits.length - hits.length) }
  const called = found.hits.filter((i) => i.name.toLowerCase() === lower || (i.en ?? '').toLowerCase() === lower)
  const one = (list: readonly PackItemInfo[], flows: readonly FluidInfo[]): Asked | undefined =>
    list.length + flows.length !== 1 ? undefined : list[0] ? asItem({ id: list[0].id, meta: list[0].meta, info: list[0] }) : asFluid(flows[0]!)
  const exact = one(called, liquid.exact)
  if (exact) return exact
  const named = called.length + liquid.exact.length > 0
  const [list, flows, total] = named ? [called, liquid.exact, called.length + liquid.exact.length] : [found.hits, liquid.partial, found.total + liquid.partial.length]
  if (total === 0) {
    const near = [...((wantsItems ? items?.closest(text) : undefined) ?? []).map((i) => nm.label(i.id, i.meta)), ...((wantsFluids ? fluids?.closest(text) : undefined) ?? []).map(fluidLabel)]
    return fail(`Nothing is named "${text}".${near.length > 0 ? ` Names one or two characters away: ${near.join(', ')}.` : ''} ${takes}; find_item searches by words and tooltip.`)
  }
  const only = named ? undefined : found.total + liquid.partial.length === 1 ? one(found.hits, liquid.partial) : undefined
  if (only) return only
  const shown = [...list.map((i) => nm.label(i.id, i.meta)), ...flows.map((f) => fluidChoice(recipes, fluids, f))].slice(0, CHOICES_SHOWN)
  return fail(`${total} things ${named ? 'are named' : 'match'} "${text}": ${shown.join('; ')}${total > shown.length ? `; and ${total - shown.length} more (find_item pages through them)` : ''}. Ask again with one of them as "${as.where}": the ${[wantsItems && 'id/meta', wantsFluids && (wantsItems ? 'a fluid\'s internal name' : 'internal name')].filter(Boolean).join(', or ')}, from the brackets.`)
}

/**
 * Picks ways by the word the model gave: first as a page's number, then as a page name, then by whether the number or
 * page name contains it.
 */
function pickWays<T extends { handler: RecipeHandler }>(ways: readonly T[], asked: string): T[] {
  const text = asked.trim().toLowerCase()
  const exact = ways.filter((w) => w.handler.key.toLowerCase() === text)
  if (exact.length > 0) return exact
  const named = ways.filter((w) => w.handler.name.toLowerCase() === text)
  if (named.length > 0) return named
  return ways.filter((w) => w.handler.key.toLowerCase().includes(text) || w.handler.name.toLowerCase().includes(text))
}

/** How the model should write this way: the page name, or the page's number when several pages share the name. */
function wayLabel(h: RecipeHandler, all: readonly { handler: RecipeHandler }[]): string {
  return all.filter((w) => w.handler.name === h.name).length > 1 ? h.key : h.name
}

function slotMatches(slot: RecipeSlot, text: string, nm: Namer): boolean {
  const hit = (id: string, meta: number): boolean => {
    const item = nm.item(id, meta)
    return `${id}/${meta}`.toLowerCase().includes(text) || (item !== undefined && (item.name.toLowerCase().includes(text) || (item.en ?? '').toLowerCase().includes(text)))
  }
  if (slot.kind === 'item') return hit(slot.id, slot.meta)
  if (slot.kind === 'ore' && slot.ore.toLowerCase().includes(text)) return true
  return slot.any.some(([id, meta]) => hit(id, meta))
}

function resolveItem(recipes: RecipeBook, input: { id: string; meta?: number }, nm: Namer, carving?: CarvingBook): { id: string; meta: number; info?: PackItemInfo } | ToolResult {
  const id = input.id.trim()
  const meta = input.meta ?? 0
  const info = nm.item(id, meta)
  // Neither the item table, the recipe book nor the chisel groups have this id/meta: most likely it was mistyped
  if (!info && recipes.makesOf(id, meta).length === 0 && recipes.usesOf(id, meta).length === 0 && (carving?.groupsOf(id, meta).length ?? 0) === 0) {
    return fail(`No item ${itemKey({ id, meta })} is known. Get the exact id and meta with find_item (many GregTech items share one id and differ only in meta).`)
  }
  return info ? { id, meta, info } : { id, meta }
}

function pageOf<T>(list: readonly T[], page: number | undefined, size: number): { shown: T[]; page: number; pages: number; first: number } | undefined {
  const pages = Math.max(1, Math.ceil(list.length / size))
  const p = Math.max(1, page ?? 1)
  if (p > pages) return undefined
  return { shown: list.slice((p - 1) * size, p * size), page: p, pages, first: (p - 1) * size + 1 }
}

/** Which of the recipes a page has. */
function rangeText(paged: NonNullable<ReturnType<typeof pageOf>>, total: number): string {
  return total > paged.shown.length ? `recipes ${paged.first}–${paged.first + paged.shown.length - 1} of ${total} (page ${paged.page} of ${paged.pages})` : `${total} recipe(s)`
}

async function carriedNow(ctx: ToolContext, items: ItemTable | undefined): Promise<Carried | undefined> {
  const status = await unlessRefused(() => ctx.bridge.botStatus(ctx.botName))
  return !status || status.online === false ? undefined : carried(status.inventory ?? [], items)
}

async function overclockNote(ctx: ToolContext, r: Recipe, input: RecipeQuery): Promise<string> {
  if (!input.machine && !input.tier) return ''
  if (!r.handler.key.startsWith('gt.recipe.') || !r.eut || !r.ticks || r.fake) return ' [overclock unavailable: not a GT base recipe with known EU/t and ticks, or an NEI display-only recipe]'
  const { eut, ticks } = r
  return answered(async () => {
    const oc = await ctx.bridge.recipeOverclock({ bot: ctx.botName, recipeKey: r.handler.key, eut, ticks, ...(input.machine ? { machine: input.machine } : { tier: input.tier! }) })
    if (oc.unavailable) return ` [overclock unavailable: ${oc.unavailable}]`
    if (oc.ticks === undefined || oc.eut === undefined) return ' [overclock unavailable: game returned no calculation]'
    return ` [NEI prediction: ${oc.ticks} ticks (${oc.ticks / 20} s), ${oc.eut} EU/t; ${oc.scope}; source: ${oc.source}]`
  }, (e) => (e instanceof BridgeError ? ` [overclock unavailable: ${e.message}]` : undefined))
}

/** What a lookup starts from: the local tables and the thing asked about. */
interface Lookup {
  items: ItemTable | undefined
  recipes: RecipeBook
  packdata: PackData
  nm: Namer
  /** The names for the recipe lines of this result: the thing asked about is already named, in its first line. */
  once: Namer
  asked: Asked
  /** The item asked about; empty for a fluid. */
  target: { id: string; meta: number }
  /**
   * Chisel: a member of a group can be carved from (or into) another one of the group. That isn't a recipe and the
   * recipe book doesn't have it, so it is truthfully listed separately.
   */
  carve: ReturnType<typeof chiselMatches>
}

function lookUp(packdata: PackData, recipes: RecipeBook, nm: Namer, asked: Asked, which: 'made' | 'uses'): Lookup {
  const target = asked.kind === 'item' ? asked : { id: '', meta: 0 }
  const carve = asked.kind === 'item' ? chiselMatches(packdata.carving, { id: asked.id, meta: asked.meta, ores: asked.info?.ores ?? [] }, which) : []
  const once = idsOnce(nm)
  if (asked.kind === 'item') once.label(asked.id, asked.meta)
  return { items: packdata.items, recipes, packdata, nm, once, asked, target, carve }
}

const given = (text: string | undefined): string | undefined => text?.trim().toLowerCase() || undefined

/** Whether the recipes themselves are asked for (narrowed, ordered, or by page) and not the summary of the ways. */
const wantsRecipes = (input: RecipeQuery): boolean =>
  input.way !== undefined || given(input.input) !== undefined || given(input.output) !== undefined || input.circuit !== undefined || input.page !== undefined || input.limit !== undefined || input.have === true || input.sort !== undefined

/** Whether any filter looks into the recipes (the others only choose among the ways). */
const readsRecipes = (input: RecipeQuery): boolean => given(input.input) !== undefined || given(input.output) !== undefined || input.circuit !== undefined || input.maxTier !== undefined || input.have === true

/**
 * The filters that look into a recipe, as one test. have: what the bot carries, when "have" is asked for.
 */
function recipeTest(input: RecipeQuery, nm: Namer, have: Carried | undefined): (r: Recipe) => boolean {
  const ingredient = given(input.input)
  const product = given(input.output)
  const volts = voltsOf(input.maxTier)
  return (r) =>
    (input.circuit === undefined || circuitNumber(r) === input.circuit) &&
    (volts === undefined || r.eut === undefined || r.eut <= volts) &&
    (ingredient === undefined || r.in.some((s) => slotMatches(s, ingredient, nm)) || r.fin.some((f) => nm.fluidHas(f, ingredient))) &&
    (product === undefined || r.out.some((o) => slotMatches(productSlot(o), product, nm)) || r.fout.some((f) => nm.fluidHas(f, product))) &&
    (have === undefined || carries(r, have))
}

/** Whether the bot carries a recipe's item ingredients and tools (a fluid is in a tank, not on the bot). */
const carries = (r: Recipe, have: Carried): boolean => mergedSlots(r.in).every((s) => circuitOf(s) !== undefined || have.ofSlot(s, r.handler.gregtech) >= Math.max(1, s.n))

/** A list with the entries of a lower class first; inside a class they keep their order. */
function byClass<T>(list: readonly T[], classOf: (entry: T) => number): T[] {
  return list.map((entry, n) => ({ entry, n, c: classOf(entry) })).sort((a, b) => a.c - b.c || a.n - b.n).map((x) => x.entry)
}

/** The recipes in the order asked for; those the measure isn't known for come last, the rest keep the book's order. */
function ordered(list: readonly Recipe[], order: RecipeOrder | undefined, made: (r: Recipe) => number): Recipe[] {
  if (order === undefined) return [...list]
  const measure = (r: Recipe): number => (order === 'time' ? (r.ticks ?? Infinity) : order === 'power' ? (r.eut ?? Infinity) : -made(r))
  return list.map((r, n) => ({ r, n, m: measure(r) })).sort((a, b) => a.m - b.m || a.n - b.n).map((x) => x.r)
}

/** What the bot carries, for "have"; a sentence when that can't be told. */
async function carriedFor(ctx: ToolContext, input: RecipeQuery, items: ItemTable | undefined): Promise<Carried | ToolResult | undefined> {
  if (input.have !== true) return undefined
  return (await carriedNow(ctx, items)) ?? fail(`"have" needs what you carry, and ${ctx.botName} is not in the game world now.`)
}

/** What the filters asked for cannot be: a sentence, or undefined when they are fine. */
function filterTrouble(input: RecipeQuery): ToolResult | undefined {
  if (input.maxTier !== undefined && voltsOf(input.maxTier) === undefined) return fail(`"maxTier" is a voltage tier: ${TIERS.map(([name]) => name).join(', ')}.`)
  if (input.sort !== undefined && !RECIPE_ORDERS.includes(input.sort)) return fail(`"sort" is one of: ${RECIPE_ORDERS.join(', ')}.`)
  if (input.uses === true && input.sort === 'yield') return fail('"sort": "yield" orders the recipes that make a thing; with "uses" give "time" or "power".')
  return undefined
}

/** A way a machine or crafting table near the bot can do now, or that can be tried (see Availability.rank). */
const canDoNow = (a: Availability): boolean => a.rank <= 1

/** The list a map keeps under a key, a new one when it has none. */
function listIn<K, V>(map: Map<K, V[]>, key: K): V[] {
  const list = map.get(key) ?? []
  if (list.length === 0) map.set(key, list)
  return list
}

/** The filters of a lookup as its result repeats them. */
function scopeText(ways: readonly { handler: RecipeHandler }[], byWay: readonly { handler: RecipeHandler }[], input: RecipeQuery): string {
  return [
    byWay.length === ways.length ? '' : ` by ${byWay.map((w) => `"${wayLabel(w.handler, ways)}"`).join(', ')}`,
    given(input.input) ? ` with an ingredient containing "${input.input!.trim()}"` : '',
    given(input.output) ? ` with a product containing "${input.output!.trim()}"` : '',
    input.circuit !== undefined ? ` with programmed circuit ${input.circuit}` : '',
    input.maxTier !== undefined ? ` that a ${input.maxTier} machine can run` : '',
    input.have === true ? ' whose item ingredients you carry' : '',
    input.runnable === true ? ' that can be done near you now' : '',
    input.sort !== undefined ? `, ${{ time: 'shortest first', power: 'least EU/t first', yield: 'most made per run first' }[input.sort]}` : '',
  ].join('')
}

/** How many recipes a page of this lookup holds. */
const pageSize = (input: RecipeQuery): number => input.limit ?? RECIPES_PER_PAGE

const noPage = (input: RecipeQuery, count: number, scope: string): ToolResult => fail(`There is no page ${input.page}: ${count} recipe(s)${scope}, ${Math.ceil(count / pageSize(input))} page(s).`)

/** A way with its key when its name alone doesn't tell it from the others. */
const wayTitle = (h: RecipeHandler, all: readonly { handler: RecipeHandler }[]): string => (wayLabel(h, all) === h.name ? h.name : `${h.name} (way "${h.key}")`)

/** What a chisel makes of it, as entries of a list. */
const chiselEntries = (q: Lookup): string[] => chiselSummary(q.carve, q.target, q.asked.label, q.nm, 'uses').map((line) => (line.startsWith(' ') ? line : `- ${line}`))

/** What a query names, for those who need the thing and not its recipes; undefined when it names no one thing. */
export function thingNamed(packdata: PackData, query: string): { id: string; meta: number } | { fluid: string } | undefined {
  if (!packdata.recipes) return undefined
  const named = resolveAsked(packdata, packdata.recipes, query, namer(packdata.items, packdata.fluids))
  if ('content' in named || named.kind === 'recipe') return undefined
  return named.kind === 'item' ? { id: named.id, meta: named.meta } : { fluid: named.fluid.fluid }
}

export async function findRecipesLocal(ctx: ToolContext, input: RecipeQuery): Promise<ToolResult | string> {
  const packdata = ctx.packdata
  if (!packdata?.recipes) throw new Error('recipe book not loaded')
  const trouble = filterTrouble(input)
  if (trouble) return trouble
  const { recipes } = packdata
  const nm = namer(packdata.items, packdata.fluids)
  const asked = resolveAsked(packdata, recipes, input.query, nm)
  if ('content' in asked) return asked
  if (asked.kind === 'recipe') return oneRecipe(ctx, input, asked.recipe, nm, packdata.items)
  if (input.uses === true) return findUses(ctx, input, lookUp(packdata, recipes, nm, asked, 'uses'))
  const result = await findRecipesInBook(ctx, input, lookUp(packdata, recipes, nm, asked, 'made'))
  if ((typeof result !== 'string' && result.isError) || asked.kind !== 'item') return result
  const vending = recipes.makesOf(asked.id, asked.meta).some((ref) => recipes.handlerOfRecipe(ref)?.key === VENDING_HANDLER)
  const way = input.way?.toLowerCase()
  const h = recipes.handler(VENDING_HANDLER)
  if (!vending || (way && h && !h.name.toLowerCase().includes(way) && !h.key.toLowerCase().includes(way))) return result
  return withTradeRules(ctx, result, [{ id: asked.id, meta: asked.meta }])
}

/** One recipe by its number: everything it takes and gives, and how much of each ingredient is carried. */
async function oneRecipe(ctx: ToolContext, input: RecipeQuery, r: Recipe, nm: Namer, items: ItemTable | undefined): Promise<ToolResult> {
  const have = await carriedNow(ctx, items)
  const result: ToolResult = {
    content: [`Recipe #${r.ref}, by "${r.handler.name}":`, `${recipeLine(r, nm, have ? { have } : {})}${await overclockNote(ctx, r, input)}`, ...(r.fake ? [FAKE_FACT] : [])].join('\n'),
    data: { recipes: [recipeData(r, nm)] },
    keepWhole: true,
  }
  return r.handler.key === VENDING_HANDLER ? withTradeRules(ctx, result, r.out) : result
}

async function withTradeRules(ctx: ToolContext, result: ToolResult | string, products: { id: string; meta: number }[]): Promise<ToolResult> {
  const base: ToolResult = typeof result === 'string' ? { content: result } : result
  const notes: string[] = []
  const rules: unknown[] = []
  const seen = new Set<string>()
  for (const item of products) {
    const key = itemKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    try {
      const response = await ctx.bridge.recipeTradeRules(item)
      rules.push({ item, ...response })
      notes.push(`Server trade rules for ${key}: ${response.unavailable ?? response.scope}. Source: ${response.source}.`, ...response.trades.map((trade) => JSON.stringify(trade)))
    } catch (e) {
      if (!(e instanceof BridgeError)) throw e
      notes.push(`Trade rules for ${key} were not read: ${e.message}. The exported NEI ingredient list alone does not establish unlocks, non-consumed requirements or cooldown.`)
    }
  }
  if (notes.length > 0) notes.unshift('Vending exchanges are not processing recipes: use the machine\'s own trade interface. Static rules below do not mean this player can trade now. cooldownSeconds is real-time seconds; maxTrades -1 means no total trade limit. Currency values are the native currency units (not necessarily a count of high-denomination coins).')
  return { ...base, content: [base.content, ...notes].join('\n'), data: { ...(base.data as Record<string, unknown> | undefined), tradeRules: rules }, keepWhole: true }
}

async function findRecipesInBook(ctx: ToolContext, input: RecipeQuery, q: Lookup): Promise<ToolResult | string> {
  const { items, recipes, packdata, nm, once, asked, target, carve } = q
  const label = asked.label
  const carveData = carve.length > 0 ? { data: { item: { id: target.id, meta: target.meta, name: nm.name(target.id, target.meta) }, chisel: chiselData(carve, nm) } } : {}
  if (input.way !== undefined && isChiselWay(input.way) && carve.length > 0) return { content: chiselDetail(carve, target, label, nm), ...carveData, keepWhole: true }
  // Other ids under the same material part's ore dictionary name are the same thing: recipes that make them count too
  // (the blast furnace's dark steel ingot is EnderIO's id)
  const same = asked.kind === 'item' ? nm.interchangeable(asked.id, asked.meta) : undefined
  const twins = (same?.others ?? []).filter((o) => recipes.makesOf(o.id, o.meta).length > 0)
  const refs = asked.kind === 'fluid' ? fluidRefs(recipes, packdata.fluids, asked.fluid.fluid, 'makes') : mergedRefs(recipes.makesOf(target.id, target.meta), twins.map((o) => recipes.makesOf(o.id, o.meta)))
  if (refs.length === 0) {
    if (carve.length > 0) {
      return { content: [`No recipe in the recipe book makes ${label}. It is made another way:`, ...chiselSummary(carve, target, label, nm, 'made')].join('\n'), ...carveData, keepWhole: true }
    }
    // Only state whether the recipe book has it: it was read from this pack's NEI, which is no guarantee that "this
    // can't be made"
    if (asked.kind === 'fluid') return `The recipe book has no recipe that gives ${label}${asked.note}. "uses": true shows what takes it.`
    return `The recipe book has no recipe that makes ${label}. "uses": true shows what it is used for.`
  }
  // When looking up an item, "how much each product takes" follows each recipe; not for fluids (a recipe can make
  // several, and counting by any one of them would be wrong)
  const wanted = asked.kind === 'item' ? { target: { id: target.id, meta: target.meta, same: twins } } : {}
  const made = (r: Recipe): number =>
    asked.kind === 'item' ? yieldOf(r, wanted.target!) : r.fout.reduce((n, f) => n + fluidOptions(f).filter((c) => c.f === asked.fluid.fluid).reduce((mb, c) => mb + c.mb, 0), 0)
  const twinNote = `${asked.note}${twins.length > 0 ? ` Recipes that make ${twins.map((o) => once.label(o.id, o.meta)).join(', ')} are included: under the ore name ${same!.ore} it is the same thing (GregTech machines and "any ${same!.ore}" recipes take either).` : ''}`
  // Group by way, removing exact duplicates
  const byHandler = new Map<RecipeHandler, Recipe[]>()
  const seen = new Set<string>()
  let duplicates = 0
  for (const ref of refs) {
    const recipe = recipes.get(ref)
    if (!recipe) continue
    const sig = signature(recipe)
    if (seen.has(sig)) duplicates++
    else {
      seen.add(sig)
      listIn(byHandler, recipe.handler).push(recipe)
    }
  }
  const ways: Way[] = [...byHandler].map(([handler, list]) => ({ handler, recipes: list }))
  const total = ways.reduce((n, w) => n + w.recipes.length, 0)
  const merged = duplicates > 0 ? ` (${duplicates} exact duplicate(s) in the book are merged)` : ''

  // Narrowing: by way, by what the recipes hold, then by what can be done nearby
  let chosen = ways
  if (input.way !== undefined && input.way.trim().length > 0) {
    chosen = pickWays(ways, input.way)
    if (chosen.length === 0) return fail(`${label} is not made by any way matching "${input.way.trim()}". Its ways: ${ways.map((w) => `"${wayLabel(w.handler, ways)}" (${w.recipes.length})`).join(', ')}${carve.length > 0 ? `, "${t(CHISEL_WAY)}" (chisel group)` : ''}.`)
  }
  /** The ways "way" picked, before the other filters: what the result says the recipes are "by". */
  const byWay = chosen
  const have = await carriedFor(ctx, input, items)
  if (have !== undefined && 'content' in have) return have
  if (readsRecipes(input)) {
    const test = recipeTest(input, nm, have)
    chosen = chosen.map((w) => ({ ...w, recipes: w.recipes.filter(test) })).filter((w) => w.recipes.length > 0)
  }
  // The machines and crafting tables around, and what is carried: what can be done here and now comes first
  const around = await lookAround(ctx)
  if (around.error && input.runnable === true) return fail(`"runnable" needs a look at the machines and crafting tables around you, and that could not be done: ${around.error}.`)
  const judged = new Map<RecipeHandler, Availability>()
  if (!around.error) {
    // Other mods' machines and furnaces: the body doesn't know them, so the containers are scanned and recognized
    // by the recipe book
    if (chosen.some((w) => isMachineWay(w.handler))) await findOthers(ctx, around)
    for (const w of chosen) judged.set(w.handler, availability(w.handler, w.recipes, around))
  }
  /** Where a way can be done nearby; undefined when nowhere, or when the surroundings could not be read. */
  const near = (h: RecipeHandler): string | undefined => {
    const a = judged.get(h)
    return a && canDoNow(a) ? a.text : undefined
  }
  if (input.runnable === true) chosen = chosen.filter((w) => near(w.handler) !== undefined)
  const scope = scopeText(ways, byWay, input)
  const count = chosen.reduce((n, w) => n + w.recipes.length, 0)
  if (count === 0) return `No recipe for ${label}${scope}: ${total} recipe(s) in ${ways.length} way(s) without the filters (${ways.map((w) => `"${wayLabel(w.handler, ways)}" (${w.recipes.length})`).join(', ')}).`
  const narrowed = count < total ? ` (${total} recipe(s) in ${ways.length} way(s) without the filters)` : ''
  const carrying = have ?? (await carriedNow(ctx, items))
  /** 0: can be done nearby and its ingredients are carried; 1: one of the two; 2: neither. */
  const classOf = (r: Recipe): number => (near(r.handler) !== undefined ? 0 : 1) + (carrying && carries(r, carrying) ? 0 : 1)
  /** What is known about doing this recipe on the machines nearby. */
  const nearby = (r: Recipe): string => {
    if (around.error || wayKind(r.handler) !== 'machine') return ''
    const candidates = around.machines.filter((m) => runsWay(m, r.handler))
    const blocked = candidates.length > 0 && judged.get(r.handler)?.rank === 0 ? candidates.map((m) => machineProblems(m, r)) : []
    const cannot = blocked.length > 0 && blocked.every((p) => p.length > 0) ? ` [NOT on the machine(s) here: ${blocked[0]!.join(', ')}]` : ''
    return `${cannot}${fluidFact(r, candidates, nm)}`
  }
  const unchecked = input.runnable === true ? uncheckedNote(around) : []
  const BY_NUMBER = 'By # number: craft_item (hand crafting) or process_items (machine).'

  if (wantsRecipes(input) || input.machine || input.tier) {
    // The recipes themselves, in pages
    const all = chosen.flatMap((w) => w.recipes)
    const list = input.sort === undefined ? byClass(all, classOf) : ordered(all, input.sort, made)
    const paged = pageOf(list, input.page, pageSize(input))
    if (!paged) return noPage(input, list.length, scope)
    const lines = await Promise.all(paged.shown.map(async (r) => `${chosen.length > 1 ? `[${r.handler.name}] ` : ''}${recipeLine(r, once, { ...wanted, ...(carrying ? { have: carrying } : {}) })}${nearby(r)}${await overclockNote(ctx, r, input)}`))
    const shownWays = chosen.filter((w) => near(w.handler) !== undefined && paged.shown.some((r) => r.handler === w.handler))
    return {
      content: [
        `${label}${scope}: ${rangeText(paged, list.length)}${narrowed}${merged}.${twinNote}`,
        ...unchecked,
        ...shownWays.map((w) => `${wayTitle(w.handler, ways)}: ${near(w.handler)}`),
        ...lines,
        ...(paged.shown.some((r) => r.fake) ? [FAKE_FACT] : []),
        paged.shown.every((r) => r.handler.key === VENDING_HANDLER) ? 'These are vending exchanges, not craft_item/process_items recipes.' : BY_NUMBER,
      ].join('\n'),
      keepWhole: true,
    }
  }

  // Summary: how many recipes each way has and how much each product takes
  const sorted = byClass(chosen.map((w) => ({ ...w, recipes: byClass(w.recipes, classOf) })), (w) => Math.min(...w.recipes.map(classOf)))
  const lines: string[] = [`${label} can be made ${sorted.length} way(s), ${count} recipe(s) in all${scope}${narrowed}${merged}${carve.length > 0 ? ', and with a chisel (last entry)' : ''}.${twinNote} By way of making:`, ...unchecked]
  let anyFake = false
  sorted.slice(0, WAYS_SHOWN).forEach((w, n) => {
    const number = w.recipes.length
    const where = near(w.handler)
    lines.push(`${n + 1}. ${wayTitle(w.handler, ways)} — ${number} recipe(s)${where !== undefined ? `; ${where}` : ''}`)
    const shown = number <= WAY_RECIPES_SHOWN ? w.recipes : w.recipes.slice(0, 2)
    for (const r of shown) {
      if (r.fake) anyFake = true
      lines.push(`   ${recipeLine(r, once, wanted)}${nearby(r)}`)
    }
    if (number > shown.length) {
      lines.push(`   … ${number - shown.length} more recipe(s) of this way are not shown`)
    }
  })
  if (sorted.length > WAYS_SHOWN) {
    lines.push(`${sorted.length - WAYS_SHOWN} more way(s) are not shown: ${sorted.slice(WAYS_SHOWN).map((w) => `"${wayLabel(w.handler, ways)}" (${w.recipes.length})`).join(', ')}. Ask for one with "way".`)
  }
  if (carve.length > 0) {
    const [first, ...rest] = chiselSummary(carve, target, label, nm, 'made')
    lines.push(`${Math.min(sorted.length, WAYS_SHOWN) + 1}. ${first}`, ...rest)
  }
  if (anyFake) lines.push(FAKE_FACT)
  lines.push(BY_NUMBER)
  return { content: lines.join('\n'), ...carveData, keepWhole: true }
}

/**
 * A recipe as data, for programs (data.recipes of find_recipes). Ingredients with count 0 have to be put in but aren't
 * consumed (programmed circuits, molds).
 */
export function recipeData(r: Recipe, nm: Namer): Record<string, unknown> {
  const slot = (s: RecipeSlot): Record<string, unknown> => ({
    ...slotRef(s),
    name: slotName(s, nm, false),
    count: s.n,
  })
  const fluid = (f: RecipeFluid): Record<string, unknown> => ({
    fluid: f.f,
    name: nm.fluid(f),
    mb: f.mb,
    ...(f.chance !== undefined ? { chance: f.chance } : {}),
    ...(f.alt ? { alt: f.alt.map((c) => ({ fluid: c.f, name: nm.fluid(c), mb: c.mb })) } : {}),
  })
  return {
    recipe: r.ref,
    way: r.handler.name,
    ...(r.handler.key === VENDING_HANDLER ? { inputSemantics: 'NEI requirements, including retained items; see tradeRules inputs/nonConsumedItems for consumption' } : {}),
    in: mergedSlots(r.in).map(slot),
    out: r.out.map((o) => ({
      ...(o.alt ? { any: o.alt.map(([id, meta]) => idText(id, meta)) } : { id: idText(o.id, o.meta) }),
      name: productName(o, nm),
      count: o.n,
      ...(o.chance !== undefined ? { chance: o.chance } : {}),
      ...(o.sameAsInput ? { sameAsInput: true } : {}),
    })),
    ...(r.fin.length > 0 ? { fluidsIn: r.fin.map(fluid) } : {}),
    ...(r.fout.length > 0 ? { fluidsOut: r.fout.map(fluid) } : {}),
    ...(r.eut !== undefined ? { eut: r.eut } : {}),
    ...(r.ticks !== undefined ? { ticks: r.ticks } : {}),
    // Marked by the game as "for display in NEI" (see FAKE_FACT)
    ...(r.fake ? { fake: true } : {}),
  }
}

/** How many of a way's recipes are read to judge whether it can be done nearby (a way can have thousands). */
const WAY_RECIPES_JUDGED = 500

/**
 * Looks up uses ("uses": true). data (for programs): item or fluid is the thing asked about, total the number of
 * recipes that use it; with no filter, ways has how many recipes each way has (all ways, not only those listed in the
 * text); with a filter or a page, recipes has the recipes of this page.
 */
async function findUses(ctx: ToolContext, input: RecipeQuery, q: Lookup): Promise<ToolResult | string> {
  const { recipes, nm, once, asked } = q
  const have = await carriedFor(ctx, input, q.items)
  if (have !== undefined && 'content' in have) return have
  const test = recipeTest(input, nm, have)
  const base = await findIngredientUses(ctx, input, q, test)
  const performed = asked.kind === 'item' ? recipes.performedBy(asked.id, asked.meta) : []
  const chosen = input.way ? pickWays(performed, input.way) : performed
  const detail = listsUses(input)
  if (performed.length === 0 || (detail && chosen.length === 0)) return base
  // Preserve the ingredient-use fields; machine/catalyst recipes live in their own additive section.
  const { isError: ingredientFailed, ...ingredientResult } = base
  const lines = ['As a machine / NEI recipe catalyst (not consumed as an ingredient):']
  const ways = performed.map((w) => ({ way: w.handler.key, name: w.handler.name, recipes: w.refs.length }))
  let shown: Recipe[] = []
  let total = performed.reduce((n, w) => n + w.refs.length, 0)
  let page = 1, pages = 1
  let machineError: string | undefined
  if (detail) {
    const read = readsRecipes(input) || input.sort !== undefined
    const refs = chosen.flatMap((w) => w.refs)
    const list = read ? ordered(refs.flatMap((ref) => recipes.get(ref) ?? []).filter(test), input.sort, () => 0).map((r) => r.ref) : refs
    const paged = pageOf(list, input.page, pageSize(input))
    total = list.length
    if (!paged) {
      machineError = `There is no machine-recipe page ${input.page}: ${total} recipe(s).`
      page = input.page ?? 1
      pages = Math.max(1, Math.ceil(total / pageSize(input)))
      lines.push(machineError)
    } else {
      page = paged.page; pages = paged.pages
      shown = paged.shown.flatMap((ref) => recipes.get(ref) ?? [])
      lines.push(`${total} recipe(s); page ${page} of ${pages}.`, ...shown.map((r) => `[${r.handler.name}] ${recipeLine(r, once)}`))
    }
  } else {
    lines.push(...ways.map((w) => `- ${w.name}: ${w.recipes} recipe(s); way "${w.way}".`), 'Give way, input or output (a word of an ingredient or product), and page to inspect these machine recipes separately from ingredient uses.')
  }
  const machineHasResults = machineError === undefined && total > 0
  const result: ToolResult = {
    ...ingredientResult,
    ...(ingredientFailed && !machineHasResults ? { isError: true } : {}),
    content: [ingredientFailed ? `Ingredient-use section: ${base.content}` : base.content, ...lines].join('\n'),
    data: {
      ...(base.data as Record<string, unknown> | undefined),
      ...(ingredientFailed ? { ingredientError: base.content } : {}),
      performedBy: { total, ways, page, pages, recipes: shown.map((r) => recipeData(r, nm)), ...(machineError ? { error: machineError } : {}) },
    },
    keepWhole: true,
  }
  const products = shown.filter((r) => r.handler.key === VENDING_HANDLER).flatMap((r) => r.out)
  return products.length > 0 ? withTradeRules(ctx, result, products) : result
}

/** Whether the recipes that use a thing are listed (any filter, an order or a page) and not the summary of the ways. */
const listsUses = (input: RecipeQuery): boolean => wantsRecipes(input) || input.maxTier !== undefined || input.runnable === true

async function findIngredientUses(ctx: ToolContext, input: RecipeQuery, q: Lookup, test: (r: Recipe) => boolean): Promise<ToolResult> {
  const { recipes, packdata, nm, once, asked, target, carve } = q
  const label = asked.label
  // Machine recipes that name "another id of the same thing" also count as using it
  const refs = asked.kind === 'fluid'
    ? fluidRefs(recipes, packdata.fluids, asked.fluid.fluid, 'uses')
    : mergedRefs(recipes.usesOf(asked.id, asked.meta, asked.info?.ores ?? []), (nm.interchangeable(asked.id, asked.meta)?.others ?? []).map((o) => recipes.usesOf(o.id, o.meta)))
  // Which thing data is about: items in item, fluids in fluid
  const item = asked.kind === 'item' ? { item: { id: asked.id, meta: asked.meta, name: nm.name(asked.id, asked.meta) } } : { fluid: { ...asked.fluid, name: gameName(asked.fluid) } }
  const carveData = carve.length > 0 ? { chisel: chiselData(carve, nm) } : {}
  if (input.way !== undefined && isChiselWay(input.way) && carve.length > 0) return { content: chiselDetail(carve, target, label, nm), data: { ...item, total: refs.length, ...carveData }, keepWhole: true }
  if (refs.length === 0) {
    if (carve.length > 0) return { content: [`Nothing in the recipe book uses ${label} as an ingredient. It has another use:`, ...chiselEntries(q)].join('\n'), data: { ...item, total: 0, ways: [], ...carveData }, keepWhole: true }
    return { content: `Nothing in the recipe book uses ${label} as an ingredient.${asked.note}`, data: { ...item, total: 0, ways: [] } }
  }
  // There can be over ten thousand recipes that use it: grouping looks only at which page each belongs to and doesn't
  // read the recipes
  const groups = new Map<RecipeHandler, number[]>()
  for (const ref of refs) {
    const handler = recipes.handlerOfRecipe(ref)
    if (handler) listIn(groups, handler).push(ref)
  }
  const ways = [...groups].map(([handler, list]) => ({ handler, refs: list })).sort((a, b) => b.refs.length - a.refs.length)

  if (listsUses(input)) {
    let chosen = ways
    if (input.way !== undefined && input.way.trim().length > 0) {
      chosen = pickWays(ways, input.way)
      if (chosen.length === 0) return fail(`${label} is not used by any way matching "${input.way.trim()}". Ways that use it: ${ways.slice(0, 40).map((w) => `"${wayLabel(w.handler, ways)}" (${w.refs.length})`).join(', ')}${ways.length > 40 ? `, and ${ways.length - 40} more` : ''}${carve.length > 0 ? `, "${t(CHISEL_WAY)}" (chisel group)` : ''}.`)
    }
    const byWay = chosen
    const notes: string[] = []
    if (input.runnable === true) {
      const around = await lookAround(ctx)
      if (around.error) return fail(`"runnable" needs a look at the machines and crafting tables around you, and that could not be done: ${around.error}.`)
      if (chosen.some((w) => isMachineWay(w.handler))) await findOthers(ctx, around)
      const judged = chosen.map((w) => ({ w, avail: availability(w.handler, w.refs.slice(0, WAY_RECIPES_JUDGED).flatMap((ref) => recipes.get(ref) ?? []), around) })).filter((j) => canDoNow(j.avail))
      chosen = judged.map((j) => j.w)
      notes.push(...uncheckedNote(around), ...judged.map((j) => `${wayTitle(j.w.handler, ways)}: ${j.avail.text}`))
    }
    const inWays = chosen.reduce((n, w) => n + w.refs.length, 0)
    const scope = scopeText(ways, byWay, input)
    // Filtering and ordering need their content: this step reads all candidates (even for over ten thousand that is
    // a hundred or two milliseconds)
    const read = readsRecipes(input) || input.sort !== undefined
    const candidates = chosen.flatMap((w) => w.refs)
    const list = read ? ordered(candidates.flatMap((ref) => recipes.get(ref) ?? []).filter(test), input.sort, () => 0).map((r) => r.ref) : candidates
    if (list.length === 0) return { content: `No recipe uses ${label}${scope} (${inWays} in the way(s) chosen; ${refs.length} in all).`, data: { ...item, total: 0, page: 1, pages: 1, recipes: [] } }
    const paged = pageOf(list, input.page, pageSize(input))
    if (!paged) return noPage(input, list.length, scope)
    const shown = paged.shown.flatMap((ref) => recipes.get(ref) ?? [])
    const lines = shown.map((r) => `${chosen.length > 1 ? `[${r.handler.name}] ` : ''}${recipeLine(r, once)}`)
    if (shown.some((r) => r.fake)) lines.push(FAKE_FACT)
    return { content: [`Recipes that use ${label}${scope}: ${rangeText(paged, list.length)}.${asked.note}`, ...notes, ...lines].join('\n'), data: { ...item, total: list.length, page: paged.page, pages: paged.pages, recipes: shown.map((r) => recipeData(r, nm)) }, keepWhole: true }
  }

  const lines: string[] = [`${label} is an ingredient of ${refs.length} recipe(s), in ${ways.length} way(s) (the same recipe can be listed more than once in the book):${asked.note}`]
  for (const w of ways.slice(0, USE_WAYS_SHOWN)) {
    // A few products of each way as examples
    const examples: string[] = []
    for (const ref of w.refs) {
      const r = recipes.get(ref)
      const first = r?.out[0]
      // A recipe that makes only fluids (distillation): use the first fluid it makes as the example
      const name = first ? nm.name(first.id, first.meta) : r?.fout[0] !== undefined ? nm.fluid(r.fout[0]) : undefined
      if (name && !examples.includes(name)) examples.push(name)
      if (examples.length >= 3) break
    }
    lines.push(`- ${wayTitle(w.handler, ways)}: ${w.refs.length} recipe(s)${examples.length > 0 ? `, e.g. makes ${examples.join(', ')}` : ''}`)
  }
  if (ways.length > USE_WAYS_SHOWN) lines.push(`- … and ${ways.length - USE_WAYS_SHOWN} more way(s) with ${ways.slice(USE_WAYS_SHOWN).reduce((n, w) => n + w.refs.length, 0)} recipe(s): ${ways.slice(USE_WAYS_SHOWN).map((w) => `"${wayLabel(w.handler, ways)}"`).join(', ')}`)
  lines.push('See the recipes with "way" (one of the names above), narrowed with "output" (a word of a product), "input" (a word of another ingredient) and "circuit" (the programmed circuit number), page by page.')
  if (carve.length > 0) lines.push('Besides the recipes:', ...chiselEntries(q))
  return { content: lines.join('\n'), data: { ...item, total: refs.length, ways: ways.map((w) => ({ way: wayLabel(w.handler, ways), name: w.handler.name, recipes: w.refs.length })), ...carveData }, keepWhole: true }
}

// ── Turning a recipe into a task's parameters ──

export type GridCell = null | { id: string; meta?: number } | { ore: string }

function cellOf(slot: RecipeSlot, have: Carried | undefined): GridCell {
  if (slot.kind === 'ore') return { ore: slot.ore }
  // Several will do and there is no ore dictionary name: use whichever is carried, or write the first one when none
  // is (the task will report what is missing)
  return slot.kind === 'item' ? itemRef(slot.id, slot.meta) : itemRef(...pickOf(slot, have)!)
}

/** Of the items that fit a slot, one that is carried; the first one listed when none is. */
function pickOf(slot: Exclude<RecipeSlot, { kind: 'item' }>, have: Carried | undefined): readonly [string, number] | undefined {
  return slot.any.find(([id, meta]) => (have?.of(id, meta) ?? 0) > 0) ?? slot.any[0]
}

/**
 * Ingredients without a given position take the slots in this order (the order NEI draws shapeless recipes in, too):
 * the first four make a 2×2, which the carried crafting grid can do.
 */
const FREE_CELLS = [0, 1, 3, 4, 6, 7, 2, 5, 8]

/**
 * The layout for a crafting task: the 9 slots of a 3×3, counted row by row. Slots with a position (g) in the recipe
 * book go to their own place; those without (shapeless recipes) take the free slots in turn.
 */
export function craftGrid(recipe: Recipe, have?: Carried): GridCell[] {
  const grid: GridCell[] = Array.from({ length: 9 }, () => null)
  for (const slot of recipe.in) if (slot.g !== undefined && slot.g < 9) grid[slot.g] = cellOf(slot, have)
  let next = 0
  for (const slot of recipe.in) {
    if (slot.g !== undefined) continue
    for (let n = 0; n < Math.max(1, slot.n); n++) {
      while (next < 9 && grid[FREE_CELLS[next]!] !== null) next++
      if (next < 9) grid[FREE_CELLS[next]!] = cellOf(slot, have)
    }
  }
  return grid
}

export interface ProcessPlan {
  /**
   * What to put into the machine: consumed ingredients times the number of rounds, and one each of molds and dies
   * that aren't consumed, with stays (that is how the body knows when a batch left there counts as done:
   * what isn't consumed staying in the input slots doesn't mean it is unfinished).
   */
  inputs: { id: string; meta?: number; ore?: string; count: number; stays?: true }[]
  /**
   * The programmed circuit number the recipe needs (not searched for as an item but set by the circuit parameter).
   * GregTech recipes that need no circuit have 0 (clear it): a circuit left in the machine would make the same
   * materials
   * add up to another recipe (feedback entry f5: an assembler still had circuit 1, iron rods + iron rings were meant
   * to become wheels, and it made iron bars from the rods by "iron rod + circuit 1"); on a GregTech machine without a
   * circuit setting
   * the body treats 0 as already being so. Other machines (furnaces, other mods') have no such setting, and it is
   * left out.
   */
  circuit?: number
  /**
   * The expected products (when a multiblock's output bus doesn't keep things, the body uses this to fetch them from
   * the chest; when nothing a GregTech machine made is among them, the task fails).
   */
  expect: { id: string; meta?: number; count: number }[]
  /**
   * Fluids the recipe needs: either the machine is already connected, or filled cells are brought along and given
   * with fluids.
   */
  fluids: RecipeFluid[]
}

/**
 * moldInside: the mold or die the recipe needs (the slot that isn't consumed) is already in the machine and needn't
 * be brought or put in.
 */
export function processPlan(recipe: Recipe, rounds: number, have?: Carried, items?: ItemTable, moldInside = false): ProcessPlan {
  const plan: ProcessPlan = { inputs: [], ...(recipe.handler.gregtech ? { circuit: 0 } : {}), expect: [], fluids: recipe.fin.map((f) => ({ f: f.f, name: f.name, mb: f.mb * rounds, ...(f.alt ? { alt: f.alt.map((c) => ({ ...c, mb: c.mb * rounds })) } : {}) })) }
  for (const slot of mergedSlots(recipe.in)) {
    const circuit = circuitOf(slot)
    if (circuit !== undefined) {
      plan.circuit = circuit
      continue
    }
    if (slot.n === 0 && moldInside) continue
    // One of those that aren't consumed, such as molds and dies; consumed ones times the number of rounds
    const count = slot.n === 0 ? 1 : slot.n * rounds
    const stays = slot.n === 0 ? { stays: true as const } : {}
    if (slot.kind === 'item') {
      // Not enough is carried of the id the recipe names, while there is enough of another one under the same
      // material part's or circuit tier placeholder's ore dictionary name: put that in
      const info = items?.get(slot.id, slot.meta)
      const placeholder = placeholderOre(info)
      const ore = placeholder ?? (have && slot.meta !== ANY_META && have.of(slot.id, slot.meta) < count ? unifiedOre(info) : undefined)
      if (ore && have) {
        const twin = have.underOre(ore).find((x) => x.count >= count && !(x.id === slot.id && x.meta === slot.meta))
        if (twin) {
          plan.inputs.push({ id: twin.id, meta: twin.meta, count, ...stays })
          continue
        }
        const carriedUnder = have.underOre(ore).filter((x) => !CIRCUIT_PLACEHOLDER_ID.test(x.id))
        if (slot.n > 0 && carriedUnder.reduce((sum, x) => sum + x.count, 0) >= count) {
          let rem = count
          for (const x of carriedUnder) {
            if (rem <= 0) break
            const take = Math.min(rem, x.count)
            if (take > 0) {
              plan.inputs.push({ id: x.id, meta: x.meta, count: take })
              rem -= take
            }
          }
          continue
        }
      }
      if (placeholder) {
        const member = items?.withOre(placeholder).find((x) => !CIRCUIT_PLACEHOLDER_ID.test(x.id) && x.meta !== ANY_META)
        const base = member ? itemRef(member.id, member.meta) : itemRef(slot.id, slot.meta)
        plan.inputs.push({ ...base, ore: placeholder, count, ...stays })
        continue
      }
      plan.inputs.push({ ...itemRef(slot.id, slot.meta), count, ...stays })
      continue
    }
    // Several will do (an ore dictionary name or a group of items): put in whichever is carried, or write the first
    // one listed when none is
    if (slot.kind === 'ore' && have && slot.n > 0) {
      const single = have.underOre(slot.ore).find((x) => x.count >= count)
      if (single) {
        plan.inputs.push({ ...itemRef(single.id, single.meta), count, ...stays })
        continue
      }
      const carriedUnder = have.underOre(slot.ore)
      if (carriedUnder.reduce((sum, x) => sum + x.count, 0) >= count) {
        let rem = count
        for (const x of carriedUnder) {
          if (rem <= 0) break
          const take = Math.min(rem, x.count)
          if (take > 0) {
            plan.inputs.push({ ...itemRef(x.id, x.meta), count: take })
            rem -= take
          }
        }
        continue
      }
    }
    const pick = pickOf(slot, have)
    if (pick) plan.inputs.push({ ...itemRef(...pick), count, ...stays })
  }
  // Those that only come with a chance, or where one of several comes out, don't count as "must be taken back"
  plan.expect = recipe.out.filter(isCertain).map((o) => ({ ...itemRef(o.id, o.meta), count: o.n * rounds }))
  return plan
}
