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
import { errorText, isRecord } from '../util.ts'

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

function count(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 1
}

function pairs(v: unknown): [string, number][] {
  if (!Array.isArray(v)) return []
  const out: [string, number][] = []
  for (const p of v) if (Array.isArray(p) && typeof p[0] === 'string') out.push([p[0], typeof p[1] === 'number' ? p[1] : 0])
  return out
}

function slot(raw: unknown): RecipeSlot | undefined {
  if (!isRecord(raw)) return undefined
  const g = typeof raw.g === 'number' && Number.isInteger(raw.g) && raw.g >= 0 ? { g: raw.g } : {}
  const n = count(raw.n)
  if (typeof raw.ore === 'string' && raw.ore.length > 0) return { kind: 'ore', ore: raw.ore, n, ...g, any: pairs(raw.any), more: typeof raw.more === 'number' ? raw.more : 0 }
  if (typeof raw.id === 'string' && raw.id.length > 0) {
    return { kind: 'item', id: raw.id, meta: typeof raw.meta === 'number' ? raw.meta : 0, n, ...g, ...(typeof raw.name === 'string' ? { name: raw.name } : {}) }
  }
  const any = pairs(raw.any)
  return any.length > 0 ? { kind: 'any', n, ...g, any, more: typeof raw.more === 'number' ? raw.more : 0 } : undefined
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

function stack(raw: unknown): RecipeStack | undefined {
  if (!isRecord(raw)) return undefined
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    return choiceStack(pairs(raw.any), count(raw.n), typeof raw.chance === 'number' && raw.chance > 0 && raw.chance < 1 ? raw.chance : undefined)
  }
  const out: RecipeStack = { id: raw.id, meta: typeof raw.meta === 'number' ? raw.meta : 0, n: count(raw.n) }
  if (typeof raw.chance === 'number' && raw.chance > 0 && raw.chance < 1) out.chance = raw.chance
  if (typeof raw.name === 'string') out.name = raw.name
  return out
}

function fluids(raw: unknown): RecipeFluid[] {
  if (!Array.isArray(raw)) return []
  const out: RecipeFluid[] = []
  for (const f of raw) {
    if (!isRecord(f) || typeof f.f !== 'string') continue
    const entry: RecipeFluid = { f: f.f, name: typeof f.name === 'string' && f.name.length > 0 ? f.name : f.f, mb: count(f.mb) }
    if (typeof f.chance === 'number' && f.chance > 0 && f.chance < 1) entry.chance = f.chance
    if (Array.isArray(f.alt)) {
      const alt = f.alt.flatMap((a) =>
        isRecord(a) && typeof a.f === 'string'
          ? [{ f: a.f, name: typeof a.name === 'string' && a.name.length > 0 ? a.name : a.f, mb: count(a.mb) }]
          : [],
      )
      if (alt.length > 1) entry.alt = alt
    }
    out.push(entry)
  }
  return out
}

function list<T>(raw: unknown, read: (v: unknown) => T | undefined): T[] {
  const out: T[] = []
  if (Array.isArray(raw)) {
    for (const v of raw) {
      const item = read(v)
      if (item !== undefined) out.push(item)
    }
  }
  return out
}

/** One entry of handlers.json. Those without a key are dropped. */
export function parseHandler(raw: unknown): RecipeHandler | undefined {
  if (!isRecord(raw) || typeof raw.key !== 'string' || raw.key.length === 0) return undefined
  const handler: RecipeHandler = {
    key: raw.key,
    name: typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : raw.key,
    machines: list(raw.machines, (m) => (isRecord(m) && typeof m.id === 'string' ? { id: m.id, meta: typeof m.meta === 'number' ? m.meta : 0 } : undefined)),
    grid: raw.grid === true,
    gregtech: raw.read === 'gregtech',
  }
  if (typeof raw.mod === 'string' && raw.mod.length > 0) handler.mod = raw.mod
  return handler
}

/** Keys of the inverted tables. */
export const itemPosting = (id: string, meta: number): string => (meta === ANY_META ? `${id}/*` : `${id}/${meta}`)
const orePosting = (ore: string): string => `ore:${ore}`

