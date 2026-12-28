// Tools for when it is given a goal ("make an X"): which item this is, how it is made, what it can be made into,
// where in the base the ingredients are stored and which machines are nearby,
// plus crafting by hand from carried materials and processing in a GregTech machine. The lookups are read-only.
//
// Finding items, recipes and uses reads the local item table and recipe book (packdata: display names in the pack's
// language, all recipes); without local packdata it falls back to asking the server (English, incomplete).
// How to choose a recipe is in the crafting manual; the descriptions here only say what each tool gives and what it
// needs.

import type { StockQuery, StockResult } from '../bridge/protocol.ts'
import { N_ } from '../i18n/agent.ts'
import { anyMetaKey, formatItemSearch, formatMachines, formatRecipes, formatStock, itemKey, mergeStockPlaces, nameOf, tankText } from './format.ts'
import type { OtherMachineLine } from './format.ts'
import { ANY_META } from '../packdata/index.ts'
import type { RecipeFluid } from '../packdata/index.ts'
import { carried, craftGrid, findItemLocal, RECIPE_ORDERS, findRecipesLocal, findTables, fitsPocketGrid, fluidOptions, fluidInside, fluidText, isHandCraft, isMachineWay, namer, otherMachines, processPlan, quantity, thingNamed, whereItStands } from './recipe-book.ts'
import type { Carried, Namer, RecipeQuery } from './recipe-book.ts'
import { guideNote, itemOfBlock } from './guide.ts'
import { thingKeyOfFluid, thingKeyOfSlot } from './material-tree.ts'
import { methodNoteForMachine, methodNoteForThing } from './methods.ts'
import { fluidAsked, itemFilters, itemKind, stockAsked, writtenId } from './query.ts'
import { answered, refusal, unlessRefused } from './refusals.ts'
import { arr, bool, int, must, obj, pos, str } from './schema.ts'
import { NO_DIG_ON_THE_WAY, failIfBusy, queue, startTask, turnOption } from './tasks.ts'
import { fail } from './types.ts'
import { BASE_RADIUS, eachPiece, pieces, piecesText, spotOf } from './reach.ts'
import { AT, lookFrom } from './where.ts'
import type { At } from './where.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'

// The limit in the protocol
export const SEARCH_MAX_LIMIT = 40
export const STOCK_MAX_ITEMS = 24
export const STOCK_MAX_RADIUS = 64
export const CRAFT_MAX_COUNT = 2304
export const CRAFT_MAX_ROUNDS = 64
export const MACHINES_MAX_RADIUS = 64
/** When find_in_containers looks at the whole base, how many blocks diagonally each of the four query points is offset. */
/** When looking at a large area, the text lists at most this many places for each thing (data has all of them). */
const STOCK_PLACES_SHOWN = 6

/**
 * The text lists at most a few places for each thing (data has all of them): when a network's bus faces a whole wall
 * of drawers, the body lists every one.
 */
function fewPlaces(res: StockResult): StockResult {
  return { ...res, items: (res.items ?? []).map((it) => ({ ...it, places: (it.places ?? []).slice(0, STOCK_PLACES_SHOWN), ...((it.places ?? []).length > STOCK_PLACES_SHOWN || it.morePlaces ? { morePlaces: (it.morePlaces ?? 0) + Math.max(0, (it.places ?? []).length - STOCK_PLACES_SHOWN) } : {}) })) }
}
/**
 * Machines the body doesn't know are recognized from the containers, and containers can be seen at most 32 blocks
 * away at a time.
 */
const OTHER_MACHINES_RADIUS = 32
export const MACHINES_MAX_LIMIT = 60
const MACHINES_DEFAULT_LIMIT = 30
export const PROCESS_MAX_INPUTS = 9
export const PROCESS_MAX_ROUNDS = 64
export const PROCESS_WAIT_MIN_SEC = 5
export const PROCESS_WAIT_MAX_SEC = 3600

