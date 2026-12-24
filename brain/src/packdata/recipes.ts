// Local recipe book: handlers.json (recipe pages: one way of processing each) and recipes.jsonl (one recipe per
// line), format in docs/PACKDATA.md.
//
// recipes.jsonl is over a hundred MB with three hundred thousand lines. It is read once from start to finish at
// startup, and only an index stays in memory: each recipe's position in the file, which page it belongs to, and two
// inverted tables, "which recipes make this item" and "which recipes use this item (or this ore dictionary name)". A
// recipe's own line is read from the file only when it is needed.
// Fluids have the same two tables (which recipes make and use the fluid), plus registry name → display name:
// GregTech's pages put fluids in fin / fout.
// For the real modpack, one pass takes under a second and the index about forty MB.
// fake:true is copied from GregTech's mFakeRecipe: the recipe is there for NEI to display, and the machine has its
// own way of finding recipes (the cutting machine shows one for each of three coolants, the scanner, the assembly
// line, the industrial chisel, …). It isn't "fake": it is what players see in NEI, goes into the inverted tables and
// is found like any other; the recipe just carries this fact.
//
// A recipe's number (ref) is simply its line in recipes.jsonl (counted from 0). Numbers change when the file is
// exported again, so they are only used within one run.

import fs from 'node:fs'
import path from 'node:path'
import { fields, flag, isTrue, listOf, number, string, text, withDefault } from '../fields.ts'
import { errorText, isRecord, isWhole, pushTo } from '../util.ts'
import { readText } from './load.ts'

export interface RecipeHandler {
  /** The recipe page's key, by which recipes.jsonl refers back to it. */
  key: string
  /** The name of this tab in NEI (in the pack's language). */
  name: string
  mod?: string
  /** Machines that can do this kind of recipe (the item's id + meta, the same pair world.machines gives). */
  machines: { id: string; meta: number }[]
  /** Crafting grid pages (shaped or shapeless crafting). */
  grid: boolean
  /**
   * Pages read directly from GregTech's recipe tables: they have voltage and duration, and their ingredient amounts
   * are accurate.
   */
  gregtech: boolean
}

/**
 * One ingredient slot of a recipe. A meta of ANY_META means any meta works. n of 0: has to be put in but isn't
 * consumed (programmed circuits, molds, extruder shapes).
 */
export type RecipeSlot =
  | { kind: 'item'; id: string; meta: number; n: number; g?: number; name?: string; nbt?: unknown; stackKey?: string }
  | { kind: 'ore'; ore: string; n: number; g?: number; any: [string, number][]; more: number }
  | { kind: 'any'; n: number; g?: number; any: [string, number][]; more: number }

export interface RecipeStack {
  id: string
  meta: number
  n: number
  /** Comes out only with this probability (0–1). */
  chance?: number
  /** The name when it carries attached data and its display name differs from the item table's. */
  name?: string
  /** Canonical typed NBT JSON when sourced from gtnh-almanac SQLite. */
  nbt?: unknown
  /** Full stack subject key (`<registry>@<meta>#<h16>`) when NBT is identity. */
  stackKey?: string
  /** The slot gives one of these (the first is id/meta); the book does not record which one, or what decides it. */
  alt?: [string, number][]
  /** The recipe lists the same choice as an ingredient and as the product: what comes out is the kind that went in. */
  sameAsInput?: true
}

export interface RecipeFluid {
  f: string
  name: string
  mb: number
  chance?: number
  /** Alternative fluids accepted/produced in this slot (e.g., GT molten solder/tin/lead); each keeps its own `mb`. */
  alt?: { f: string; name: string; mb: number }[]
}

/** What only the game knows of how a recipe shows there, for the builds that record it. */
export interface GamePage {
  /** The page NEI lists the recipe on; null when the game files it under no page of its own. Absent: not recorded. */
  category?: string | null
  /**
   * For each of the recipe's `out`, then each of its `fout`: the place in the game's own output list, items and fluids
   * in one count. Null where the game keeps no one order. Absent: not recorded.
   */
  out?: (number | null)[]
  fout?: (number | null)[]
}