function add(map: Map<string, number[]>, key: string, ref: number): void {
  const refs = map.get(key)
  if (refs === undefined) map.set(key, [ref])
  else if (refs[refs.length - 1] !== ref) refs.push(ref)
}

/** Internal backing store for RecipeBook, implemented by the flat-file index or SQLite queries. */
export interface RecipeBookBackend {
  readonly handlers: readonly RecipeHandler[]
  readonly size: number
  readonly fake: number
  readonly isSqlite?: boolean
  readonly counts: { products: number; ingredients: number }
  isSourceCurrent(): boolean
  handler(key: string): RecipeHandler | undefined
  handlerOfRecipe(ref: number): RecipeHandler | undefined
  performedBy(id: string, meta: number): { handler: RecipeHandler; refs: number[] }[]
  makesOf(id: string, meta: number): readonly number[]
  usesOf(id: string, meta: number, ores?: readonly string[]): number[]
  makesFluid(fluid: string): readonly number[]
  usesFluid(fluid: string): readonly number[]
  fluidName(fluid: string): string | undefined
  fluidEntries(): IterableIterator<[string, string]>
  get(ref: number): Recipe | undefined
  getByKey?(key: string): Recipe | undefined
  planningRecipe?(ref: number): Recipe | undefined
  planningRecipeByKey?(key: string): Recipe | undefined
  refOfKey?(key: string): number | undefined
  gamePage?(key: string): GamePage | undefined
  rawSnapshot?(ref: number): Record<string, unknown> | undefined
  datasetInfo?(): Record<string, string>
  close(): void
}

export class RecipeBook {
  readonly handlers: readonly RecipeHandler[]
  /** How many recipes recipes.jsonl has in total. */
  readonly size: number
  /** How many of them the game marks as "for display in NEI" (fake:true). They can be found as usual. */
  readonly fake: number
  readonly isSqlite: boolean
  private readonly backend?: RecipeBookBackend
  private readonly fd: number
  private readonly offsets: Uint32Array
  private readonly lengths: Uint32Array
  private readonly handlerOf: Uint16Array
  private readonly makes: Map<string, number[]>
  private readonly used: Map<string, number[]>
  /** Fluid (registry name) → the recipes that make it, the recipes that use it. */
  private readonly fluidMakes: Map<string, number[]>
  private readonly fluidUsed: Map<string, number[]>
  /** Fluid registry name → its name in the recipe book (in the pack's language). */
  private readonly fluidNames: Map<string, string>
  private readonly byKey: Map<string, RecipeHandler>
  private buffer = Buffer.allocUnsafe(64 * 1024)
  private readonly loadedSource: { dir: string; recipes: string; handlers: string | undefined }

  /** Construct a RecipeBook backed by an external store (e.g., node:sqlite). */
  static fromBackend(backend: RecipeBookBackend): RecipeBook {
    const empty = new Map<string, number[]>()
    return new RecipeBook(
      -1,
      [...backend.handlers],
      new Uint32Array(0),
      new Uint32Array(0),
      new Uint16Array(0),
      empty,
      empty,
      backend.fake,
      { makes: empty, used: empty, names: new Map() },
      { dir: '', recipes: '', handlers: undefined },
      backend,
    )
  }