export const findItem: Tool = {
  name: 'find_item',
  description: N_(
    'Find items and fluids by name: words of the English or Chinese name, the id, or an ore-dictionary name (every word must match). Gives the name, id/meta, how many recipes make and use each, its ore names and its chisel group; a fluid with its internal name. With 5 or fewer items listed, each also has its tooltip and its page in the in-game guide; an id/meta as query is that one item.',
  ),
  inputSchema: obj({
    query: str(N_('Words to look for, e.g. "steel plate", "electric motor", "plateSteel".'), { maxLength: 80 }),
    tip: str(N_('Words that must be in its tooltip, e.g. "cover"; alone or with query.'), { maxLength: 80 }),
    page: int('Page of the matches (default 1).', { min: 1 }),
    limit: int('Matches per page (default 12).', { min: 1, max: SEARCH_MAX_LIMIT }),
  }),
  async run(ctx, i: { query?: string; tip?: string; page?: number; limit?: number }) {
    const items = ctx.packdata?.items
    if (items) return findItemLocal(items, ctx.packdata?.recipes, i, { carving: ctx.packdata?.carving, fluids: ctx.packdata?.fluids, guide: ctx.packdata?.guide, tooltips: ctx.packdata?.tooltips })
    // No local item table: ask the server (it only knows English names)
    const query = (i.query ?? '').trim()
    if (query.length === 0) return fail('Give "query": without the local item table only names can be searched, on the game server.')
    const res = await ctx.bridge.itemSearch(query, i.limit)
    return formatItemSearch(query, res.items ?? [])
  },
}

/**
 * When looking up how to make something: if the base methods settle it (for this thing, or for the kind of part it
 * is), say so in a sentence after the first line of the result.
 * It only states what the record says; the recipes listed are still complete.
 */
function withMethodNote(ctx: ToolContext, query: string, res: ToolResult | string): ToolResult | string {
  const methods = ctx.methods
  if (!methods || !ctx.packdata || (typeof res !== 'string' && res.isError)) return res
  const env = { book: ctx.packdata.recipes, items: ctx.packdata.items }
  const named = thingNamed(ctx.packdata, query)
  if (!named) return res
  const thing = 'fluid' in named ? { key: thingKeyOfFluid(named.fluid), members: [] } : { key: thingKeyOfSlot({ kind: 'item', ...named, n: 1 }, env.items), members: [named] }
  const note = methodNoteForThing(methods, env, thing)
  if (note === undefined) return res
  const content = typeof res === 'string' ? res : res.content
  const cut = content.indexOf('\n')
  const noted = cut === -1 ? `${content}\n${note}` : `${content.slice(0, cut)}\n${note}${content.slice(cut)}`
  return typeof res === 'string' ? noted : { ...res, content: noted }
}

export const findRecipes: Tool = {
  name: 'find_recipes',
  description:
    'How an item or a fluid is made (NEI\'s "R"), or with "uses" what it is made into (NEI\'s "U"). "query" alone: every way (a way is one kind of machine, or hand crafting) with how many recipes it has and a couple of them. A recipe # as "query": that recipe in full. With a filter, "sort", "page" or "limit": the exact recipes, page by page, with everything they take and give and how many of each ingredient you carry. Every recipe has a # number for craft_item / process_items. Details: crafting manual.',
  inputSchema: obj({
    query: must(str(N_('What to look up: an item id ("gregtech:gt.metaitem.01/17305"), a name ("steel plate"), a fluid ("molten polyethylene", "molten.plastic"), or a recipe number ("#67486").'), { maxLength: 160 })),
    uses: bool('true: the recipes that take it as an ingredient, in place of those that make it.'),
    way: str(N_('Only this way: a name from the summary, e.g. "Bending Machine".'), { maxLength: 120 }),
    input: str(N_('Only recipes with an ingredient whose name, id or ore name contains this, e.g. "steel".'), { maxLength: 60 }),
    output: str(N_('Only recipes with a product whose name or id contains this, e.g. "hydrogen".'), { maxLength: 60 }),
    circuit: int('Only recipes with this programmed circuit.', { min: 0, max: 24 }),
    maxTier: str('Only recipes a machine of this voltage tier can run, e.g. "MV"; hand crafting always passes.', { maxLength: 4 }),
    runnable: bool('true: only the ways a machine or crafting table near you can do now, each with the machine it found.'),
    have: bool('true: only recipes whose item ingredients you carry now.'),
    sort: str('Order: "time" (shortest first), "power" (least EU/t first) or "yield" (most made per run first).', { enum: [...RECIPE_ORDERS] }),
    page: int('Page of the recipes.', { min: 1 }),
    limit: int('How many recipes to a page (default 10, at most 50).', { min: 1, max: 50 }),
    machine: pos('A machine\'s position: also give its NEI overclock prediction for each recipe.'),
    tier: str('Instead of machine: the prediction for a standard electric 1A machine of this tier, e.g. MV; not multiblock/custom rules.'),
  }),
  async run(ctx, i: RecipeQuery) {
    if (i.machine && i.tier) return fail('Give machine or tier, not both.')
    if ((i.machine || i.tier) && !ctx.packdata?.recipes) return fail('Overclock prediction needs the local recipe book for base ticks and recipe map.')
    if (ctx.packdata?.recipes) return withMethodNote(ctx, i.query, await findRecipesLocal(ctx, i))
    // No local recipe book: ask the server (English, only the first few recipes per machine; only how an item is
    // made, by its id)
    const named = /^([^\s:]+:\S+?)(?:\/(\d+))?$/.exec(i.query.trim())
    if (!named || i.uses === true) return fail('There is no recipe book on this brain: only how an item is made can be asked, by its id ("query": id/meta), from the game server.')
    const id = named[1]!
    const meta = named[2] !== undefined ? Number(named[2]) : undefined
    const machine = i.way?.trim()
    return answered(async () => {
      const res = await ctx.bridge.recipeFind({ id, ...(meta !== undefined ? { meta } : {}), ...(machine ? { machine } : {}), bot: ctx.botName })
      return formatRecipes(res, machine ? { machineFilter: machine } : {})
    }, refusal({
      // The body's own words use the protocol's method name (item.search), while the model only knows tool names
      not_found: (why) => (/no such item/i.test(why) ? `No item ${itemKey({ id, meta: meta ?? 0 })} is known on this server. Use find_item to get the exact id and meta (many GregTech items share one id and differ only in meta).` : undefined),
    }))
  },
}