export interface Recipe {
  /** The number: which line of recipes.jsonl (or recipes.id in SQLite mode). */
  ref: number
  /** Stable content key (`recipes.key`) when sourced from gtnh-almanac SQLite. */
  key?: string
  handler: RecipeHandler
  in: RecipeSlot[]
  out: RecipeStack[]
  fin: RecipeFluid[]
  fout: RecipeFluid[]
  /** Bees and crops read for planning: the species or crop id, and a bee's specialty products. */
  natural?: string
  /** English name of that species or of the crop's seed. */
  label?: string
  other?: RecipeStack[]
  /** Power use per tick and duration (ticks): on GregTech's pages; a bee's work cycle for planning. */
  eut?: number
  ticks?: number
  /** The recipe page's own extra value (furnace heat for blast furnaces). */
  special?: number
  /** Shaped crafting grid dimensions when provided by SQLite. */
  width?: number
  height?: number
  /**
   * The game marks this one as "for display in NEI" (GregTech's mFakeRecipe): the machine doesn't match it one by one
   * in the ordinary way. That doesn't mean it can't be made.
   */
  fake?: true
  /** GT hidden recipe flag (`recipes.hidden === 1`). */
  hidden?: true
  /** Category-specific metadata (`recipes.extra`: `fusion_threshold`, `GLASS`, `SIEVERT`, `cleanroom`, etc.). */
  extra?: Record<string, unknown>
}

export const ANY_META = 32767
/** Programmed circuit: for this item with n of 0 in a recipe, meta is the circuit number. */
export const CIRCUIT_ID = 'gregtech:gt.integrated_circuit'

export const VENDING_HANDLER = 'com.cubefury.vendingmachine.integration.nei.NeiRecipeHandler'

/** This native NEI handler returns its products as other stacks, unlike most handlers. */
function products(raw: Record<string, unknown>): unknown {
  return raw.h === VENDING_HANDLER && Array.isArray(raw.out) && raw.out.length === 0 ? raw.other : raw.out
}

const READ_CHUNK = 8 << 20
const EMPTY: readonly number[] = []

function sourceIdentity(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
}
function fileIdentity(file: string): string | undefined {
  try { return sourceIdentity(fs.statSync(file)) } catch { return undefined }
}

const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 1)
const chance = (v: unknown): number | undefined => (typeof v === 'number' && v > 0 && v < 1 ? v : undefined)
const pairs = listOf((p): [string, number] | undefined => (Array.isArray(p) && typeof p[0] === 'string' ? [p[0], typeof p[1] === 'number' ? p[1] : 0] : undefined))

const readSlot = fields({ n: count, g: (v) => (isWhole(v) && v >= 0 ? v : undefined) })

function slot(raw: unknown): RecipeSlot | undefined {
  if (!isRecord(raw)) return undefined
  const cell = readSlot(raw)
  const meta = withDefault(number, 0)(raw.meta)
  const choice = { any: pairs(raw.any), more: withDefault(number, 0)(raw.more) }
  if (text(raw.ore)) return { kind: 'ore', ore: raw.ore as string, ...cell, ...choice }
  if (text(raw.id)) return { kind: 'item', id: raw.id as string, meta, ...cell, ...(typeof raw.name === 'string' ? { name: raw.name } : {}) }
  return choice.any.length > 0 ? { kind: 'any', ...cell, ...choice } : undefined
}

/** A slot that lists several items as one stack: the first item, with the whole list in alt when there is more than one. */
export function choiceStack(any: readonly [string, number][], n: number, chance?: number): RecipeStack | undefined {
  const items = uniquePairs(any)
  const first = items[0]
  if (first === undefined) return undefined
  return { id: first[0], meta: first[1], n, ...(chance !== undefined ? { chance } : {}), ...(items.length > 1 ? { alt: items } : {}) }
}

