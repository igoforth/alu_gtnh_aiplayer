// total_materials (a library function: not in the tool list sent to the model, called from programs, and it also runs
// when the model calls it directly): what the whole tree needs to make something, and which jobs come first.
//
// Which recipe each thing to make uses is settled in this order. All of it was decided by others, and nothing is
// chosen for them here:
//   1. what this very call named (recipes, chisel);
//   2. the recipe the base methods record for this thing;
//      (when the base methods say it is "ready-made", it isn't followed further and is recorded as a raw material
//      wanted ready-made)
//   3. the base methods' way for this kind of part (plate ← bending machine, from ingot);
//      "which to use when two methods take the same materials" (shaped crafting over the assembler, only when no
//      tools are needed by hand): when the condition holds, that one is used;
//   4. the base methods' overall order: the foremost method that can make it;
//   5. there is only one method with only one recipe: no choice;
//   6. none of these: it isn't expanded but listed under "no method decided", with its methods laid out. Once it is
//      decided (recorded in the base methods, or named in a call) and computed again, the walk goes on from there.
// When a slot accepts several fluids: if one was named or has a recorded recipe, that one is used; if none was, all
// are listed with their amounts, and nothing is chosen for the caller.
// Fluids are only followed further when named or recorded, otherwise they are recorded as fluids wanted ready-made
// ("no choice" and "overall order" don't apply to fluids: recipes that give them as a byproduct are everywhere).
//
// Stock (looked at by default): what there is gets used first, only the missing part is followed down, and it lists
// where the used stock is; what is in containers attached to pipes or hoppers is counted in a separate column and not
// included (that is the owner's automation);
// what is in machines doesn't count. stock: false computes from zero.
// The tree walk and arithmetic are in material-tree.ts; here are the chooser, the stock lookup, and the layout of the
// result.