/**
 * A stock result for programs: a thing asked under any meta says so in its id ("mod:name/*"), as the text does;
 * left without a meta it would be written as meta 0.
 */
const stockData = (res: StockResult): StockResult =>
  res.items ? { ...res, items: res.items.map((it) => (typeof it.id === 'string' && it.meta === undefined ? { ...it, id: anyMetaKey(it.id) } : it)) } : res

export const findInContainers: Tool = {
  name: 'find_in_containers',
  description: `Where things are kept around you or around "at": for each thing asked, the total and the containers holding the most, with the exact items found there. Looks into every chest, drawer and other inventory within the radius, and into the covers on machines that hold items (loaded chunks only).`,
  inputSchema: obj({
    items: must(arr(
      'What to look for, each a query: an item id ("mod:name/meta"; "mod:name/*": every meta of it), an ore-dictionary name ("screwSteel", for an ingredient written "any <ore name>"), or an item\'s name.',
      str(undefined, { maxLength: 160 }),
      { min: 1, max: STOCK_MAX_ITEMS },
    )),
    radius: int(`Search radius in blocks, up to ${BASE_RADIUS}. Without it: 32 around "at"; without both, the whole base (${BASE_RADIUS} each way).`, { min: 1, max: BASE_RADIUS }),
    at: AT,
  }),
  async run(ctx, i: { items: string[]; radius?: number; at?: At }) {
    const wanted: StockQuery[] = []
    for (const [n, query] of i.items.entries()) {
      const asked = stockAsked(ctx.packdata, query, `items[${n}]`)
      if ('content' in asked) return asked
      wanted.push(asked)
    }
    // No distance given: with at, look at the 32 blocks around it; without at either, look at the whole base
    // (BASE_RADIUS blocks around itself)
    const radius = i.radius ?? (i.at === undefined ? BASE_RADIUS : 32)
    // Farther than the body can see at once: cut into pieces of 64 blocks each way, query each once and put them
    // together (the pieces adjoin without overlapping, and a container is in only one of them)
    if (radius > STOCK_MAX_RADIUS) {
      const where = await spotOf(ctx, i.at)
      if (!where) return fail(`${ctx.botName} is not in the game world, so there is no "around you" to look at: give "at".`)
      const started = Date.now()
      const cut = pieces(where.spot, radius, STOCK_MAX_RADIUS)
      // areas: the whole area covered together; a block that is in the whole area but outside this piece's own range
      // is left to the piece that has it in range
      const answers = await eachPiece(cut.centers, (center) => ctx.bridge.worldStock(center, { items: wanted, radius: STOCK_MAX_RADIUS, areas: [cut.box] }))
      const merged: StockResult = {
        containersLookedInto: answers.reduce((n, a) => n + (a.containersLookedInto ?? 0), 0),
        items: wanted.map((q, n) => {
          // The same storage place (a network, a shared inventory, a block read by several pieces) can appear in
          // several pieces: by its key it counts once, and what was counted extra is subtracted from the totals
          const { places, dropped } = mergeStockPlaces(answers.map((a) => a.items?.[n]?.places))
          const listed = places.sort((x, y) => y.count - x.count)
          const total = answers.reduce((sum, a) => sum + (a.items?.[n]?.total ?? 0), 0) - dropped
          // At most how many places each piece lists: those not listed are truthfully carried along
          const more = answers.reduce((sum, a) => sum + (a.items?.[n]?.morePlaces ?? 0), 0)
          return { ...q, total: Math.max(total, listed.reduce((sum, p) => sum + p.count, 0)), places: listed, ...(more > 0 ? { morePlaces: more } : {}) }
        }),
      }
      return { content: formatStock(fewPlaces(merged), radius, { of: where.of, hint: '', looked: `looked ${piecesText(cut, Date.now() - started)}` }), data: stockData(merged) }
    }
    const from = await lookFrom(ctx, i.at)
    const res = await ctx.bridge.worldStock(from.center, { items: wanted, radius })
    // data: the result for programs (total and places of each thing)
    return { content: formatStock(fewPlaces(res), radius, from), data: stockData(res) }
  },
}