export function uniquePairs(any: readonly [string, number][]): [string, number][] {
  return [...new Map(any.map(([id, meta]) => [`${id}/${meta}`, [id, meta] as [string, number]])).values()]
}

/** Whether a run of the recipe is certain to give this stack: no chance, and no choice between items. */
export const isCertain = (o: RecipeStack): boolean => o.chance === undefined && o.alt === undefined

/** Whether this product is the item: the same id, and the same meta or a product of any meta. */
export const isProduct = (o: { id: string; meta: number }, id: string, meta: number): boolean => o.id === id && (o.meta === meta || o.meta === ANY_META)

const readStack = fields({ id: withDefault(text, ''), meta: withDefault(number, 0), n: count, chance, name: string })

function stack(raw: unknown): RecipeStack | undefined {
  if (!isRecord(raw)) return undefined
  return text(raw.id) ? readStack(raw) : choiceStack(pairs(raw.any), count(raw.n), chance(raw.chance))
}

const plainFluid = (raw: unknown): { f: string; name: string; mb: number } | undefined =>
  isRecord(raw) && typeof raw.f === 'string' ? { f: raw.f, name: text(raw.name) ?? raw.f, mb: count(raw.mb) } : undefined

const readFluids = listOf((raw): RecipeFluid | undefined => {
  const fluid = plainFluid(raw)
  if (!fluid || !isRecord(raw)) return undefined
  const odds = chance(raw.chance)
  const alt = listOf(plainFluid)(raw.alt)
  return { ...fluid, ...(odds !== undefined ? { chance: odds } : {}), ...(alt.length > 1 ? { alt } : {}) }
})

const readHandler = fields({
  key: withDefault(text, ''),
  name: withDefault(text, ''),
  mod: text,
  machines: listOf((m) => (isRecord(m) && typeof m.id === 'string' ? { id: m.id, meta: withDefault(number, 0)(m.meta) } : undefined)),
  grid: isTrue,
  gregtech: () => false,
})

/** One entry of handlers.json. Those without a key are dropped. */
export function parseHandler(raw: unknown): RecipeHandler | undefined {
  const handler = readHandler(raw)
  return handler.key && isRecord(raw) ? { ...handler, name: handler.name || handler.key, gregtech: raw.read === 'gregtech' } : undefined
}

/** Keys of the inverted tables. */
export const itemPosting = (id: string, meta: number): string => (meta === ANY_META ? `${id}/*` : `${id}/${meta}`)
const orePosting = (ore: string): string => `ore:${ore}`

function add(map: Map<string, number[]>, key: string, ref: number): void {
  const refs = map.get(key)
  if (refs === undefined) map.set(key, [ref])
  else if (refs[refs.length - 1] !== ref) refs.push(ref)
}

/** Recipes by number, item and fluid. The flat files (FlatRecipeBook) and data.sqlite (sqlite.ts) each hold one. */
export abstract class RecipeBook {
  abstract readonly handlers: readonly RecipeHandler[]
  /** How many recipes there are in total. */
  abstract readonly size: number
  /** How many of them the game marks as "for display in NEI" (fake:true). They can be found as usual. */
  abstract readonly fake: number
  readonly isSqlite: boolean = false

  /**
   * Reads handlers.json and recipes.jsonl in dir and builds the indexes. Returns undefined when recipes.jsonl is
   * missing; throws when it can't be read.
   * Lines that can't be read (not JSON, no h) are skipped, and bad holds their number.
   */
  static load(dir: string): { book: RecipeBook; bad: number; ms: number } | undefined {
    if (!fs.existsSync(path.join(dir, 'recipes.jsonl'))) return undefined
    const started = performance.now()
    const book = new FlatRecipeBook(path.resolve(dir))
    return { book, bad: book.bad, ms: Math.round(performance.now() - started) }
  }

  /** Planner snapshots must not mix this loaded fd/index with files replaced by a later export. No hot reload. */
  abstract isSourceCurrent(): boolean