import { _, t as tr } from '../i18n/agent.ts'
import { ANY_META } from '../packdata/index.ts'
import { gameName } from '../packdata/names.ts'
import type { FluidInfo, Recipe, RecipeHandler, RecipeSlot } from '../packdata/index.ts'
import type { ItemTable } from '../packdata/items.ts'
import { BridgeError } from '../bridge/protocol.ts'
import type { AttachedBlock, MachineInfo, StockQuery } from '../bridge/protocol.ts'
import type { MachineMethod, Method, PartMethod, ReadyMethod, SameMethod, ThingMethod } from '../store/methods.ts'
import { CHISEL_COST, CHISEL_WAY } from './chisel.ts'
import { formatPos, itemKey, mergeStockPlaces } from './format.ts'
import { MaterialTree, TREE_MAX_THINGS, isRecycling } from './material-tree.ts'
import type { Choose, Options, TreeResult, TreeThing } from './material-tree.ts'
import { comesFrom, handlersOf, methodSource, oresOfThing, partMethodFor, readyMethodFor, recipeText, resolveMark, sameIngredients } from './methods.ts'
import type { MethodAccess } from './methods.ts'
import {
  MACHINES_REACH,
  isTool,
  availability,
  carried,
  fluidInside,
  fluidLabel,
  lookAround,
  machineText,
  namer,
  otherMachines,
  quantity,
  runsWay,
  scanContainers,
  signature,
  slotName,
  spread,
  wayKind,
  whereItStands,
} from './recipe-book.ts'
import type { Namer, Surroundings } from './recipe-book.ts'
import { cube } from './reach.ts'
import { arr, bool, int, obj, str } from './schema.ts'
import { DEFAULT_RESULT_MAX_CHARS, fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'

const RECIPES_MAX = 2000
const CHISEL_MAX = 200
/**
 * At most this many recipes are read to see whether a thing has "only one recipe", and looked at when finding a
 * recipe by the method for "a kind of part".
 */
const ONLY_SCAN = 12
const PART_SCAN = 40
/**
 * The text lays out at most this many things under "no method decided" in detail (each with at most this many
 * methods); further ones are listed by name only, and data has all of them.
 */
const UNDECIDED_SHOWN = 20
const UNDECIDED_WAYS = 5
/** A list has at most this many entries in the text (data has all of them). */
const LISTED_MAX = 60
/**
 * Everything besides the job list takes at most this share of a result; beyond it, each list shows a few entries
 * fewer.
 */
const TOTALS_SHARE = 0.7
/**
 * Looking up stock: at most this many things the body is asked about at once, and how far it looks; four points
 * offset around are each asked once (as when find_in_containers looks at the whole base).
 */
const STOCK_BATCH = 24
const STOCK_RADIUS = 64
const STOCK_STEP = 48
const ANY_QUERIES_MAX = 6
/** A chisel step is computed as a "recipe": its number is negative (real recipes count from 0), one in and one out. */
const CHISEL_HANDLER: RecipeHandler = { key: 'chisel', name: 'chisel', machines: [], grid: false, gregtech: false }
const isChiselStep = (r: Recipe): boolean => r.ref < 0

// ── Which recipe each thing uses ──

type Rule = 'named' | 'thing' | 'part' | 'same' | 'order' | 'only'

interface Note {
  /** What it was decided by. */
  rule?: Rule
  /** Which entry of the base methods it follows. */
  method?: Method
  /** When following the "overall order": which method matched. */
  orderWay?: string
  /**
   * Undecided: there is more than one recipe, and no rule covers it. Its options are kept for laying out the methods.
   */
  undecided?: Options
  /** The recipe the base methods record for it can't be found in the recipe book any more. */
  stale?: ThingMethod
  /**
   * The method for its kind of part can't be used: that method has no recipe that makes it (or none from that stock).
   */
  partMiss?: PartMethod
  /** Only pages it can't operate make it (things that happen in the world, info pages). */
  onlyOther?: string[]
  /** The base methods say it is ready-made: don't follow it further. */
  ready?: ReadyMethod
}

/** Methods it can operate itself (crafting grid, machines); recycling pages don't count. */
const runnable = (way: RecipeHandler): boolean => !isRecycling(way) && wayKind(way) !== 'other'

function chooseByMethods(chosen: readonly Recipe[], methods: MethodAccess | undefined, env: { book: NonNullable<ToolContext['packdata']>['recipes']; items: ItemTable | undefined }): Choose<Note> {
  const makes = new Map<number, string>()
  const all = methods?.list() ?? []
  const order = methods?.order()
  const rules = all.filter((m): m is SameMethod => m.kind === 'same')
  return (thing, options, asked) => {
    // 1. Named this time: a recipe serves as the method for only one of its products
    for (const recipe of chosen) {
      const y = options.yield(recipe)
      if (y.n === 0 || (makes.get(recipe.ref) ?? y.product) !== y.product) continue
      makes.set(recipe.ref, y.product!)
      return { recipe, note: { rule: 'named' } }
    }
    const note: Note = {}
    // 2. The recipe the base methods record for this thing
    const own = methods?.thingFor(thing.key)
    if (own) {
      const recipe = resolveMark(own.recipe, env.book, env.items, options.refs)
      if (recipe && options.yield(recipe).n > 0) return { recipe, note: { rule: 'thing', method: own } }
      note.stale = own
    }
    // This is as far as fluids go: one that wasn't named and has no recorded recipe is wanted ready-made
    if (thing.fluid) return { note }
    // Ready-made: don't follow it further (except the target itself)
    const ready = asked.target ? undefined : readyMethodFor(all, thing, env.items)
    if (ready) return { note: { ...note, ready } }
    // 3. The method for its kind of part
    const part = partMethodFor(all, oresOfThing(thing, env.items))
    if (part) {
      const ways = new Set(handlersOf(env.book, part.entry.way))
      const recipe = options.recipes(PART_SCAN, (way) => ways.has(way)).find((r) => part.entry.from === undefined || comesFrom(r, part.entry.from, part.material, env.items))
      if (recipe) return { recipe, note: { ...note, rule: 'part', method: part.entry } }
      note.partMiss = part.entry
    }
    // 3b. Which to use when two methods take the same materials: both can make it, and a pair of their recipes takes
    // the same materials (when use must need no tools, that one needs none)
    for (const rule of rules) {
      const useWays = new Set(handlersOf(env.book, rule.use))
      const overWays = new Set(handlersOf(env.book, rule.over))
      const over = options.recipes(PART_SCAN, (way) => overWays.has(way))
      if (over.length === 0) continue
      for (const recipe of options.recipes(PART_SCAN, (way) => useWays.has(way))) {
        if (rule.noTools && recipe.in.some(isTool)) continue
        if (over.some((other) => sameIngredients(recipe, other, options.yield(recipe).n, options.yield(other).n, env.items))) return { recipe, note: { ...note, rule: 'same', method: rule } }
      }
    }
    // 4. Overall order
    for (const way of order?.ways ?? []) {
      const ways = new Set(handlersOf(env.book, way))
      const recipe = options.first((w) => ways.has(w))
      if (recipe) return { recipe, note: { ...note, rule: 'order', method: order!, orderWay: way } }
    }
    // 5. No choice: one method, one recipe (exact duplicates in the recipe book count as one)
    const distinct = new Map<string, Recipe>()
    for (const recipe of options.recipes(ONLY_SCAN, runnable)) if (!distinct.has(signature(recipe))) distinct.set(signature(recipe), recipe)
    if (distinct.size === 1) return { recipe: [...distinct.values()][0]!, note: { ...note, rule: 'only' } }
    if (distinct.size === 0) {
      const other = [...new Set([...options.ways().keys()].filter((way) => !isRecycling(way) && wayKind(way) === 'other').map((way) => way.name))]
      return { note: { ...note, ...(other.length > 0 ? { onlyOther: other } : {}) } }
    }
    // 6. Undecided
    return { note: { ...note, undecided: options } }
  }
}

// ── Stock ──

interface Place {
  x: number
  y: number
  z: number
  /** In another dimension: a block a network reads across dimensions. */
  dim?: number
  container?: string
  count: number
  /** Container attached to pipes or hoppers (also counted as stock with automated: true): what is attached */
  by?: string
}

interface Held {
  /** What can be taken: in chests and drawers (not those attached to pipes, nor machines), plus what is carried. */
  free: number
  places: Place[]
  carried: number
  /** In containers attached to pipes or hoppers: not included. */
  automated: number
  automatedPlaces: (Place & { by: string })[]
}

interface Storage {
  held: Map<TreeThing<Note>, Held>
  /** How many containers were looked at. */
  containers: number
  /** There were too many containers to scan them all (it may not be fully known which have pipes attached). */
  cut: boolean
}

const posKey = (p: { x: number; y: number; z: number }): string => `${p.x},${p.y},${p.z}`
/**
 * What the hoppers and pipes attached to a container are called (names only; attachedText in format.ts is a whole
 * sentence with coordinates).
 */
const attachedNames = (attached: readonly AttachedBlock[]): string => attached.map((a) => a.name ?? a.kind ?? 'a pipe').join(', ')

/**
 * How to ask the body about a thing: ore dictionary name, id/meta, any meta; "any of several" is asked one kind at a
 * time (at most ANY_QUERIES_MAX kinds). Fluids aren't asked about.
 */
function queriesOf(thing: TreeThing<Note>): StockQuery[] {
  if (thing.fluid) return []
  if (thing.key.startsWith('ore:')) return [{ ore: thing.key.slice(4) }]
  const slot = thing.slot!
  if (slot.kind === 'item') return [slot.meta === ANY_META ? { id: slot.id } : { id: slot.id, meta: slot.meta }]
  return slot.any.slice(0, ANY_QUERIES_MAX).map(([id, meta]) => (meta === ANY_META ? { id } : { id, meta }))
}

/**
 * How many of these things the whole base has in stock, and where. What is in machines (and their buses and hatches)
 * doesn't count as stock; what is in containers attached to pipes or hoppers is recorded separately.
 * Returns the reason when it can't be asked (not connected, not online).
 */
async function lookIntoStorage(ctx: ToolContext, things: readonly TreeThing<Note>[], around: Surroundings, countAutomated = false): Promise<Storage | { error: string }> {
  try {
    const me = await whereItStands(ctx)
    if (!me) return { error: `offline: ${ctx.botName} is not in the game world` }
    const [scan, status] = await Promise.all([scanContainers(ctx, me), ctx.bridge.botStatus(ctx.botName)])
    // Whether each container is a machine, and whether pipes are attached
    const flags = new Map<string, { machine?: true; attached?: AttachedBlock[] }>()
    for (const m of around.machines) {
      flags.set(posKey(m), { machine: true })
      for (const h of [...(m.inputBuses ?? []), ...(m.outputBuses ?? []), ...(m.inputHatches ?? []), ...(m.outputHatches ?? [])]) flags.set(posKey(h), { machine: true })
    }
    // Machines the body can't read but the recipe book knows (a furnace's fuel and products not taken out aren't
    // stock either)
    around.others ??= ctx.packdata?.recipes ? otherMachines(scan.containers, around.machines, ctx.packdata.recipes, ctx.packdata.items, me) : []
    for (const o of around.others) flags.set(posKey(o), { machine: true })
    // Several blocks sharing one inventory: when any of them has pipes or hoppers attached, all of its contents count
    // as attached to automation (whichever one the body reported)
    const sharedAttached = new Map<string, AttachedBlock[]>()
    for (const c of scan.containers) if (c.shared && c.attached && c.attached.length > 0) sharedAttached.set(c.shared, [...(sharedAttached.get(c.shared) ?? []), ...c.attached])
    for (const c of scan.containers) {
      // A block in another dimension isn't the one at the same position in this dimension: don't overwrite with its
      // marks
      if (c.dim !== undefined) continue
      const known = flags.get(posKey(c))
      const machine = known?.machine === true || c.kind === 'machine' || c.kind === 'drawer_controller'
      const attached = c.shared ? sharedAttached.get(c.shared) : c.attached
      flags.set(posKey(c), { ...(machine ? { machine: true as const } : {}), ...(attached && attached.length > 0 ? { attached } : {}) })
    }
    const have = carried(status.inventory ?? [], ctx.packdata?.items)
    const held = new Map<TreeThing<Note>, Held>()
    const wanted: { thing: TreeThing<Note>; query: StockQuery }[] = []
    for (const thing of things) {
      if (thing.fluid) continue
      held.set(thing, { free: 0, places: [], carried: thing.slot ? have.ofSlot(thing.slot, true) : 0, automated: 0, automatedPlaces: [] })
      for (const query of queriesOf(thing)) wanted.push({ thing, query })
    }
    const points = spread(me, STOCK_STEP)
    for (let from = 0; from < wanted.length; from += STOCK_BATCH) {
      const batch = wanted.slice(from, from + STOCK_BATCH)
      const answers = await Promise.all(points.map((at) => ctx.bridge.worldStock(at, { items: batch.map((b) => b.query), radius: STOCK_RADIUS, areas: points.map((p) => cube(p, STOCK_RADIUS)) })))
      batch.forEach(({ thing }, n) => {
        const h = held.get(thing)!
        // The ranges of the four queries overlap: the same storage place counts once (a block's own slots and the
        // covers on its sides are different storage places; ender chests of the same color are one place;
        // each key counts once)
        for (const place of mergeStockPlaces(answers.map((a) => a.items?.[n]?.places)).places) {
          // A block in another dimension: the one at the same position in this dimension isn't it
          const flag = place.dim === undefined ? flags.get(posKey(place)) : undefined
          // A machine's own slots don't count, unless an ME storage bus faces it (then its contents are the network's
          // stock)
          if (flag?.machine && place.kind !== 'cover' && !place.readBy?.length) continue
          const at: Place = { x: place.x, y: place.y, z: place.z, ...(place.dim !== undefined ? { dim: place.dim } : {}), count: place.count, ...(place.container ? { container: place.container } : {}) }
          // A shared inventory: the one reported this time may be one without automation attached; if any has it, it
          // counts
          const attached = flag?.attached ?? (place.shared ? sharedAttached.get(place.shared) : undefined)
          if (attached && !countAutomated) {
            h.automated += place.count
            h.automatedPlaces.push({ ...at, by: attachedNames(attached) })
          } else {
            h.free += place.count
            h.places.push(attached ? { ...at, by: attachedNames(attached) } : at)
          }
        }
      })
    }
    for (const h of held.values()) {
      h.places.sort((a, b) => b.count - a.count)
      h.free += h.carried
    }
    return { held, containers: scan.containers.length, cut: scan.cut }
  } catch (e) {
    if (e instanceof BridgeError) return { error: e.message }
    throw e
  }
}

// ── The tool ──

interface Input {
  id?: string
  meta?: number
  fluid?: string
  count?: number
  recipes?: number[]
  chisel?: { id: string; meta?: number; from: { id: string; meta?: number } }[]
  stock?: boolean
  automated?: boolean
  from?: number
}

/** What a thing is called: named after the one that is made ("any steel plate" is made as GregTech's steel plate). */
function thingName(t: TreeThing<Note>, nm: Namer, ids: boolean): string {
  if (t.fluid) return (t.fluidAlt ?? [t.fluid]).map((f) => nm.fluid(f)).join(' or ')
  if (t.made) return ids ? nm.label(t.made.id, t.made.meta) : nm.name(t.made.id, t.made.meta)
  return slotName(t.slot!, nm, ids)
}

function thingData(t: TreeThing<Note>, nm: Namer): Record<string, unknown> {
  if (t.fluid) return { fluid: t.fluid.f, name: nm.fluid(t.fluid) }
  if (t.made) return { id: t.made.id, meta: t.made.meta, name: nm.name(t.made.id, t.made.meta) }
  const slot = t.slot!
  const which = slot.kind === 'item' ? { id: slot.id, ...(slot.meta === ANY_META ? {} : { meta: slot.meta }) } : slot.kind === 'ore' ? { ore: slot.ore } : { any: slot.any.map(([id, meta]) => itemKey({ id, meta })) }
  return { ...which, name: slotName(slot, nm, false) }
}

/** What this recipe was decided by, as a phrase in square brackets. */
function ruleText(note: Note | undefined): string {
  if (note?.rule === 'named') return 'named by you'
  if (note?.rule === 'thing') return `base method for it (${note.method!.by === 'owner' ? 'owner' : 'you'})`
  if (note?.rule === 'part') return `base method ${note.method!.key}`
  if (note?.rule === 'same') return `base rule: same ingredients → ${(note.method as SameMethod).use}`
  if (note?.rule === 'order') return `base order: ${note.orderWay}`
  return 'only recipe'
}

export const totalMaterials: Tool = {
  name: 'total_materials',
  brief: "{id | fluid, meta?, count?, recipes?, chisel?, stock?, from?}: what making it takes down the whole tree, by the base's methods, storage deducted -> undecided[{ways}], missing[], jobs[{wave, way, recipe, rounds, makes, rule}], raw[], fluids[], kept[]",
  description:
    "What making a thing takes, down its whole tree, and what to do first. For each thing to make the recipe is: one you name in \"recipes\" (or a \"chisel\" step); else the one the base's methods record for it; else the way they record for its kind of part; else the first way of their order that makes it; else its only recipe, when it has just one. Otherwise it is NOT DECIDED: the tree stops there and its ways are laid out — nothing is chosen for you; record a choice with set_base_method (or name a recipe) and run it again. " +
    'Storage is looked into first: what is there is used, only what is short is expanded, and where it was taken from is listed; what sits in containers with pipes or hoppers attached is listed apart and not counted (automated: true counts it too); stock: false counts everything from nothing. ' +
    'The result: the things not decided; the raw materials still missing; missing capability (ways with no usable machine here, fluids to supply and what the tanks hold); and the jobs, grouped by way and by when they can start. Amounts are multiplied down the tree, rounds rounded up, molds and tools counted once.',
  inputSchema: obj({
    id: str('Item id of the target.'),
    meta: int('Item meta of the target (default 0).', { min: 0 }),
    fluid: str('Instead of "id": a fluid as the target, by its name or internal name; "count" is then mB.', { maxLength: 80 }),
    count: int('How many of the target to make (default 1); for a fluid, mB.', { min: 1, max: 100_000_000 }),
    recipes: arr('Recipe # numbers to use this time: each for the thing it makes, before anything the base\'s methods say.', int('recipe #', { min: 0 }), { max: RECIPES_MAX }),
    chisel: arr(
      'Things to make with a chisel from another block of the same chisel group (find_recipes shows the group): one block gives one block.',
      obj({ id: str('The block wanted.'), meta: int('Its meta (default 0).', { min: 0 }), from: obj({ id: str('The block it is chiselled from.'), meta: int('Its meta (default 0).', { min: 0 }) }, ['id']) }, ['id', 'from']),
      { max: CHISEL_MAX },
    ),
    stock: bool('false: do not look into storage; count everything from nothing.'),
    automated: bool('true: count what sits in containers with pipes or hoppers attached as storage too (default: listed apart, not counted).'),
    from: int('Which job to list from (default 1), when the list of jobs did not fit.', { min: 1 }),
  }),
  async run(ctx: ToolContext, i: Input): Promise<ToolResult | string> {
    const book = ctx.packdata?.recipes
    const items = ctx.packdata?.items
    const carving = ctx.packdata?.carving
    const methods = ctx.methods
    const asked = i.recipes ?? []
    const carved = i.chisel ?? []
    if (!book) return fail('There is no recipe book on this brain, so nothing can be added up.')
    const nm = namer(items, ctx.packdata?.fluids)
    // The target is an item or a fluid (amount in mB)
    const wantsItem = typeof i.id === 'string' && i.id.trim().length > 0
    const wantsFluid = typeof i.fluid === 'string' && i.fluid.trim().length > 0
    if (wantsItem === wantsFluid) return fail('Give exactly one target: "id" (an item) or "fluid" (a fluid; "count" is then mB).')
    let liquid: FluidInfo | undefined
    if (wantsFluid) {
      const table = ctx.packdata?.fluids
      const text = i.fluid!.trim()
      const found = table?.get(text) ? [table.get(text)!] : (table?.search(text).exact ?? [])
      if (found.length !== 1) return fail(found.length === 0 ? `No fluid is named "${text}": give its internal name (find_item shows it in brackets).` : `${found.length} fluids are named "${text}": ${found.map(fluidLabel).join(', ')}. Give the internal name in the brackets.`)
      liquid = found[0]!
    }
    const target = { id: (i.id ?? '').trim(), meta: i.meta ?? 0 }
    const targetLabel = liquid ? fluidLabel(liquid) : nm.label(target.id, target.meta)
    const count = i.count ?? 1
    const chosen: Recipe[] = []
    for (const ref of [...new Set(asked)]) {
      const recipe = book.get(ref)
      if (!recipe) return fail(`There is no recipe #${ref}. Take the numbers from find_recipes (they change when the recipe book is re-exported).`)
      chosen.push(recipe)
    }
    // A chisel step: both things have to be in the same group (or the ingredient has an ore dictionary name that
    // group accepts)
    const groupOfStep = new Map<number, string>()
    for (const [n, c] of carved.entries()) {
      const to = { id: c.id.trim(), meta: c.meta ?? 0 }
      const from = { id: c.from.id.trim(), meta: c.from.meta ?? 0 }
      if (!carving) return fail('There is no chisel data on this brain, so a chisel step cannot be checked.')
      const group = carving.between({ ...from, ores: items?.get(from.id, from.meta)?.ores ?? [] }, to)
      if (!group) {
        const groupsOf = (x: { id: string; meta: number }): string => {
          const names = carving.groupsOf(x.id, x.meta, items?.get(x.id, x.meta)?.ores ?? []).map((m) => `"${m.group.group}"`)
          return names.length > 0 ? names.join(', ') : 'no chisel group'
        }
        return fail(`${nm.label(to.id, to.meta)} cannot be chiselled from ${nm.label(from.id, from.meta)}: a chisel only turns a block into another block of the same group. ${nm.label(to.id, to.meta)} is in ${groupsOf(to)}; ${nm.label(from.id, from.meta)} is in ${groupsOf(from)}.`)
      }
      const ref = -1 - n
      groupOfStep.set(ref, group.group)
      chosen.push({ ref, handler: CHISEL_HANDLER, in: [{ kind: 'item', id: from.id, meta: from.meta, n: 1 }], out: [{ id: to.id, meta: to.meta, n: 1 }], fin: [], fout: [] })
    }

    // ── Walking the tree: settling each thing's recipe ──
    const walker = new MaterialTree<Note>(book, items, chooseByMethods(chosen, methods, { book, items }))
    const top = walker.walk(liquid ? { fluid: { f: liquid.fluid, name: liquid.name } } : { slot: { kind: 'item', id: target.id, meta: target.meta, n: 1 } })
    const everything = walker.all()
    // The named recipes form a loop: don't guess where to break it
    const looped = everything.find((t) => t.loop && chosen.includes(t.loop.recipe))?.loop
    if (looped) {
      const again = looped.needs.recipe ?? looped.recipe
      const loop = isChiselStep(again) ? `the chisel step for ${nm.label(again.out[0]!.id, again.out[0]!.meta)} ends up needing its own product` : `recipe #${again.ref} ends up needing its own product`
      return fail(`These recipes feed each other in a circle (${loop}), so the amounts cannot be added up. Leave out the recipe that turns a product back into its ingredient.`)
    }

    // ── What the base has: machines, crafting tables, stock ──
    const around = await lookAround(ctx)
    const wantStock = i.stock !== false
    const storage = wantStock && !around.error ? await lookIntoStorage(ctx, everything, around, i.automated === true) : undefined
    const stockError = !wantStock ? undefined : around.error ? around.error : storage && 'error' in storage ? storage.error : undefined
    const held = storage && !('error' in storage) ? storage.held : undefined
    const tree: TreeResult<Note> = walker.count(count, held ? (t) => held.get(t)?.free ?? 0 : undefined)

    const jobs = tree.made
    const leaves = [...tree.raw, ...tree.kept]
    const short = (t: TreeThing<Note>): number => t.needed - t.fromStock
    const undecided = leaves.filter((t) => t.note?.undecided && short(t) > 0)
    const missing = tree.raw.filter((t) => !t.note?.undecided && short(t) > 0)
    const keptMissing = tree.kept.filter((t) => !t.note?.undecided && short(t) > 0)
    const fluids = tree.fluids.filter((t) => short(t) > 0)
    const stale = everything.filter((t) => t.note?.stale && t.needed > 0)
    const used = new Set(jobs.map((t) => t.recipe!.ref))
    const unused = chosen.filter((r) => !used.has(r.ref) && !isChiselStep(r)).map((r) => r.ref)
    const unusedChisel = chosen.filter((r) => !used.has(r.ref) && isChiselStep(r)).map((r) => nm.label(r.out[0]!.id, r.out[0]!.meta))
    const usesChisel = jobs.some((t) => isChiselStep(t.recipe!))
    const byRule = (rule: Rule): number => jobs.filter((t) => t.note?.rule === rule).length
    const byMethod = byRule('thing') + byRule('part') + byRule('same') + byRule('order')

    // Order: a thing whose ingredients are all at hand (raw materials, stock) is batch 1; one that waits for others
    // to be made is in the batch after them
    const wave = new Map<TreeThing<Note>, number>()
    for (const t of jobs) wave.set(t, 1 + Math.max(0, ...t.inputs.map((input) => wave.get(input.thing) ?? 0)))
    const waves = Math.max(0, ...wave.values())

    // How the base stands for each method: look recipe by recipe (voltages and furnace heats differ), and merge those
    // with the same wording into one sentence
    const stateOf = (handler: RecipeHandler, things: readonly TreeThing<Note>[]): { text: string; refs: number[]; rank: number }[] => {
      const groups = new Map<string, { text: string; refs: number[]; rank: number }>()
      for (const t of things) {
        const a = availability(handler, [t.recipe!], around)
        const g = groups.get(a.text) ?? { text: a.text, refs: [], rank: a.rank }
        g.refs.push(t.recipe!.ref)
        groups.set(a.text, g)
      }
      return [...groups.values()]
    }
    const machineNote = (m: MachineInfo): string | undefined => {
      const entry: MachineMethod | undefined = methods?.machineAt(m)
      if (!entry) return undefined
      const parts = [entry.does, ...(entry.feed ? [`feed: ${formatPos(entry.feed)}`] : []), ...(entry.collect ? [`collect: ${formatPos(entry.collect)}`] : []), ...(entry.keep ? [`do not touch: ${entry.keep}`] : [])]
      return `${machineText(m)} — base's methods: ${parts.join('; ')} (${methodSource(entry)})`
    }

    // ── The text ──
    // Fluids carry their registry name: different fluids can share a name (two kinds of "Molten Steel")
    const fluidText = (f: { f: string; name: string }): string => `${nm.fluid(f)} [fluid ${f.f}]`
    /** The fluids that do, each with how much of it n of this thing is. */
    const fluidAmounts = (t: TreeThing<Note>, n: number): { f: string; name: string; mb: number }[] => (t.fluidAlt ?? [{ ...t.fluid!, mb: 1 }]).map((f) => ({ ...f, mb: f.mb * n }))
    const amount = (t: TreeThing<Note>, n: number): string => (t.fluid ? `${t.fluidAlt ? 'any one of: ' : ''}${fluidAmounts(t, n).map((f) => `${quantity(f.mb)} mB ${fluidText(f)}`).join(' or ')}` : `${quantity(n)}× ${thingName(t, nm, true)}`)
    const haveText = (t: TreeThing<Note>): string => {
      if (!held || t.fluid) return ''
      const h = held.get(t)
      if (!h) return ''
      return ` (need ${quantity(t.needed)}, ${h.free > 0 ? `${quantity(h.free)} in storage` : 'none in storage'}${h.automated > 0 ? `; ${quantity(h.automated)} more in automated containers, not counted` : ''})`
    }
    const forWhat = `For ${liquid ? `${count} mB` : `${count}×`} ${targetLabel}`
    const head: string[] = []
    const parts = [
      byMethod > 0 ? `${byMethod} by the base's methods` : '',
      byRule('named') > 0 ? `${byRule('named')} named by you` : '',
      byRule('only') > 0 ? `${byRule('only')} with only one recipe` : '',
    ].filter(Boolean)
    head.push(
      `${forWhat}: ${jobs.length} thing(s) to make${jobs.length > 0 ? ` in ${waves} wave(s) (${parts.join(', ')})` : ''}; ${undecided.length} thing(s) NOT DECIDED${undecided.length > 0 ? ' — the tree stops at them' : ''}. This adds up amounts by the base\'s methods (${(methods?.list() ?? []).length} entr${(methods?.list() ?? []).length === 1 ? 'y' : 'ies'}); it chooses no recipe.`,
    )
    if (!wantStock) head.push('Storage was not looked into (stock: false): everything is counted from nothing.')
    else if (stockError !== undefined) head.push(`Storage could not be looked into (${stockError}): nothing is deducted${around.error ? ', and which machines stand in the base is not known' : ''}.`)
    else if (storage && !('error' in storage)) head.push(`Storage was looked into (${storage.containers} container(s)${storage.cut ? '; there are more, not all were read' : ''}; what you carry counts too): what is there is used first, only what is short is expanded. Things inside machines do not count.`)
    if (!top.recipe) {
      const why = top.loop
        ? `recipe #${top.loop.recipe.ref} (${top.loop.recipe.handler.name}) for it needs ${top.loop.needs === top ? 'itself' : thingName(top.loop.needs, nm, false)}`
        : top.note?.undecided
          ? 'it has more than one recipe and none is chosen (below)'
          : top.note?.onlyOther
            ? `only ${top.note.onlyOther.join(', ')} lists it, with no supported crafting or machine step for this planner; other player actions may apply`
            : 'nothing in the recipe book makes it'
      head.push(`Nothing is expanded: no recipe is settled for the target itself — ${why}.`)
    }
    if (tree.cut) head.push(`The tree was cut off at ${TREE_MAX_THINGS} things to make: what lies below that is counted as raw.`)
    if (stale.length > 0) head.push(`Recorded in the base's methods but no longer in the recipe book (set_base_method records it anew, or removes it): ${stale.map((t) => `${thingName(t, nm, false)} — it was ${t.note!.stale!.recipe.wayName}: ${t.note!.stale!.recipe.text} [key ${t.note!.stale!.key}]`).join('; ')}`)

    /** An undecided thing: lay out one of each of its methods. */
    const waysOf = (t: TreeThing<Note>): { way: RecipeHandler; recipe: Recipe; more: number; state: string }[] => {
      const options = t.note!.undecided!
      const counts = options.ways()
      const out: { way: RecipeHandler; recipe: Recipe; more: number; state: string }[] = []
      for (const [way, n] of counts) {
        if (isRecycling(way)) continue
        const recipe = options.first((w) => w === way)
        if (recipe) out.push({ way, recipe, more: n - 1, state: availability(way, [recipe], around).text })
      }
      return out
    }
    const undecidedWays = new Map(undecided.map((t) => [t, waysOf(t)]))

    const totalsWith = (listMax: number): string[] => {
      const listed = <T>(things: readonly T[], each: (t: T) => string, sep = ', '): string => `${things.slice(0, listMax).map(each).join(sep)}${things.length > listMax ? `${sep}… and ${things.length - listMax} more (all of them are in data)` : ''}`
      const out: string[] = []
      // 2. Those with no method decided
      if (undecided.length > 0) {
        out.push(`NOT DECIDED, ${undecided.length} (each has more than one recipe and nothing says which: no recipe named, no base method for it or its kind of part, no way of the base's order makes it). Nothing below them is expanded. To decide one: set_base_method (it is then followed every time), or name a recipe # in "recipes" for this once; then run this again.`)
        for (const [n, t] of undecided.slice(0, Math.min(UNDECIDED_SHOWN, listMax)).entries()) {
          out.push(`${n + 1}. ${amount(t, short(t))}${haveText(t)}${t.keptOnly ? ' — not used up, one is enough' : ''}${t.note?.partMiss ? ` — the base's method ${t.note.partMiss.key} (${t.note.partMiss.way}${t.note.partMiss.from ? `, from ${t.note.partMiss.from}` : ''}) has no recipe for it` : ''}`)
          const ways = undecidedWays.get(t)!
          for (const w of ways.slice(0, UNDECIDED_WAYS)) out.push(`   - ${w.way.name} #${w.recipe.ref}: ${recipeText(w.recipe, nm)}${w.more > 0 ? ` (+${w.more} more of this way)` : ''} — ${w.state}`)
          if (ways.length > UNDECIDED_WAYS) out.push(`   - … and ${ways.length - UNDECIDED_WAYS} more way(s): ${ways.slice(UNDECIDED_WAYS).map((w) => w.way.name).join(', ')} (find_recipes shows them)`)
        }
        const rest = undecided.slice(Math.min(UNDECIDED_SHOWN, listMax))
        if (rest.length > 0) out.push(`… and ${rest.length} more not decided: ${listed(rest, (t) => amount(t, short(t)))}`)
      }
      // 3. Raw materials still missing
      if (missing.length > 0) {
        out.push(`${held ? 'Raw materials still missing after storage' : 'Raw materials needed'} (${missing.length}):`)
        const groups: [string, (t: TreeThing<Note>) => boolean, (t: TreeThing<Note>) => string][] = [
          ['taken ready-made, by the base\'s methods', (t) => t.note?.ready !== undefined, (t) => ` [${t.note!.ready!.key}]`],
          ['nothing in the recipe book makes it', (t) => !t.loop && !t.unfit && !t.cut && !t.note?.onlyOther && !t.note?.ready, () => ''],
          ['no supported crafting/machine step to expand; other player actions may apply', (t) => t.note?.onlyOther !== undefined, (t) => ` (${t.note!.onlyOther!.join(', ')})`],
          ['its recipe needs something above it in the tree (loop)', (t) => t.loop !== undefined, (t) => ` (#${t.loop!.recipe.ref} ${t.loop!.recipe.handler.name} needs ${t.loop!.needs === t ? 'itself' : thingName(t.loop!.needs, nm, false)})`],
          ['the recipe given for it does not make it', (t) => t.unfit !== undefined, (t) => ` (#${t.unfit!.ref})`],
          ['below the cut-off', (t) => t.cut === true, () => ''],
        ]
        for (const [label, is, more] of groups) {
          const group = missing.filter(is)
          if (group.length > 0) out.push(`- ${label} (${group.length}): ${listed(group, (t) => `${amount(t, short(t))}${haveText(t)}${more(t)}`)}`)
        }
      } else if (jobs.length > 0) out.push(held ? 'No raw material is missing: storage covers them.' : 'No raw material is needed.')
      // 4. Missing capabilities
      const lacking: string[] = []
      const byWay = new Map<RecipeHandler, TreeThing<Note>[]>()
      for (const t of jobs) if (!isChiselStep(t.recipe!)) byWay.set(t.recipe!.handler, [...(byWay.get(t.recipe!.handler) ?? []), t])
      if (!around.error) {
        for (const [way, things] of byWay) {
          for (const g of stateOf(way, things)) if (g.rank >= 2) lacking.push(`- ${way.name}, ${g.refs.length} of its ${things.length} job(s) (${g.refs.slice(0, 8).map((r) => `#${r}`).join(', ')}${g.refs.length > 8 ? ', …' : ''}): ${g.text}`)
        }
      }
      if (fluids.length > 0) {
        const tank = (t: TreeThing<Note>): string => {
          if (around.error) return ''
          const holding = fluidAmounts(t, 1).flatMap((f) => around.machines.map((m) => ({ m, f, mb: fluidInside(m, f.f) ?? 0 }))).filter((x) => x.mb > 0)
          return holding.length > 0 ? ` (tanks here hold ${listed(holding, (x) => `${quantity(x.mb)} mB${t.fluidAlt ? ` ${nm.fluid(x.f)}` : ''} in ${machineText(x.m)}`)})` : ' (no machine tank here holds any that can be read)'
        }
        lacking.push(`- fluids to supply (a fluid is made only by a recipe you name or one the base's methods record for it): ${listed(fluids, (t) => `${amount(t, short(t))}${tank(t)}`, '; ')}`)
      }
      if (keptMissing.length > 0) lacking.push(`- needed at hand but not used up, one of each${held ? ', none in storage' : ''}: ${listed(keptMissing, (t) => thingName(t, nm, true))}`)
      if (usesChisel) lacking.push(_('- for the chisel steps: a chisel (an item; find_item "chisel"), which is not used up as an ingredient — {{cost}}.', { cost: CHISEL_COST }))
      if (lacking.length > 0) out.push('Missing capability:', ...lacking)
      if (around.error && jobs.length > 0) out.push(`Which machines and crafting tables stand in the base could not be checked (${around.error}).`)
      else if (around.machinesTotal > around.machines.length) out.push(`(Only ${around.machines.length} of about ${around.machinesTotal} machines within ${MACHINES_REACH} blocks were checked.)`)
      // Where the used stock is; what is attached to pipes is counted separately
      if (held) {
        if (tree.stocked.length > 0) {
          out.push(`Used from storage (${tree.stocked.length}): ${listed(tree.stocked, (t) => {
            const h = held.get(t)
            // How much is there in total and where (how many to take is the number above)
            const where = [...(h && h.carried > 0 ? [`${quantity(h.carried)} on you`] : []), ...(h?.places ?? []).slice(0, 2).map((p) => `${quantity(p.count)} at ${formatPos(p)}${p.dim !== undefined ? ` in dim ${p.dim}` : ''}${p.by ? ` (AUTOMATED: ${p.by})` : ''}`)]
            return `${amount(t, t.fromStock)}${where.length > 0 ? ` (there are ${where.join(', ')}${(h?.places.length ?? 0) > 2 ? ', …' : ''})` : ''}`
          }, '; ')}`)
        }
        const automated = [...held.entries()].filter(([t, h]) => h.automated > 0 && t.needed > 0)
        if (automated.length > 0) out.push(`In containers with pipes or hoppers attached (your owner's automation: not counted, not used): ${listed(automated, ([t, h]) => `${amount(t, h.automated)} (${h.automatedPlaces.slice(0, 2).map((p) => `${formatPos(p)}, ${p.by}`).join('; ')})`, '; ')}`)
      }
      if (unusedChisel.length > 0) out.push(`Chisel steps you gave that nothing here uses: ${unusedChisel.join(', ')}`)
      if (unused.length > 0) out.push(`Recipes you gave that nothing here uses: ${unused.map((r) => `#${r}`).join(', ')}`)
      return out
    }

    // 5. The job list: batch by batch, grouped by method within each batch
    const waitsOn = (t: TreeThing<Note>): TreeThing<Note>[] => t.inputs.map((input) => input.thing).filter((x) => undecided.includes(x))
    const jobLine = (t: TreeThing<Note>): string => {
      const r = t.recipe!
      const makes = t.rounds * (t.yield ?? 1)
      const toMake = short(t)
      const over = makes - toMake
      const left = over > 0 ? `; ${quantity(over)} left over` : ''
      const stock = t.fromStock > 0 ? `; ${quantity(t.fromStock)} more come from storage` : ''
      // Something it needs has no method decided yet: this one can't start until that is decided and made
      const open = waitsOn(t)
      const waits = open.length > 0 ? ` — takes NOT DECIDED: ${open.map((x) => thingName(x, nm, false)).join(', ')}` : ''
      if (isChiselStep(r)) {
        const from = r.in[0] as Extract<RecipeSlot, { kind: 'item' }>
        return `  - chisel (group "${groupOfStep.get(r.ref)}") × ${t.rounds} → ${makes}× ${thingName(t, nm, true)}, from ${t.rounds}× ${nm.label(from.id, from.meta)} [${ruleText(t.note)}]${waits}`
      }
      return `  - #${r.ref} × ${t.rounds} → ${t.fluid ? `${quantity(makes)} mB ${fluidText(t.fluid)}` : `${quantity(makes)}× ${thingName(t, nm, true)}`}${left}${stock} [${ruleText(t.note)}]${waits}`
    }
    // The jobs in order: by batch first, and within a batch the same method side by side
    const ordered = [...jobs].sort((a, b) => wave.get(a)! - wave.get(b)! || jobs.indexOf(a) - jobs.indexOf(b))
    const grouped: TreeThing<Note>[] = []
    for (let w = 1; w <= waves; w++) {
      const inWave = ordered.filter((t) => wave.get(t) === w)
      const ways = [...new Set(inWave.map((t) => t.recipe!.handler))]
      for (const way of ways) grouped.push(...inWave.filter((t) => t.recipe!.handler === way))
    }
    const cap = ctx.maxResultChars?.() ?? DEFAULT_RESULT_MAX_CHARS
    const from = Math.min(Math.max(1, i.from ?? 1), Math.max(1, grouped.length))
    const cont = from > 1
    let totals = totalsWith(LISTED_MAX)
    for (const listMax of [25, 10, 4]) {
      if (cont || [...head, ...totals].join('\n').length <= cap * TOTALS_SHARE) break
      totals = totalsWith(listMax)
    }
    const before = cont ? [`${forWhat}, the jobs from ${from} on (what is not decided, what is missing and the rest are in the first part).`] : [...head, ...totals]
    const fixed = before.join('\n').length + 200
    const jobLines: string[] = []
    let usedChars = 0
    let shown = 0
    let lastWave = 0
    let lastWay: RecipeHandler | undefined
    for (const t of grouped.slice(from - 1)) {
      const lines: string[] = []
      const w = wave.get(t)!
      if (w !== lastWave) {
        lines.push(w === 1 ? 'Wave 1 — these take only raw materials and what is in storage:' : `Wave ${w} — these take things made in wave ${w - 1} (or earlier):`)
        lastWay = undefined
      }
      const way = t.recipe!.handler
      if (way !== lastWay) {
        if (isChiselStep(t.recipe!)) lines.push('- chisel:')
        else {
          const here = grouped.filter((x) => wave.get(x) === w && x.recipe!.handler === way)
          const states = around.error ? [] : stateOf(way, here)
          const noted = around.error ? [] : around.machines.filter((m) => runsWay(m, way)).map(machineNote).filter((x): x is string => x !== undefined)
          lines.push(`- ${way.name} (${here.length} job(s))${states.length === 1 ? ` — ${states[0]!.text}` : states.length > 1 ? ` — ${states.map((g) => `${g.refs.length}: ${g.text}`).join('; ')}` : ''}${noted.length > 0 ? `\n  ${noted.join('\n  ')}` : ''}`)
        }
      }
      lines.push(jobLine(t))
      const size = lines.join('\n').length + 1
      if (shown > 0 && fixed + usedChars + size > cap) break
      jobLines.push(...lines)
      usedChars += size
      shown++
      lastWave = w
      lastWay = way
    }
    const to = from - 1 + shown
    const range = cont || to < grouped.length ? ` (jobs ${from}–${to} of ${grouped.length}${to < grouped.length ? `; the rest: the same call with from: ${to + 1}` : ''}; data has all of them)` : ''
    const lines = grouped.length > 0 ? [...before, `Jobs, ${grouped.length}, by when they can start and by way${range}:`, ...jobLines] : before

    // ── data: everything ──
    const heldData = (t: TreeThing<Note>): Record<string, unknown> => {
      const h = held?.get(t)
      return h ? { inStorage: h.free, ...(h.places.length > 0 ? { places: h.places } : {}), ...(h.carried > 0 ? { carried: h.carried } : {}), ...(h.automated > 0 ? { automated: h.automated, automatedPlaces: h.automatedPlaces } : {}) } : {}
    }
    const jobData = (t: TreeThing<Note>): Record<string, unknown> => {
      const r = t.recipe!
      const makes = { ...thingData(t, nm), count: t.rounds * (t.yield ?? 1) }
      const open = waitsOn(t)
      const rule = { rule: t.note?.rule, ...(t.note?.method ? { method: t.note.method.key } : {}), wave: wave.get(t), level: t.level, ...(t.fromStock > 0 ? { fromStock: t.fromStock } : {}), ...(open.length > 0 ? { waitsOn: open.map((x) => thingName(x, nm, false)) } : {}) }
      if (isChiselStep(r)) {
        const src = r.in[0] as Extract<RecipeSlot, { kind: 'item' }>
        return { chisel: { group: groupOfStep.get(r.ref)!, from: { id: src.id, meta: src.meta, name: nm.name(src.id, src.meta) } }, way: 'chisel', rounds: t.rounds, makes, needed: t.needed, ...rule }
      }
      return { recipe: r.ref, way: r.handler.name, rounds: t.rounds, makes, needed: t.needed, ...rule }
    }
    // "cannot run" is a reason code callers depend on; it only means the planner has no step to expand, not a
    // judgment on what a player can do in general.
    const why = (t: TreeThing<Note>): string => (t.note?.undecided ? 'undecided' : t.note?.ready ? 'ready' : t.loop ? 'loop' : t.unfit ? 'unfit' : t.cut ? 'limit' : t.note?.onlyOther ? 'cannot run' : 'none')
    const steps = jobs.map(jobData)
    return {
      content: lines.join('\n'),
      data: {
        target: liquid ? { fluid: liquid.fluid, name: gameName(liquid), count } : { ...target, count },
        summary: { toMake: jobs.length, waves, byMethods: byMethod, named: byRule('named'), onlyRecipe: byRule('only'), undecided: undecided.length, missing: missing.length, stock: !wantStock ? 'off' : stockError !== undefined ? 'unknown' : 'used' },
        undecided: undecided.map((t) => ({
          ...thingData(t, nm),
          count: short(t),
          needed: t.needed,
          ...heldData(t),
          ...(t.keptOnly ? { notUsedUp: true } : {}),
          ways: undecidedWays.get(t)!.map((w) => ({ way: w.way.name, recipe: w.recipe.ref, text: recipeText(w.recipe, nm), more: w.more, state: w.state })),
        })),
        missing: missing.map((t) => ({ ...thingData(t, nm), count: short(t), needed: t.needed, why: why(t), ...heldData(t) })),
        // Those made first come first; jobs is the same work ordered by "which batch, which method"
        steps,
        jobs: grouped.map(jobData),
        raw: tree.raw.map((t) => ({ ...thingData(t, nm), count: t.needed, why: why(t), ...(t.fromStock > 0 ? { fromStock: t.fromStock } : {}) })),
        kept: [...tree.kept.map((t) => ({ ...thingData(t, nm), ...(held ? { inStorage: held.get(t)?.free ?? 0 } : {}) })), ...(usesChisel ? [{ tool: 'chisel', name: tr(CHISEL_WAY) }] : [])],
        fluids: tree.fluids.map((t) => {
          const options = fluidAmounts(t, t.needed).map((f) => ({ fluid: f.f, name: nm.fluid(f), mb: f.mb }))
          return { ...options[0]!, ...(t.fluidAlt ? { alt: options } : {}) }
        }),
        stocked: tree.stocked.map((t) => ({ ...thingData(t, nm), count: t.fromStock, ...heldData(t) })),
        ...(stale.length > 0 ? { stale: stale.map((t) => ({ ...thingData(t, nm), key: t.note!.stale!.key, was: t.note!.stale!.recipe.text })) } : {}),
        unused,
        ...(tree.cut ? { cut: true } : {}),
      },
      keepWhole: true,
    }
  },
}