/** The tool's name until it became `find_in_containers`: saved routines, notes and manuals still call it. */
export const findInContainersOldName: Tool = { ...findInContainers, name: 'find_in_storage' }

/**
 * The crafting table nearest to where it stands now (the kinds the body knows); undefined when there is none nearby
 * or the question can't be answered.
 */
async function nearestTable(ctx: ToolContext): Promise<{ x: number; y: number; z: number } | undefined> {
  return unlessRefused(async () => {
    const me = await whereItStands(ctx)
    const nearest = me ? (await findTables(ctx, me, 1))[0] : undefined
    return nearest ? { x: nearest.x, y: nearest.y, z: nearest.z } : undefined
  })
}

/** What it carries now; when that can't be asked (not connected, not online) it counts as unknown. */
const carriedOrNone = (ctx: ToolContext): Promise<Carried | undefined> =>
  unlessRefused(async () => carried((await ctx.bridge.botStatus(ctx.botName)).inventory ?? [], ctx.packdata?.items))

export const craftItem: Tool = {
  name: 'craft_item',
  description:
    'Craft by hand from what you carry (task), by the # number of a hand-crafting recipe from find_recipes. Ingredients and tools must be in your inventory; if not, it fails with no_material and lists what is missing. A recipe that needs a crafting table is made at the one nearest to you.',
  inputSchema: obj({
    recipe: int('Recipe # from find_recipes.', { min: 0 }),
    count: int('How many of the product (default: one round of the recipe).', { min: 1, max: CRAFT_MAX_COUNT }),
    table: pos('A particular crafting table to use instead of the nearest.'),
    id: str('Only on a brain without a recipe book: the item to make, "mod:name/meta".'),
    failIfBusy,
    queue,
  }),
  async run(ctx, i: { recipe?: number; count?: number; table?: unknown; id?: string; failIfBusy?: boolean; queue?: boolean }) {
    const book = ctx.packdata?.recipes
    if (!book) {
      // No local recipe book: craft by the recipes the server itself knows
      if (i.id === undefined) return fail('There is no recipe book on this brain: give "id" of the item ("mod:name/meta"), with "recipe" as numbered by find_recipes.')
      const item = itemKind(ctx.packdata?.items, i.id, 'id')
      if ('error' in item) return fail(item.error)
      return startTask(ctx, { type: 'craft', ...item, count: i.count, recipe: i.recipe, table: i.table, ...NO_DIG_ON_THE_WAY, ...turnOption(i) }, i.queue)
    }
    if (i.recipe === undefined) return fail('Give "recipe": the # number of a hand-crafting recipe from find_recipes.')
    const recipe = book.get(i.recipe)
    if (!recipe) return fail(`There is no recipe #${i.recipe}. Take the number from find_recipes (numbers change when the recipe book is re-exported).`)
    if (!isHandCraft(recipe)) {
      return fail(`Recipe #${i.recipe} is a "${recipe.handler.name}" recipe, not hand crafting${isMachineWay(recipe.handler) ? ': run it on a machine with process_items' : ''}.`)
    }
    const product = recipe.out[0]
    if (!product) return fail(`Recipe #${i.recipe} lists no product.`)
    const rounds = Math.ceil((i.count ?? product.n) / product.n)
    if (rounds > CRAFT_MAX_ROUNDS) {
      return fail(`${i.count} would take ${rounds} rounds of this recipe (${quantity(product.n)} per round); one task does at most ${CRAFT_MAX_ROUNDS} rounds (${CRAFT_MAX_ROUNDS * product.n}). Split it into several tasks.`)
    }
    // The body checks the product's exact meta, so a product of any meta is left for the grid to say
    const gives = product.alt === undefined && product.meta !== ANY_META ? { id: product.id, meta: product.meta, count: product.n } : undefined
    const grid = craftGrid(recipe, await carriedOrNone(ctx))
    // A crafting table is needed and none was specified: when starting right now, find the one nearest to it at this
    // moment and give it to the body (looking up a recipe and crafting often don't happen in the same place);
    // for a queued craft it isn't known where it will be when its turn comes, so the body is left to find one then
    const table = i.table ?? (i.queue || fitsPocketGrid(recipe) ? undefined : await nearestTable(ctx))
    return startTask(ctx, { type: 'craft', grid, gives, rounds, table, ...NO_DIG_ON_THE_WAY, ...turnOption(i) }, i.queue)
  },
}