  abstract handler(key: string): RecipeHandler | undefined

  /** Which page a recipe belongs to (without reading the recipe). */
  abstract handlerOfRecipe(ref: number): RecipeHandler | undefined

  /** Recipes shown under this machine/catalyst in NEI, separate from ingredient uses. */
  abstract performedBy(id: string, meta: number): { handler: RecipeHandler; refs: number[] }[]

  /** The recipe pages this machine/catalyst is shown on. */
  protected pagesWith(id: string, meta: number): RecipeHandler[] {
    return this.handlers.filter((h) => h.machines.some((m) => m.id === id && (m.meta === meta || m.meta === ANY_META)))
  }

  /** Numbers of the recipes that make this item, in the order of the book. */
  abstract makesOf(id: string, meta: number): readonly number[]

  /**
   * Numbers of the recipes that use this item: those asking for it by name, for any meta of its id, or for one of its
   * ore dictionary names.
   * ores is the ore dictionary names the item is registered under (the item table has them).
   */
  abstract usesOf(id: string, meta: number, ores?: readonly string[]): number[]

  /** Numbers of the recipes that make this fluid (registry name, such as molten.steel), in the order of the book. */
  abstract makesFluid(fluid: string): readonly number[]

  /** Numbers of the recipes that use this fluid. */
  abstract usesFluid(fluid: string): readonly number[]

  /**
   * A fluid's name (the display name in the recipe book); undefined when the fluid never appears in the recipe book.
   */
  abstract fluidName(fluid: string): string | undefined

  /** All fluids that appear in the recipe book: registry name and name. */
  abstract fluidEntries(): IterableIterator<[string, string]>

  /** How many kinds of items can be made, and how many (with ore dictionary names) are used as ingredients. */
  abstract get counts(): { products: number; ingredients: number }

  /** Reads one recipe. Returns undefined when the number is wrong or the recipe can't be read. */
  abstract get(ref: number): Recipe | undefined

  /** Look up a recipe by its stable gtnh-almanac content key (SQLite mode only). */
  getByKey(_key: string): Recipe | undefined {
    return undefined
  }

  /**
   * The recipe to plan with for a listed ref. A bee or crop page of the recipe book states no growth or work cycle, so
   * its registry record (hidden from listings) is returned in its place; every other ref gives the same as `get`.
   */
  planningRecipe(ref: number): Recipe | undefined {
    return this.get(ref)
  }

  /** `getByKey`, which also finds the registry records `planningRecipe` returns (SQLite mode only). */
  planningRecipeByKey(_key: string): Recipe | undefined {
    return undefined
  }

  /** The recipe's NEI page and the game's order of its outputs, as far as the data records them (SQLite mode only). */
  gamePage(_key: string): GamePage | undefined {
    return undefined
  }

  /** Resolve a stable gtnh-almanac content key to its local numeric ref (SQLite mode only). */
  refOfKey(_key: string): number | undefined {
    return undefined
  }

  /** Return the canonical raw row for planner binding snapshots (SQLite mode only). */
  rawSnapshot(_ref: number): Record<string, unknown> | undefined {
    return undefined
  }

  /** Return dataset table metadata for planner dataset fingerprinting (SQLite mode only). */
  datasetInfo(): Record<string, string> | undefined {
    return undefined
  }

  abstract close(): void
}

/** The book in handlers.json and recipes.jsonl. */
class FlatRecipeBook extends RecipeBook {
  readonly handlers: RecipeHandler[] = []
  readonly size: number
  fake = 0
  /** How many lines could not be read. */
  bad = 0
  private readonly dir: string
  private readonly identity: { recipes: string; handlers: string | undefined }
  private readonly fd: number
  private readonly offsets: Uint32Array
  private readonly lengths: Uint32Array
  private readonly handlerOf: Uint16Array
  private readonly makes = new Map<string, number[]>()
  private readonly used = new Map<string, number[]>()
  /** Fluid (registry name) → the recipes that make it, the recipes that use it. */
  private readonly fluidMakes = new Map<string, number[]>()
  private readonly fluidUsed = new Map<string, number[]>()
  /** Fluid registry name → its name in the recipe book (in the pack's language). */
  private readonly fluidNames = new Map<string, string>()
  /** Position of each recipe page in handlers. */
  private readonly indexOf = new Map<string, number>()
  private buffer = Buffer.allocUnsafe(64 * 1024)

