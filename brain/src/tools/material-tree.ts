// Walks the whole tree of what it takes to make something and does the arithmetic. Pure computation: it only reads
// the recipe book and the item table and doesn't touch the body.
//
// Which route to take isn't decided here: which recipe is used for each thing (or not making it and wanting it
// ready-made) is up to the chooser function the caller gives (Choose).
// The chooser can be "only the recipes that were named", a lookup in a recorded table, or a pick by a list of
// preferred methods; the walk is the same for all of them.
// Only things unrelated to "which one to choose" are settled here:
//   - What counts as the same thing: items registered under a material part's ore dictionary name (steel ingot, steel
//     plate, …) count as the same by that name, whichever mod they come from;
//     a slot that says "any xxx" in a recipe goes by that ore dictionary name; everything else by id/meta; fluids by
//     registry name. See TreeThing.key.
//     When two slots are written differently but settle on the same product of the same recipe ("copper foil" and
//     "copper foil or annealed copper foil"), they are merged into one thing and their amounts added.
//   - Loops: when the chosen recipe needs something above it in the tree (an ingot ground into dust, the dust smelted
//     back into the ingot), that recipe isn't followed further, the thing counts as a raw material, and which recipe
//     looped back is recorded.
//   - Not consumed (molds, hand tools, those with amount 0 in the recipe): one is enough for the whole tree. Whether
//     to make it is also asked of the chooser (asked.kept).
//   - Amounts: multiplied down the tree; when a round makes several, rounds are rounded up; fluids are in mB.
//     Products that only come with a chance don't count.
//   - Programmed circuits don't count as ingredients.
//   - Stock (optional, run's have): what there is of a thing is used first and only the missing part is followed
//     down; when there is enough, the part below it needn't be made. The target itself isn't deducted.

import { ANY_META } from '../packdata/index.ts'
import { isCertain, isProduct } from '../packdata/recipes.ts'
import type { Recipe, RecipeBook, RecipeFluid, RecipeHandler, RecipeSlot } from '../packdata/index.ts'
import type { ItemTable } from '../packdata/items.ts'
import { circuitOf, fluidOptions, isTool, mergedSlots, unifiedOre } from './recipe-book.ts'

/**
 * At most this many kinds of items (registered under one ore dictionary name) and this many recipes are looked at for
 * one thing.
 */
const MEMBERS_MAX = 80
const REFS_MAX = 3000
const REFS_CHUNK = 250
/**
 * At most this many things to make are expanded in the whole tree; then it stops, and the rest count as raw materials
 * with a record of it (cut).
 */
export const TREE_MAX_THINGS = 4000

export interface TreeThing<N = unknown> {
  /**
   * Which thing this is, stable within a recipe book (it can serve as the key of a table):
   * ore:<ore dictionary name> (a material part, or "any xxx"), <id>/<meta>, <id>/* (any meta), any:<id/meta,…> (any
   * of those listed), fluid:<registry name>, fluids:<registry name=ratio|…> (any of the fluids listed).
   */
  key: string
  /** Items: the recipe slot that wants it (used for naming; when it was asked for by name, that slot). */
  slot?: RecipeSlot
  fluid?: { f: string; name: string }
  /**
   * Any one of these fluids does (fluid is the first), and nothing says which: always a leaf. mb is the ratio between
   * them, and the amounts of this thing (needed) count that ratio: needed × mb is what it takes of each.
   */
  fluidAlt?: { f: string; name: string; mb: number }[]
  /** The items that count as "being it". */
  members: { id: string; meta: number }[]
  /** How many levels from the target (the target is 0), counted along the shortest path. */
  level: number
  /** What the chooser returned with it (what this was decided by, why it isn't made), kept unchanged. */
  note?: N
  // ── Those to make ──
  recipe?: Recipe
  /** How much a round makes (items by count, fluids in mB). */
  yield?: number
  /** Which item is made (when there are several under one ore dictionary name, the one the recipe produces). */
  made?: { id: string; meta: number }
  /** What its recipe needs. kept: not consumed (one is enough for the whole tree). */
  inputs: { thing: TreeThing<N>; n: number; kept: boolean }[]
  // ── Those not made (raw materials) ──
  /** The chosen recipe needs something above it (or itself): which recipe, and which thing it needs. */
  loop?: { recipe: Recipe; needs: TreeThing<N> }
  /** The chosen recipe can't make it. */
  unfit?: Recipe
  /** The limit was reached, so it wasn't asked. */
  cut?: boolean
  // ── Amounts ──
  /** How much is needed in all (items by count, fluids in mB). */
  needed: number
  /**
   * How much of it is covered by stock (0 when no stock was given). For things to make, rounds count only the rest;
   * for raw materials, the rest is what is still missing.
   */
  fromStock: number
  rounds: number
  /** It was only ever wanted as "not consumed" (the amount is 1). */
  keptOnly: boolean
}