export const findMachines: Tool = {
  name: 'find_machines',
  description: `The machines around you or around "at", nearest first. GregTech machines and multiblock controllers: what recipes each runs, its tier, power, whether it is busy, who holds it and who waits; for a multiblock also whether it is formed, its buses and hatches. Then other mods' machines and furnaces, whose state cannot be read.`,
  inputSchema: obj({
    query: str(N_('Only machines whose name or recipe type contains this, English or Chinese, e.g. "Lathe".'), { maxLength: 60 }),
    radius: int('Search radius in blocks (default 32).', { min: 1, max: MACHINES_MAX_RADIUS }),
    limit: int('How many to return (default 30).', { min: 1, max: MACHINES_MAX_LIMIT }),
    at: AT,
  }),
  async run(ctx, i: { query?: string; radius?: number; limit?: number; at?: At }) {
    const name = i.query?.trim() || undefined
    const radius = i.radius ?? 32
    const from = await lookFrom(ctx, i.at)
    const book = ctx.packdata?.recipes
    const handlers = book?.handlers
    const wayName = (key: string): string | undefined => handlers?.find((h) => h.key === key)?.name
    // When filtering by name the body only knows its own English names. When the name isn't English (results show
    // names in the pack's language, which can be Chinese): get everything in range and filter here, by the local
    // names and the names of the recipe pages
    const chinese = name !== undefined && /[^\x00-\x7f]/.test(name)
    const asked = await ctx.bridge.worldMachines(
      from.center,
      { radius, ...(name !== undefined && !chinese ? { name } : {}), ...(chinese ? { limit: MACHINES_MAX_LIMIT } : i.limit !== undefined ? { limit: i.limit } : {}) },
    )
    let res = asked
    // When there are more machines in range than one request returns, those not returned can't be filtered here: say
    // so truthfully
    let unseen = ''
    if (chinese) {
      const word = name!.toLowerCase()
      const all = asked.machines ?? []
      const kept = all.filter((m) => `${nameOf(m) ?? ''}\n${nameOf(m, { lang: 'zho' }) ?? ''}\n${typeof m.recipeKey === 'string' ? (wayName(m.recipeKey) ?? '') : ''}`.toLowerCase().includes(word))
      res = { ...asked, machines: kept.slice(0, i.limit ?? MACHINES_DEFAULT_LIMIT), total: kept.length }
      const inRange = asked.total ?? all.length
      if (inRange > all.length) unseen = `\nOnly the nearest ${all.length} of the ${inRange} machines in range were looked at for that Chinese name: a smaller radius, or the English name, covers the others.`
    }
    // Machines the body doesn't know (other mods' ones, furnaces): look at the containers of the same area and
    // recognize them by the recipe book
    let others: OtherMachineLine[] = []
    if (book) {
      // When the containers can't be seen, the machines the body knows are still given
      const seen = await unlessRefused(() => ctx.bridge.worldContainers(from.center, { radius: Math.min(radius, OTHER_MACHINES_RADIUS), limit: 100 }))
      const word = name?.toLowerCase()
      // Blocks out of range that a network's storage bus reads don't count as machines "here"
      others = otherMachines((seen?.containers ?? []).filter((c) => !c.outOfRange), asked.machines ?? [], book, ctx.packdata?.items)
        .map((o) => ({ ...o, wayNames: o.ways.map((key) => wayName(key) ?? key) }))
        .filter((o) => word === undefined || `${o.name ?? ''}\n${nameOf(o.item) ?? ''}\n${nameOf(o.item, { lang: 'zho' }) ?? ''}\n${o.wayNames.join('\n')}`.toLowerCase().includes(word))
    }
    // Pages of the in-game guide about this kind of machine: each page is mentioned only once, at the first machine
    // it applies to
    const guide = ctx.packdata?.guide
    const told = new Set<string>()
    const guideOf = (item: { id: string; meta?: number } | undefined): string | undefined => {
      const note = item ? guideNote(guide, item.id, item.meta) : undefined
      if (note === undefined || told.has(note)) return undefined
      told.add(note)
      return note
    }
    // The id + meta the body gives for a machine is the pair it has as an item (the same as machines on the recipe
    // pages); when they are incomplete, match its English name in the item table
    const guideLine = guide
      ? (m: { id?: string; meta?: number; name?: string; item?: { id: string; meta: number } }) =>
          guideOf(m.item ?? (typeof m.id === 'string' && typeof m.meta === 'number' ? { id: m.id, meta: m.meta } : itemOfBlock(ctx.packdata?.items, { ...m, tileEntity: true })))
      : undefined
    // When the base methods record what this machine is dedicated to, that goes below it too
    const methods = ctx.methods
    const noteLine =
      guideLine || methods
        ? (m: { x?: number; y?: number; z?: number; id?: string; meta?: number; name?: string; item?: { id: string; meta: number } }) => {
            const method = typeof m.x === 'number' && typeof m.y === 'number' && typeof m.z === 'number' ? methodNoteForMachine(methods, { x: m.x, y: m.y, z: m.z }) : undefined
            const lines = [guideLine?.(m), method].filter((x): x is string => x !== undefined)
            return lines.length > 0 ? lines.join('\n    ') : undefined
          }
        : undefined
    // data: the body's unchanged answer (each machine's state, buses and hatches, covers, fluid tanks), plus the
    // other machines recognized by the recipe book
    return { content: formatMachines(res, { radius, of: from.of, hint: from.hint, others, self: ctx.botName, ...(name !== undefined ? { name } : {}), ...(handlers ? { wayName } : {}), ...(noteLine ? { guide: noteLine } : {}) }) + unseen, data: { machines: res.machines ?? [], total: res.total ?? res.machines?.length ?? 0, others } }
  },
}

