// The recipe book: recipe pages (one way of processing each) and their recipes, read from data.sqlite (sqlite.ts
// holds the book; docs/PACKDATA.md lists the tables).
//
// A real pack has three hundred thousand recipes. They stay in the database: a recipe is read when it is asked for,
// and "which recipes make this item" and "which recipes use this item (or this ore dictionary name)" are answered by
// the database's index over ingredient slots. Fluids are looked up the same way.
// fake:true is GregTech's mFakeRecipe: the recipe is there for NEI to display, and the machine has its own way of
// finding recipes (the cutting machine shows one for each of three coolants, the scanner, the assembly line, the
// industrial chisel, …). It isn't "fake": it is what players see in NEI and is found like any other; the recipe just
// carries this fact.
//
// A recipe's number (ref) is its recipes.id. Numbers change with the dataset, so they are only used within one run;
// its key stays the same from one dataset to the next.

export interface RecipeHandler {
  /** The recipe page's key. */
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
  | { kind: 'item'; id: string; meta: number; n: number; g?: number; nbt?: unknown; stackKey?: string }
  | { kind: 'ore'; ore: string; n: number; g?: number; any: [string, number][]; more: number }
  | { kind: 'any'; n: number; g?: number; any: [string, number][]; more: number }

export interface RecipeStack {
  id: string
  meta: number
  n: number
  /** Comes out only with this probability (0–1). */
  chance?: number
  /** The attached data, as typed NBT JSON. */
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
  /** The number: recipes.id. */
  ref: number
  /** Stable content key (`recipes.key`). */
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
  /** A shaped crafting recipe's dimensions. */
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

/** Recipes by number, item and fluid. */
export abstract class RecipeBook {
  abstract readonly handlers: readonly RecipeHandler[]
  /** How many recipes there are in total. */
  abstract readonly size: number
  /** How many of them the game marks as "for display in NEI" (fake:true). They can be found as usual. */
  abstract readonly fake: number

  /** Whether data.sqlite is still the file this book was read from: a plan must not mix two datasets. */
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

  /** A fluid's display name; undefined when the dataset has no such fluid. */
  abstract fluidName(fluid: string): string | undefined

  /** All fluids: registry name and name. */
  abstract fluidEntries(): IterableIterator<[string, string]>

  /** How many kinds of things can be made, and how many are used as ingredients. */
  abstract get counts(): { products: number; ingredients: number }

  /** Reads one recipe. Returns undefined when the number is wrong or the recipe can't be read. */
  abstract get(ref: number): Recipe | undefined

  /** Looks up a recipe by its stable content key. */
  abstract getByKey(key: string): Recipe | undefined

  /**
   * The recipe to plan with for a listed ref. A bee or crop page of the recipe book states no growth or work cycle, so
   * its registry record (hidden from listings) is returned in its place; every other ref gives the same as `get`.
   */
  abstract planningRecipe(ref: number): Recipe | undefined

  /** `getByKey`, which also finds the registry records `planningRecipe` returns. */
  abstract planningRecipeByKey(key: string): Recipe | undefined

  /** The recipe's NEI page and the game's order of its outputs, as far as the data records them. */
  abstract gamePage(key: string): GamePage | undefined

  /** The number of the recipe with this stable content key. */
  abstract refOfKey(key: string): number | undefined

  /** The recipe's row and slots as the database has them, for the snapshot a plan keeps of it. */
  abstract rawSnapshot(ref: number): Record<string, unknown> | undefined

  /** The rows of the dataset table, by which a plan tells one dataset from another. */
  abstract datasetInfo(): Record<string, string>

  abstract close(): void
}