/**
 * Which recipes there are for a thing, for the chooser to look at. Reading a recipe (get) reads a file, so everything
 * is computed only when used.
 */
export interface Options {
  /** Numbers of the recipes that make it, in the recipe book's order. */
  refs(): readonly number[]
  /**
   * How much of this thing the recipe makes per round (not counting what only comes with a chance), and which item;
   * n: 0 when it doesn't make it.
   */
  yield(recipe: Recipe): { n: number; product?: string }
  /**
   * Whether this recipe takes the thing itself as an ingredient (charging, repairing, upgrading, swapping between
   * forms of the same thing).
   */
  feedsOnItself(recipe: Recipe): boolean
  /**
   * In the recipe book's order, the first recipe that makes it without taking it as an ingredient; accept filters the
   * way of processing (which page).
   */
  first(accept?: (way: RecipeHandler) => boolean): Recipe | undefined
  /**
   * Like first, but gives the first limit of them (to see whether there is "only one, no choice", or to show one of
   * each method).
   */
  recipes(limit: number, accept?: (way: RecipeHandler) => boolean): Recipe[]
  /** How many recipes each way of making it has (doesn't read files). */
  ways(): Map<RecipeHandler, number>
}

/** How it came to be asked about this time. */
export interface Asked {
  /** It is the target. */
  target: boolean
  /**
   * So far it was only wanted as "not consumed" (molds, tools); if it is later wanted as an ingredient, it is asked
   * about again.
   */
  kept: boolean
}

/**
 * Which recipe to use; without recipe it isn't made and is wanted ready-made. note is recorded on the thing
 * unchanged.
 */
export interface Choice<N = unknown> {
  recipe?: Recipe
  note?: N
}

export type Choose<N = unknown> = (thing: TreeThing<N>, options: Options, asked: Asked) => Choice<N>

export interface TreeResult<N = unknown> {
  target: TreeThing<N>
  /** Those to make, the ones made first in front (what later rows need comes earlier). */
  made: TreeThing<N>[]
  /** Items wanted ready-made (consumed), the ones wanted first in front. */
  raw: TreeThing<N>[]
  /** Not consumed, one is enough for the whole tree, and not made either. */
  kept: TreeThing<N>[]
  /** Fluids wanted ready-made. */
  fluids: TreeThing<N>[]
  /**
   * Those for which stock was used (things to make, raw materials and unconsumed ones can all be in it), the ones
   * nearest to the target in front.
   */
  stocked: TreeThing<N>[]
  /** The limit was reached before the walk was finished. */
  cut: boolean
}

/**
 * "Which thing" a recipe slot is (TreeThing.key): items registered under a material part's ore dictionary name count
 * as the same by that name (whichever mod),
 * "any xxx" goes by the ore dictionary name, everything else by id/meta.
 */
export function thingKeyOfSlot(slot: RecipeSlot, items: ItemTable | undefined): string {
  if (slot.kind === 'item') {
    const ore = slot.meta === ANY_META ? undefined : unifiedOre(items?.get(slot.id, slot.meta))
    if (ore !== undefined) return `ore:${ore}`
    return slot.meta === ANY_META ? `${slot.id}/*` : `${slot.id}/${slot.meta}`
  }
  return slot.kind === 'ore' ? `ore:${slot.ore}` : `any:${slot.any.map((a) => a.join('/')).join(',')}`
}

export const thingKeyOfFluid = (fluid: string): string => `fluid:${fluid}`

/** The pages that take finished products apart into materials (arc furnace recycling, macerator recycling, …). */
export const isRecycling = (way: RecipeHandler | undefined): boolean => /recycling/i.test(way?.key ?? '')