  constructor(dir: string) {
    super()
    this.dir = dir
    const handlersFile = path.join(dir, 'handlers.json')
    const handlersIdentity = fileIdentity(handlersFile)
    try {
      // It works without the descriptions of recipe pages too: the key serves as the page name, and only which
      // machines can do it is unknown
      for (const h of listOf(parseHandler)(JSON.parse(readText(handlersFile) ?? '[]'))) this.pageIndex(h)
    } catch (e) {
      throw new Error(`handlers.json: ${errorText(e)}`)
    }
    const offsets: number[] = []
    const lengths: number[] = []
    const handlerOf: number[] = []
    this.fd = fs.openSync(path.join(dir, 'recipes.jsonl'), 'r')
    this.identity = { recipes: sourceIdentity(fs.fstatSync(this.fd)), handlers: handlersIdentity }
    try {
      for (const { line, offset } of linesOf(this.fd)) {
        // Every line takes a number (bad ones too): the number is the line number
        handlerOf.push(this.index(line.toString('utf8'), offsets.length))
        offsets.push(offset)
        lengths.push(line.length)
      }
    } catch (e) {
      this.close()
      throw e
    }
    this.size = offsets.length
    this.offsets = Uint32Array.from(offsets)
    this.lengths = Uint32Array.from(lengths)
    this.handlerOf = Uint16Array.from(handlerOf)
  }

  /** The position of a recipe page, which is added when it is new. */
  private pageIndex(page: RecipeHandler): number {
    const known = this.indexOf.get(page.key)
    if (known !== undefined) return known
    this.indexOf.set(page.key, this.handlers.length)
    return this.handlers.push(page) - 1
  }

  /** Puts one line into the tables. Returns the position of its recipe page; 0xffff when it can't be read. */
  private index(line: string, ref: number): number {
    let r: unknown
    try {
      r = JSON.parse(line)
    } catch {
      r = undefined
    }
    if (!isRecord(r) || typeof r.h !== 'string') {
      this.bad++
      return 0xffff
    }
    if (r.fake === true) this.fake++
    const things = (raw: unknown, into: Map<string, number[]>): void => {
      for (const o of Array.isArray(raw) ? raw.filter(isRecord) : []) {
        if (into === this.used && typeof o.ore === 'string') add(into, orePosting(o.ore), ref)
        else if (typeof o.id === 'string') add(into, itemPosting(o.id, withDefault(number, 0)(o.meta)), ref)
        else for (const [id, meta] of pairs(o.any)) add(into, itemPosting(id, meta), ref)
      }
    }
    const fluids = (raw: unknown, into: Map<string, number[]>): void => {
      for (const f of Array.isArray(raw) ? raw.filter(isRecord) : []) {
        if (typeof f.f !== 'string') continue
        add(into, f.f, ref)
        if (text(f.name) && !this.fluidNames.has(f.f)) this.fluidNames.set(f.f, f.name as string)
      }
    }
    things(products(r), this.makes)
    things(r.in, this.used)
    fluids(r.fout, this.fluidMakes)
    fluids(r.fin, this.fluidUsed)
    return this.pageIndex({ key: r.h, name: r.h, machines: [], grid: false, gregtech: false })
  }

  isSourceCurrent(): boolean {
    return fileIdentity(path.join(this.dir, 'recipes.jsonl')) === this.identity.recipes && fileIdentity(path.join(this.dir, 'handlers.json')) === this.identity.handlers
  }

  handler(key: string): RecipeHandler | undefined {
    return this.handlers[this.indexOf.get(key) ?? -1]
  }