  /**
   * Reads handlers.json and recipes.jsonl in dir and builds the indexes. Returns undefined when recipes.jsonl is
   * missing; throws when it can't be read.
   * Lines that can't be read (not JSON, no h) are skipped, and bad holds their number.
   */
  static load(dir: string): { book: RecipeBook; bad: number; ms: number } | undefined {
    const file = path.join(dir, 'recipes.jsonl')
    if (!fs.existsSync(file)) return undefined
    const started = performance.now()
    const handlersIdentity = fileIdentity(path.join(dir, 'handlers.json'))
    const handlers: RecipeHandler[] = []
    const index = new Map<string, number>()
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(path.join(dir, 'handlers.json'), 'utf8'))
      for (const h of list(raw, parseHandler)) {
        if (index.has(h.key)) continue
        index.set(h.key, handlers.length)
        handlers.push(h)
      }
    } catch (e) {
      // It works without the descriptions of recipe pages too: the key serves as the page name, and only which
      // machines can do it is unknown
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`handlers.json: ${errorText(e)}`)
    }
    const offsets: number[] = []
    const lengths: number[] = []
    const handlerOf: number[] = []
    const makes = new Map<string, number[]>()
    const used = new Map<string, number[]>()
    const fluidMakes = new Map<string, number[]>()
    const fluidUsed = new Map<string, number[]>()
    const fluidNames = new Map<string, string>()
    const fluidsOf = (raw: unknown, into: Map<string, number[]>, ref: number): void => {
      if (!Array.isArray(raw)) return
      for (const f of raw) {
        if (!isRecord(f) || typeof f.f !== 'string') continue
        add(into, f.f, ref)
        if (typeof f.name === 'string' && f.name.length > 0 && !fluidNames.has(f.f)) fluidNames.set(f.f, f.name)
      }
    }
    let bad = 0
    let fake = 0
    const onLine = (text: string, offset: number, length: number): void => {
      // Every line takes a number (bad ones too): the number is the line number
      const ref = offsets.length
      offsets.push(offset)
      lengths.push(length)
      let r: unknown
      try {
        r = JSON.parse(text)
      } catch {
        r = undefined
      }
      if (!isRecord(r) || typeof r.h !== 'string') {
        bad++
        handlerOf.push(0xffff)
        return
      }
      let h = index.get(r.h)
      if (h === undefined) {
        h = handlers.length
        index.set(r.h, h)
        handlers.push({ key: r.h, name: r.h, machines: [], grid: false, gregtech: false })
      }
      handlerOf.push(h)
      if (r.fake === true) fake++
      const outputs = products(r)
      if (Array.isArray(outputs)) {
        for (const o of outputs) {
          if (!isRecord(o)) continue
          if (typeof o.id === 'string') add(makes, itemPosting(o.id, typeof o.meta === 'number' ? o.meta : 0), ref)
          else for (const [id, meta] of pairs(o.any)) add(makes, itemPosting(id, meta), ref)
        }
      }
      if (Array.isArray(r.in)) {
        for (const i of r.in) {
          if (!isRecord(i)) continue
          if (typeof i.ore === 'string') add(used, orePosting(i.ore), ref)
          else if (typeof i.id === 'string') add(used, itemPosting(i.id, typeof i.meta === 'number' ? i.meta : 0), ref)
          else for (const [id, meta] of pairs(i.any)) add(used, itemPosting(id, meta), ref)
        }
      }
      fluidsOf(r.fout, fluidMakes, ref)
      fluidsOf(r.fin, fluidUsed, ref)
    }

    const fd = fs.openSync(file, 'r')
    const recipesIdentity = sourceIdentity(fs.fstatSync(fd))
    try {
      const chunk = Buffer.allocUnsafe(READ_CHUNK)
      let carry: Buffer | undefined
      let position = 0
      let lineStart = 0
      for (;;) {
        const got = fs.readSync(fd, chunk, 0, READ_CHUNK, position)
        if (got <= 0) break
        position += got
        let start = 0
        for (;;) {
          const end = chunk.indexOf(10, start)
          if (end === -1 || end >= got) break
          const piece = chunk.subarray(start, end)
          const line = carry ? Buffer.concat([carry, piece]) : piece
          carry = undefined
          if (line.length > 0) onLine(line.toString('utf8'), lineStart, line.length)
          lineStart += line.length + 1
          start = end + 1
        }
        if (start < got) carry = carry ? Buffer.concat([carry, chunk.subarray(start, got)]) : Buffer.from(chunk.subarray(start, got))
      }
      if (carry && carry.length > 0) onLine(carry.toString('utf8'), lineStart, carry.length)
    } catch (e) {
      fs.closeSync(fd)
      throw e
    }
    const book = new RecipeBook(fd, handlers, Uint32Array.from(offsets), Uint32Array.from(lengths), Uint16Array.from(handlerOf), makes, used, fake, { makes: fluidMakes, used: fluidUsed, names: fluidNames }, { dir: path.resolve(dir), recipes: recipesIdentity, handlers: handlersIdentity })
    return { book, bad, ms: Math.round(performance.now() - started) }
  }

  private constructor(
    fd: number,
    handlers: RecipeHandler[],
    offsets: Uint32Array,
    lengths: Uint32Array,
    handlerOf: Uint16Array,
    makes: Map<string, number[]>,
    used: Map<string, number[]>,
    fake: number,
    fluids: { makes: Map<string, number[]>; used: Map<string, number[]>; names: Map<string, string> },
    loadedSource: { dir: string; recipes: string; handlers: string | undefined },
    backend?: RecipeBookBackend,
  ) {
    this.backend = backend
    this.isSqlite = backend?.isSqlite === true
    this.fd = fd
    this.loadedSource = loadedSource
    this.handlers = handlers
    this.offsets = offsets
    this.lengths = lengths
    this.handlerOf = handlerOf
    this.makes = makes
    this.used = used
    this.fluidMakes = fluids.makes
    this.fluidUsed = fluids.used
    this.fluidNames = fluids.names
    this.fake = fake
    this.size = backend ? backend.size : offsets.length
    this.byKey = new Map(handlers.map((h) => [h.key, h]))
  }

  /** Planner snapshots must not mix this loaded fd/index with files replaced by a later export. No hot reload. */
  isSourceCurrent(): boolean {
    if (this.backend) return this.backend.isSourceCurrent()
    return fileIdentity(path.join(this.loadedSource.dir, 'recipes.jsonl')) === this.loadedSource.recipes
      && fileIdentity(path.join(this.loadedSource.dir, 'handlers.json')) === this.loadedSource.handlers
  }

  handler(key: string): RecipeHandler | undefined {
    return this.backend ? this.backend.handler(key) : this.byKey.get(key)
  }

  /** Which page a recipe belongs to (without reading the file). */
  handlerOfRecipe(ref: number): RecipeHandler | undefined {
    if (this.backend) return this.backend.handlerOfRecipe(ref)
    return this.handlers[this.handlerOf[ref] ?? 0xffff]
  }

  /** Recipes shown under this machine/catalyst in NEI, separate from ingredient uses. */
  performedBy(id: string, meta: number): { handler: RecipeHandler; refs: number[] }[] {
    if (this.backend) return this.backend.performedBy(id, meta)
    const handlers = new Set(this.handlers.filter((h) => h.machines.some((m) => m.id === id && (m.meta === meta || m.meta === ANY_META))))
    if (handlers.size === 0) return []
    const groups = new Map<RecipeHandler, number[]>()
    for (let ref = 0; ref < this.size; ref++) {
      const handler = this.handlerOfRecipe(ref)
      if (!handler || !handlers.has(handler)) continue
      const list = groups.get(handler)
      if (list) list.push(ref)
      else groups.set(handler, [ref])
    }
    return [...groups].map(([handler, refs]) => ({ handler, refs }))
  }

  /** Numbers of the recipes that make this item, in the order of the file. */
  makesOf(id: string, meta: number): readonly number[] {
    if (this.backend) return this.backend.makesOf(id, meta)
    const exact = this.makes.get(itemPosting(id, meta)) ?? EMPTY
    const wild = meta === ANY_META ? undefined : this.makes.get(itemPosting(id, ANY_META))
    return wild === undefined ? exact : [...new Set([...exact, ...wild])].sort((a, b) => a - b)
  }

  /**
   * Numbers of the recipes that use this item: those asking for it by name, for any meta of its id, or for one of its
   * ore dictionary names.
   * ores is the ore dictionary names the item is registered under (the item table has them).
   */
  usesOf(id: string, meta: number, ores: readonly string[] = []): number[] {
    if (this.backend) return this.backend.usesOf(id, meta, ores)
    const lists = [this.used.get(itemPosting(id, meta)), this.used.get(itemPosting(id, ANY_META)), ...ores.map((o) => this.used.get(orePosting(o)))].filter((l) => l !== undefined)
    if (lists.length === 0) return []
    if (lists.length === 1) return [...lists[0]!]
    return [...new Set(lists.flat())].sort((a, b) => a - b)
  }

  /** Numbers of the recipes that make this fluid (registry name, such as molten.steel), in the order of the file. */
  makesFluid(fluid: string): readonly number[] {
    if (this.backend) return this.backend.makesFluid(fluid)
    return this.fluidMakes.get(fluid) ?? EMPTY
  }

  /** Numbers of the recipes that use this fluid. */
  usesFluid(fluid: string): readonly number[] {
    if (this.backend) return this.backend.usesFluid(fluid)
    return this.fluidUsed.get(fluid) ?? EMPTY
  }

  /**
   * A fluid's name (the display name in the recipe book); undefined when the fluid never appears in the recipe book.
   */
  fluidName(fluid: string): string | undefined {
    if (this.backend) return this.backend.fluidName(fluid)
    return this.fluidNames.get(fluid)
  }

  /** All fluids that appear in the recipe book: registry name and name. */
  fluidEntries(): IterableIterator<[string, string]> {
    if (this.backend) return this.backend.fluidEntries()
    return this.fluidNames.entries()
  }

  /** How many kinds of items can be made, and how many (with ore dictionary names) are used as ingredients. */
  get counts(): { products: number; ingredients: number } {
    if (this.backend) return this.backend.counts
    return { products: this.makes.size, ingredients: this.used.size }
  }

  /** Look up a recipe by its stable gtnh-almanac content key (SQLite mode only). */
  getByKey(key: string): Recipe | undefined {
    return this.backend?.getByKey?.(key)
  }

  /**
   * The recipe to plan with for a listed ref. A bee or crop page of the recipe book states no growth or work cycle, so
   * its registry record (hidden from listings) is returned in its place; every other ref gives the same as `get`.
   */
  planningRecipe(ref: number): Recipe | undefined {
    return this.backend?.planningRecipe ? this.backend.planningRecipe(ref) : this.get(ref)
  }

  /** `getByKey`, which also finds the registry records `planningRecipe` returns (SQLite mode only). */
  planningRecipeByKey(key: string): Recipe | undefined {
    return this.backend?.planningRecipeByKey ? this.backend.planningRecipeByKey(key) : this.getByKey(key)
  }

  /** The recipe's NEI page and the game's order of its outputs, as far as the data records them (SQLite mode only). */
  gamePage(key: string): GamePage | undefined {
    return this.backend?.gamePage?.(key)
  }

  /** Resolve a stable gtnh-almanac content key to its local numeric ref (SQLite mode only). */
  refOfKey(key: string): number | undefined {
    return this.backend?.refOfKey?.(key)
  }

  /** Return the canonical raw row for planner binding snapshots (SQLite mode only). */
  rawSnapshot(ref: number): Record<string, unknown> | undefined {
    return this.backend?.rawSnapshot?.(ref)
  }

  /** Return dataset table metadata for planner dataset fingerprinting (SQLite mode only). */
  datasetInfo(): Record<string, string> | undefined {
    return this.backend?.datasetInfo?.()
  }

  /** Reads one recipe. Returns undefined when the number is wrong or the line can't be read. */
  get(ref: number): Recipe | undefined {
    if (this.backend) return this.backend.get(ref)
    if (!Number.isInteger(ref) || ref < 0 || ref >= this.size) return undefined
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
    const recipe: Recipe = { ref, handler, in: list(r.in, slot), out: list(products(r), stack), fin: fluids(r.fin), fout: fluids(r.fout) }
    if (typeof r.eut === 'number') recipe.eut = r.eut
    if (typeof r.ticks === 'number') recipe.ticks = r.ticks
    if (typeof r.special === 'number' && r.special !== 0) recipe.special = r.special
    if (r.fake === true) recipe.fake = true
    return recipe
  }

  close(): void {
    if (this.backend) {
      this.backend.close()
      return
    }
    try {
      fs.closeSync(this.fd)
    } catch {
      /* Already closed */
    }
  }
}