/** Whether this product of the recipe satisfies what that ingredient slot wants. */
export function serves(slot: RecipeSlot, out: { id: string; meta: number }, items: ItemTable | undefined): boolean {
  if (slot.kind === 'item') {
    if (slot.id === out.id && (slot.meta === ANY_META || slot.meta === out.meta)) return true
    // Another id under the same material part's ore dictionary name (EnderIO's dark steel ingot and GregTech's)
    const a = slot.meta === ANY_META ? undefined : unifiedOre(items?.get(slot.id, slot.meta))
    return a !== undefined && a === unifiedOre(items?.get(out.id, out.meta))
  }
  if (slot.any.some(([id, meta]) => id === out.id && (meta === ANY_META || meta === out.meta))) return true
  return slot.kind === 'ore' && items?.get(out.id, out.meta)?.ores?.includes(slot.ore) === true
}

const divisor = (a: number, b: number): number => (b === 0 ? a : divisor(b, a % b))

export class MaterialTree<N = unknown> {
  private readonly book: RecipeBook | undefined
  private readonly items: ItemTable | undefined
  private readonly choose: Choose<N>
  private readonly things = new Map<string, TreeThing<N>>()
  /**
   * Which thing a product of a recipe already counts as; things that later settle on the same product of the same
   * recipe are merged into it (alias).
   */
  private readonly producers = new Map<string, TreeThing<N>>()
  private readonly alias = new Map<TreeThing<N>, TreeThing<N>>()
  /** Things already seen; the value is whether it was "not consumed" when it was last asked about. */
  private readonly visited = new Map<TreeThing<N>, boolean>()
  private madeCount = 0
  private cut = false

  /** book may be absent (when there are only made-up "recipes" such as the chisel's): then Options finds no recipes. */
  constructor(book: RecipeBook | undefined, items: ItemTable | undefined, choose: Choose<N>) {
    this.book = book
    this.items = items
    this.choose = choose
  }

  // ── A thing ──

  private keyOfSlot(slot: RecipeSlot): string {
    return thingKeyOfSlot(slot, this.items)
  }

  private thingOfSlot(slot: RecipeSlot): TreeThing<N> {
    const key = this.keyOfSlot(slot)
    let thing = this.things.get(key)
    if (!thing) {
      const members =
        slot.kind === 'item'
          ? key.startsWith('ore:')
            ? this.membersOf(key.slice(4), [[slot.id, slot.meta]])
            : [{ id: slot.id, meta: slot.meta === ANY_META ? 0 : slot.meta }]
          : slot.kind === 'ore'
            ? this.membersOf(slot.ore, slot.any)
            : slot.any.slice(0, MEMBERS_MAX).map(([id, meta]) => ({ id, meta: meta === ANY_META ? 0 : meta }))
      thing = { key, slot, members, level: 0, inputs: [], needed: 0, fromStock: 0, rounds: 0, keptOnly: false }
      this.things.set(key, thing)
    } else if (thing.slot && thing.slot.kind !== 'item' && slot.kind === 'item') {
      // The same thing was first wanted by an "any xxx" and is now wanted by name: use the named one for its name
      thing.slot = slot
    }
    return thing
  }

  private thingOfFluid(f: { f: string; name: string }): TreeThing<N> {
    const key = thingKeyOfFluid(f.f)
    let thing = this.things.get(key)
    if (!thing) {
      thing = { key, fluid: { f: f.f, name: f.name }, members: [], level: 0, inputs: [], needed: 0, fromStock: 0, rounds: 0, keptOnly: false }
      this.things.set(key, thing)
    }
    return thing
  }