  handlerOfRecipe(ref: number): RecipeHandler | undefined {
    return this.handlers[this.handlerOf[ref] ?? 0xffff]
  }

  performedBy(id: string, meta: number): { handler: RecipeHandler; refs: number[] }[] {
    const wanted = new Set(this.pagesWith(id, meta))
    if (wanted.size === 0) return []
    const groups = new Map<RecipeHandler, number[]>()
    for (let ref = 0; ref < this.size; ref++) {
      const handler = this.handlerOfRecipe(ref)
      if (handler && wanted.has(handler)) pushTo(groups, handler, ref)
    }
    return [...groups].map(([handler, refs]) => ({ handler, refs }))
  }

  makesOf(id: string, meta: number): readonly number[] {
    return this.found(this.makes, [itemPosting(id, meta), itemPosting(id, ANY_META)])
  }

  usesOf(id: string, meta: number, ores: readonly string[] = []): number[] {
    return this.found(this.used, [itemPosting(id, meta), itemPosting(id, ANY_META), ...ores.map(orePosting)])
  }

  /** The recipes under any of these keys, each once, in the order of the file. */
  private found(table: ReadonlyMap<string, number[]>, keys: readonly string[]): number[] {
    return [...new Set(keys.flatMap((key) => table.get(key) ?? []))].sort((a, b) => a - b)
  }

  makesFluid(fluid: string): readonly number[] {
    return this.fluidMakes.get(fluid) ?? EMPTY
  }

  usesFluid(fluid: string): readonly number[] {
    return this.fluidUsed.get(fluid) ?? EMPTY
  }

  fluidName(fluid: string): string | undefined {
    return this.fluidNames.get(fluid)
  }

  fluidEntries(): IterableIterator<[string, string]> {
    return this.fluidNames.entries()
  }

  get counts(): { products: number; ingredients: number } {
    return { products: this.makes.size, ingredients: this.used.size }
  }

  get(ref: number): Recipe | undefined {
    const handler = this.handlerOfRecipe(ref)
    if (!handler) return undefined
    const length = this.lengths[ref]!
    if (this.buffer.length < length) this.buffer = Buffer.allocUnsafe(length * 2)
    let r: unknown
    try {
      fs.readSync(this.fd, this.buffer, 0, length, this.offsets[ref]!)
      r = JSON.parse(this.buffer.toString('utf8', 0, length))
    } catch {
      return undefined
    }
    if (!isRecord(r)) return undefined
    return { ref, handler, in: listOf(slot)(r.in), out: listOf(stack)(products(r)), fin: readFluids(r.fin), fout: readFluids(r.fout), ...readExtras(r) }
  }

  close(): void {
    try {
      fs.closeSync(this.fd)
    } catch {
      /* Already closed */
    }
  }
}

const readExtras = fields({ eut: number, ticks: number, special: (v) => number(v) || undefined, fake: flag })

/** The non-empty lines of a file, with where each starts. A line is valid until the next one is asked for. */
function* linesOf(fd: number): Generator<{ line: Buffer; offset: number }> {
  const chunk = Buffer.allocUnsafe(READ_CHUNK)
  let carry: Buffer = Buffer.alloc(0)
  let position = 0
  let offset = 0
  for (;;) {
    const got = fs.readSync(fd, chunk, 0, READ_CHUNK, position)
    if (got <= 0) break
    position += got
    let start = 0
    for (let end = chunk.indexOf(10); end !== -1 && end < got; end = chunk.indexOf(10, start)) {
      const piece = chunk.subarray(start, end)
      const line = carry.length > 0 ? Buffer.concat([carry, piece]) : piece
      carry = Buffer.alloc(0)
      if (line.length > 0) yield { line, offset }
      offset += line.length + 1
      start = end + 1
    }
    carry = Buffer.concat([carry, chunk.subarray(start, got)])
  }
  if (carry.length > 0) yield { line: carry, offset }
}