/**
 * Whether a machine's tanks now hold the fluids the recipe needs: how much when that can be read, and that it can't
 * be read when it can't.
 */
async function tankNote(ctx: ToolContext, machine: unknown, fluids: readonly RecipeFluid[], nm: Namer): Promise<string> {
  const at = machine as { x?: unknown; y?: unknown; z?: unknown }
  if (typeof at.x !== 'number' || typeof at.y !== 'number' || typeof at.z !== 'number') return ''
  const pos = { x: at.x, y: at.y, z: at.z }
  const told = await unlessRefused(async () => {
    // Machines the body knows: for a multiblock look at the input hatches, for a single block at its own tanks
    const near = await ctx.bridge.worldMachines({ bot: ctx.botName, ...pos }, { radius: 2 })
    const m = (near.machines ?? []).find((x) => x.x === pos.x && x.y === pos.y && x.z === pos.z)
    if (m && (m.kind === 'multiblock' || m.tanks !== undefined)) {
      const have = fluids.flatMap(fluidOptions).map((f) => `${quantity(fluidInside(m, f.f) ?? 0)} mB ${nm.fluid(f)}`)
      return `${m.kind === 'multiblock' ? 'Its input hatches' : 'Its tanks'} now hold ${have.join(', ')}.`
    }
    // Other blocks: the tanks they report themselves
    const block = await ctx.bridge.worldBlock({ bot: ctx.botName, ...pos })
    if (block.tanks !== undefined) {
      const have = fluids.flatMap(fluidOptions).map((f) => `${quantity(block.tanks!.filter((t) => t.fluid === f.f).reduce((n, t) => n + (t.amount ?? 0), 0))} mB ${nm.fluid(f)}`)
      return `Its tanks now hold ${have.join(', ')} (${block.tanks.map(tankText).join('; ')}).`
    }
    return 'What its tanks hold is not reported; inspect_block with "detail" shows everything the machine keeps.'
  })
  return told ?? 'What its tanks hold could not be read just now.'
}