  /**
   * What one fluid slot takes. With alternatives: the first one the choice function has a recipe for, when that recipe
   * does not lead back up the tree; with none, one leaf for the whole group. Groups in the same ratio are one thing.
   */
  private inputOfFluid(f: RecipeFluid, above: ReadonlySet<TreeThing<N>>): { thing: TreeThing<N>; n: number } {
    const options = fluidOptions(f)
    if (options.length === 1) return { thing: this.thingOfFluid(f), n: f.mb }
    for (const option of options) {
      const thing = this.thingOfFluid(option)
      if (above.has(this.canon(thing))) continue
      if (thing.recipe || this.choose(thing, this.optionsOf(thing), { target: false, kept: false }).recipe) return { thing, n: option.mb }
    }
    // Whole amounts are reduced to their ratio; others stay as they are
    const whole = options.every((o) => Number.isInteger(o.mb) && o.mb > 0)
    const unit = whole ? options.reduce((n, o) => divisor(n, o.mb), 0) : 1
    const alt = options.map((o) => ({ f: o.f, name: o.name, mb: o.mb / unit }))
    const key = `fluids:${alt.map((o) => `${o.f}=${o.mb}`).join('|')}`
    let thing = this.things.get(key)
    if (!thing) {
      thing = { key, fluid: { f: f.f, name: f.name }, fluidAlt: alt, members: [], level: 0, inputs: [], needed: 0, fromStock: 0, rounds: 0, keptOnly: false }
      this.things.set(key, thing)
    }
    return { thing, n: unit }
  }

  /** The items under an ore dictionary name: those listed in the recipe plus those registered in the item table. */
  private membersOf(ore: string, listed: readonly [string, number][]): { id: string; meta: number }[] {
    const out = new Map<string, { id: string; meta: number }>()
    for (const [id, meta] of listed) if (meta !== ANY_META) out.set(`${id}/${meta}`, { id, meta })
    for (const item of this.items?.withOre(ore) ?? []) if (item.meta !== ANY_META) out.set(`${item.id}/${item.meta}`, { id: item.id, meta: item.meta })
    return [...out.values()].slice(0, MEMBERS_MAX)
  }

  /** One that was merged into another counts as that one. */
  private canon(thing: TreeThing<N>): TreeThing<N> {
    return this.alias.get(thing) ?? thing
  }

  // ── Which recipes a thing has ──

  private refsOf(thing: TreeThing<N>): number[] {
    if (!this.book) return []
    if (thing.fluid) return [...this.book.makesFluid(thing.fluid.f)]
    const lists = thing.members.map((m) => this.book!.makesOf(m.id, m.meta))
    if (lists.length === 1) return lists[0]!.length > REFS_MAX ? lists[0]!.slice(0, REFS_MAX) : [...lists[0]!]
    // When several items count, take a stretch from each in turn: electric tools have hundreds of recipes each and
    // mustn't crowd out the ordinary one
    const refs = new Set<number>()
    for (let from = 0; refs.size < REFS_MAX && lists.some((list) => list.length > from); from += REFS_CHUNK) {
      for (const list of lists) for (let n = from; n < Math.min(list.length, from + REFS_CHUNK) && refs.size < REFS_MAX; n++) refs.add(list[n]!)
    }
    return [...refs].sort((a, b) => a - b)
  }

  private yieldOf(thing: TreeThing<N>, recipe: Recipe): { n: number; product?: string; made?: { id: string; meta: number } } {
    if (thing.fluid) {
      const n = recipe.fout.filter((o) => o.f === thing.fluid!.f && o.alt === undefined && o.chance === undefined).reduce((sum, o) => sum + o.mb, 0)
      return n > 0 ? { n, product: `fluid:${thing.fluid.f}` } : { n: 0 }
    }
    const slot = thing.slot!
    const outs = recipe.out.filter((o) => isCertain(o) && (serves(slot, o, this.items) || thing.members.some((m) => isProduct(o, m.id, m.meta))))
    if (outs.length === 0) return { n: 0 }
    // A product of any meta stands for the one that was wanted
    const first = outs[0]!
    const made = { id: first.id, meta: first.meta === ANY_META ? (thing.members.find((m) => m.id === first.id)?.meta ?? 0) : first.meta }
    return { n: outs.reduce((sum, o) => sum + o.n, 0), product: `${made.id}/${made.meta}`, made }
  }

  private feedsOnItself(thing: TreeThing<N>, recipe: Recipe): boolean {
    // A slot that also takes another fluid does not need this one
    if (thing.fluid) return recipe.fin.some((f) => f.alt === undefined && f.f === thing.fluid!.f)
    return recipe.in.some((s) => this.keyOfSlot(s) === thing.key || thing.members.some((m) => serves(s, m, this.items)))
  }