/**
 * A group of "what and how many". How to write an entry is explained by that parameter's description ("each {id,
 * count}") and not repeated in every field.
 */
const stackList = (description: string, max: number, min = 1) => arr(description, obj({ id: must(str()), count: must(int(undefined, { min: 1 })) }), { min, max })

type Stack = { id: string; count: number }

interface ProcessInput {
  machine: unknown
  recipe?: number
  rounds?: number
  inputs?: Stack[]
  moldInside?: boolean
  circuit?: number
  fluids?: Stack[]
  expect?: Product[]
  bus?: unknown
  wait?: number
  collect?: boolean
  override?: boolean
  failIfBusy?: boolean
  queue?: boolean
}

/** An expected product: an item and how many, or a fluid by its name. */
type Product = { id: string; count?: number }

export const processItems: Tool = {
  name: 'process_items',
  description:
    'Run one batch through a machine (task): walks to it, takes your turn, puts the inputs in, sees the machine start and ends there; the products stay inside for withdraw_items, the machine yours until they are out. With collect: true it waits at the machine and brings the products back: from the machine, from containers it pushed them into, off the ground beside it, and fluid into containers you carry. A machine busy with something else is left alone unless override. Give "recipe" and "rounds", or "inputs" yourself. Everything it consumes, and a mold or shape, must be in your inventory; the programmed circuit is set on the machine, not carried. Details: crafting manual.',
  inputSchema: obj({
    machine: must(pos('Position of the machine (a multiblock: its controller).')),
    recipe: int('Recipe # from find_recipes: the inputs, the circuit and the products to expect are taken from it.', { min: 0 }),
    rounds: int('Times to run the recipe (default 1).', { min: 1, max: PROCESS_MAX_ROUNDS }),
    inputs: stackList('Instead of recipe: {id, count}, id "mod:name/meta"; mold count 1. Empty: observe existing processing (with collect, take at most the expect counts); no circuit/mold changes.', PROCESS_MAX_INPUTS, 0),
    moldInside: bool('true: the mold or shape the recipe needs already sits in the machine; none is put in. Needs override.'),
    circuit: int('Programmed circuit number to set (0 clears it). Default: the recipe\'s, 0 when it has none.', { min: 0, max: 24 }),
    fluids: stackList('Multiblock only: full fluid cells you carry, each {id, count}, to pour into its input hatch.', 6),
    expect: arr(
      'Products {id, count}; default the recipe\'s. A fluid to fill into carried containers: {id}, its internal name. With no added inputs, at most these counts are taken, not proof of making them.',
      obj({ id: must(str()), count: int(undefined, { min: 1 }) }),
      { min: 1, max: 9 },
    ),
    bus: pos('Multiblock only: the input bus to use. Default: the emptiest.'),
    collect: bool('true: wait for the batch and take the products. Default: end once the machine has started; the circuit then stays as set until you collect.'),
    override: bool('true: load it though busy with something else (others\' recipe or inputs, a pipe or cover feeding it), once it is your turn.'),
    wait: int('With collect: seconds to wait for it to finish, at most (default 180).', { min: PROCESS_WAIT_MIN_SEC, max: PROCESS_WAIT_MAX_SEC }),
    failIfBusy,
    queue,
  }),
  async run(ctx, i: ProcessInput) {
    // What the caller wrote is exact ids; what the recipe gives below is the body's own {id, meta}
    const written: Record<'inputs' | 'fluids' | 'expect', unknown[] | undefined> = { inputs: undefined, fluids: undefined, expect: undefined }
    // The fluids to fill carried containers with when collecting, when expect names them (as the body knows them);
    // without expect the body takes the fluids it sees the machine make, and leaves a tank a pipe draws from alone
    let expectFluids: string[] | undefined
    if (i.expect !== undefined) {
      expectFluids = []
      for (const [n, product] of i.expect.entries()) {
        // An item id has a colon; anything else names a fluid
        if (writtenId(product.id)) {
          if (product.count === undefined) return fail(`expect[${n}]: an item needs its "count".`)
          continue
        }
        const fluid = fluidAsked(ctx.packdata, product.id, `expect[${n}].id`)
        if (typeof fluid !== 'string') return fluid
        expectFluids.push(fluid)
      }
    }
    for (const key of ['inputs', 'fluids', 'expect'] as const) {
      const list = key === 'expect' ? i.expect?.filter((product): product is Stack => writtenId(product.id) !== undefined) : i[key]
      if (list === undefined) continue
      const stacks = itemFilters(ctx.packdata?.items, list, key)
      if ('content' in stacks) return stacks
      written[key] = stacks
    }
    let inputs = written.inputs
    let circuit = i.circuit
    let expect = written.expect
    let fluidNote = ''
    // How many rounds of which recipe this batch is, and how long a round takes by the recipe book: the body doesn't
    // know this field and returns it as it is (TaskInfo.params); when the task ends once the machine has started, it
    // is used to work out how long all of it still takes
    let batch: { ref: number; rounds: number; ticks?: number } | undefined
    if (i.recipe !== undefined) {
      const book = ctx.packdata?.recipes
      if (!book) return fail('There is no recipe book on this brain: give "inputs" (and "circuit") yourself.')
      const recipe = book.get(i.recipe)
      if (!recipe) return fail(`There is no recipe #${i.recipe}. Take the number from find_recipes (numbers change when the recipe book is re-exported).`)
      // Machines of any mod will do: the state of those the body knows (GregTech) can be read; for others it does
      // what a player does, clicking the ingredients in, waiting and taking the products
      if (!isMachineWay(recipe.handler)) {
        return fail(`Recipe #${i.recipe} is a "${recipe.handler.name}" recipe, not a machine recipe${recipe.handler.grid ? ': make it with craft_item' : ': this page has no supported machine mapping; other player actions may apply'}.`)
      }
      const plan = processPlan(recipe, i.rounds ?? 1, await carriedOrNone(ctx), ctx.packdata?.items, i.moldInside === true)
      // When inputs was also given by the caller, there is no telling how many rounds were put in
      if (i.inputs === undefined) batch = { ref: recipe.ref, rounds: i.rounds ?? 1, ...(recipe.ticks !== undefined ? { ticks: recipe.ticks } : {}) }
      inputs ??= plan.inputs
      circuit ??= plan.circuit
      expect ??= plan.expect.length > 0 ? plan.expect : undefined
      // Fluids the recipe needs aren't prepared for it: when no filled cells were given, say truthfully what this
      // machine's tanks hold now (if that can be read), so that when it doesn't start the model knows what is missing
      if (plan.fluids.length > 0 && i.fluids === undefined) {
        const nm = namer(ctx.packdata?.items, ctx.packdata?.fluids)
        const need = plan.fluids.map((f) => fluidText(f, nm)).join(' and ')
        fluidNote = ` This recipe also takes ${need} in all, from inside the machine (its tank, or a multiblock's input hatch). ${await tankNote(ctx, i.machine, plan.fluids, nm)}`
      }
    }
    if (inputs === undefined) return fail('Give "recipe" (the # number from find_recipes) or "inputs".')
    if (inputs.length > PROCESS_MAX_INPUTS) return fail(`That is ${inputs.length} different inputs; a machine takes at most ${PROCESS_MAX_INPUTS}.`)
    // A mold someone left in the input slots is not this bot's: the body leaves such a machine alone, and since the
    // mold stays there, waiting would not end
    if (i.moldInside === true && i.override !== true && inputs.length > 0) return fail('moldInside: the mold in the machine\'s input slots is not something you put there, so the machine counts as busy with something else: add override: true to load it beside the mold.')
    if (i.collect !== true && i.wait !== undefined) return fail('"wait" is how long a batch is waited for, which is done with collect: true; without it the task ends once the machine has started.')
    // Collecting: what to wait for. Otherwise: what the batch is, for saying how long it still takes
    const path = i.collect === true ? { collect: true, wait: i.wait, ...(expectFluids ? { expectFluids } : {}) } : batch ? { recipe: batch } : {}
    const started = await startTask(ctx, { type: 'process', machine: i.machine, inputs, circuit, fluids: written.fluids, expect: expect?.length ? expect : undefined, bus: i.bus, ...(i.override === true ? { override: true } : {}), ...NO_DIG_ON_THE_WAY, ...turnOption(i), ...path }, i.queue)
    return typeof started === 'string' ? `${started}${fluidNote}` : started
  },
}