  private optionsOf(thing: TreeThing<N>): Options {
    let refs: number[] | undefined
    const all = (): number[] => (refs ??= this.refsOf(thing))
    const valid = (limit: number, accept?: (way: RecipeHandler) => boolean): Recipe[] => {
      const out: Recipe[] = []
      for (const ref of all()) {
        if (out.length >= limit) break
        const way = this.book?.handlerOfRecipe(ref)
        if (!way || (accept && !accept(way))) continue
        const recipe = this.book?.get(ref)
        if (recipe && this.yieldOf(thing, recipe).n > 0 && !this.feedsOnItself(thing, recipe)) out.push(recipe)
      }
      return out
    }
    return {
      refs: all,
      yield: (recipe) => {
        const y = this.yieldOf(thing, recipe)
        return y.product !== undefined ? { n: y.n, product: y.product } : { n: y.n }
      },
      feedsOnItself: (recipe) => this.feedsOnItself(thing, recipe),
      first: (accept) => valid(1, accept)[0],
      recipes: valid,
      ways: () => {
        const ways = new Map<RecipeHandler, number>()
        for (const ref of all()) {
          const way = this.book?.handlerOfRecipe(ref)
          if (way) ways.set(way, (ways.get(way) ?? 0) + 1)
        }
        return ways
      },
    }
  }

  // ── The walk ──

  private visit(thing: TreeThing<N>, path: TreeThing<N>[], asked: Asked): void {
    const before = this.visited.get(thing)
    // Once seen it isn't asked about again, with one exception: last time it was only "not consumed" and wasn't made,
    // and this time it is wanted as an ingredient
    // A group of fluids nobody decided between has no recipe to ask for
    if (thing.fluidAlt) return
    if (before !== undefined && !(before && !asked.kept && thing.recipe === undefined && thing.loop === undefined && !this.alias.has(thing))) return
    this.visited.set(thing, asked.kept)
    if (this.madeCount >= TREE_MAX_THINGS) {
      this.cut = true
      thing.cut = true
      return
    }
    const choice = this.choose(thing, this.optionsOf(thing), asked)
    if (choice.note !== undefined) thing.note = choice.note
    else delete thing.note
    if (choice.recipe) this.use(thing, choice.recipe, path)
  }

  private use(thing: TreeThing<N>, recipe: Recipe, path: TreeThing<N>[]): void {
    const y = this.yieldOf(thing, recipe)
    if (y.n === 0) {
      thing.unfit = recipe
      return
    }
    // This product of the recipe already counts as another thing: merge into it (if that thing is above, this has
    // looped back)
    const product = `${recipe.ref}|${y.product}`
    const same = this.producers.get(product)
    if (same && same !== thing) {
      if (path.includes(same)) thing.loop = { recipe, needs: same }
      else this.alias.set(thing, same)
      return
    }
    const slots = mergedSlots(recipe.in).filter((s) => circuitOf(s) === undefined)
    const stays = (s: RecipeSlot): boolean => s.n === 0 || isTool(s)
    // It needs something above it in the tree (or itself): don't follow this recipe further
    const above = new Set([...path, thing])
    const fluids = recipe.fin.map((f) => this.inputOfFluid(f, above))
    for (const child of [...slots.filter((s) => !stays(s)).map((s) => this.thingOfSlot(s)), ...fluids.map((f) => f.thing)]) {
      if (above.has(this.canon(child))) {
        thing.loop = { recipe, needs: this.canon(child) }
        return
      }
    }
    this.producers.set(product, thing)
    thing.recipe = recipe
    thing.yield = y.n
    if (y.made) thing.made = y.made
    this.madeCount++
    path.push(thing)
    for (const s of slots) {
      const child = this.thingOfSlot(s)
      thing.inputs.push({ thing: child, n: s.n, kept: stays(s) })
      this.visit(child, path, { target: false, kept: stays(s) })
    }
    for (const { thing: child, n } of fluids) {
      thing.inputs.push({ thing: child, n, kept: false })
      this.visit(child, path, { target: false, kept: false })
    }
    path.pop()
  }

  /**
   * Walks the tree once: settles which recipe each thing uses (by asking the chooser) and returns the target. The
   * amounts aren't computed yet (count does that);
   * in between, all() can be used to look up the stock. An object walks only once.
   */
  walk(target: { slot: RecipeSlot } | { fluid: RecipeFluid | { f: string; name: string } }): TreeThing<N> {
    const top = 'slot' in target ? this.thingOfSlot(target.slot) : this.thingOfFluid(target.fluid)
    this.visit(top, [], { target: true, kept: false })
    this.top = top
    return top
  }

  /** Everything in the tree (after the walk; things merged into others don't count), the target first. */
  all(): TreeThing<N>[] {
    return this.order()
  }

  /**
   * Walks the tree and computes the amounts. The target is an item (written like a recipe slot) or a fluid; count is
   * a number of items or mB.
   */
  run(target: { slot: RecipeSlot } | { fluid: RecipeFluid | { f: string; name: string } }, count: number, have?: (thing: TreeThing<N>) => number): TreeResult<N> {
    this.walk(target)
    return this.count(count, have)
  }

  private top: TreeThing<N> | undefined
  private ordered: TreeThing<N>[] | undefined

  /**
   * Things that use others come before them (the target first): amounts are computed in this order, so when a thing's
   * turn comes, everything wanted of it has been added up.
   */
  private order(): TreeThing<N>[] {
    if (this.ordered) return this.ordered
    const top = this.top
    if (!top) return []

    const order: TreeThing<N>[] = []
    const seen = new Set<TreeThing<N>>()
    const walk = (t: TreeThing<N>): void => {
      if (seen.has(t)) return
      seen.add(t)
      for (const input of t.inputs) {
        input.thing = this.canon(input.thing)
        walk(input.thing)
      }
      order.unshift(t)
    }
    walk(top)
    // Level: the shortest path from the target
    const level = new Map<TreeThing<N>, number>([[top, 0]])
    for (const t of order) for (const input of t.inputs) level.set(input.thing, Math.min(level.get(input.thing) ?? Infinity, (level.get(t) ?? 0) + 1))
    for (const [t, n] of level) t.level = n
    this.ordered = order
    return order
  }

  /**
   * Computes the amounts (after walk). have: how much there is of a thing (stock); that is used first and only the
   * missing part is followed down; the target itself isn't deducted. It can be computed again with a different have.
   */
  count(count: number, have?: (thing: TreeThing<N>) => number): TreeResult<N> {
    const top = this.top
    if (!top) throw new Error('walk() first')
    const order = this.order()
    for (const t of order) {
      t.needed = 0
      t.fromStock = 0
      t.rounds = 0
      t.keptOnly = false
    }
    top.needed = count
    const keptAsked = new Set<TreeThing<N>>()
    const consumed = new Set<TreeThing<N>>([top])
    const counted = new Set<TreeThing<N>>()
    // Those not made: in the order they were wanted (from the target down, and within a recipe in the order of its
    // slots)
    const leaves: TreeThing<N>[] = []
    const stocked: TreeThing<N>[] = []
    for (const t of order) {
      counted.add(t)
      if (t.needed <= 0) continue
      if (have && t !== top) {
        t.fromStock = Math.max(0, Math.min(t.needed, Math.floor(have(t))))
        if (t.fromStock > 0) stocked.push(t)
      }
      if (!t.recipe) continue
      t.rounds = Math.ceil((t.needed - t.fromStock) / (t.yield ?? 1))
      // There is enough in stock: the part below it needn't be made
      if (t.rounds === 0) continue
      for (const input of t.inputs) {
        if (!input.thing.recipe && !leaves.includes(input.thing)) leaves.push(input.thing)
        if (input.kept) {
          // Not consumed: one is enough for the whole tree (when making it needs it itself, such as a die whose plate
          // is pressed with the die, nothing is added)
          if (!keptAsked.has(input.thing) && !counted.has(input.thing)) {
            keptAsked.add(input.thing)
            input.thing.needed += 1
          }
        } else {
          consumed.add(input.thing)
          input.thing.needed += input.n * t.rounds
        }
      }
    }
    for (const t of order) t.keptOnly = keptAsked.has(t) && !consumed.has(t)
    if (!top.recipe) leaves.push(top)
    return {
      target: top,
      made: order.filter((t) => t.recipe !== undefined && t.rounds > 0).reverse(),
      raw: leaves.filter((t) => !t.fluid && !t.keptOnly),
      kept: leaves.filter((t) => !t.fluid && t.keptOnly),
      fluids: leaves.filter((t) => t.fluid !== undefined),
      stocked,
      cut: this.cut,
    }
  }
}
