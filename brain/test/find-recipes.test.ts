// find_recipes as it is asked: what "query" takes, the filters, the orders, the page size, and the order recipes come
// in when none is asked for (what can be done here and now first).
// The summary of the ways, the recipes of one way and looking up uses are in recipes.test.ts; fluids as "query" are in
// fluids-covers.test.ts. The data is the same small recipe book (fixture-recipes.ts).

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { machinesName } from '../src/packdata/sqlite.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { ALL_TOOLS, runTool } from '../src/tools/index.ts'
import type { ToolResult } from '../src/tools/index.ts'
import { idsOnce } from '../src/tools/recipe-book.ts'
import type { Namer } from '../src/tools/recipe-book.ts'
import { FakeGame } from './agent-harness.ts'
import { HANDLERS, ITEMS, MACHINES, RECIPE_LINES, writeRecipeBook } from './fixture-recipes.ts'
import { openPackData, tmpDir } from './helpers.ts'
import { fails, toolContext } from './tool-harness.ts'

const GT = 'gregtech:gt.metaitem.01'
const PLATE = `${GT}/17305`
const HAMMER = 'gregtech:gt.metatool.01/12'
const BY_NUMBER = 'By # number: craft_item (hand crafting) or process_items (machine).'
/** Words the results used to carry about the machines nearby and about their order. */
const REMOVED = /CAN RUN NOW|CAN CRAFT NOW|CAN TRY|not ranked|recipe book's order|no such machine|not usable now/
/** A cutting machine with power, which the fixture's base lacks. */
const SAW = { x: 22, y: 64, z: -4, name: 'Basic Cutting Machine', id: 'gregtech:gt.blockmachines', meta: 251, recipes: 'Cutting Machine', recipeKey: 'gt.recipe.fakecuttingsaw', tier: 'LV', inputSlots: 1, active: false, storedEU: 5000, inputVoltage: 32, dist: 12 }
/** Recipes #31–#34: an assembler's, marked with where they have to run. */
const PLACED = [-200, -100, -300, 7].map((special) => ({ h: 'gt.recipe.assembler', in: [{ id: GT, meta: 17305, n: 1 }], out: [{ id: 'gregtech:gt.blockcasings2', meta: 0, n: 1 }], eut: 30, ticks: 20, special }))

function setup(opts: { inventory?: { id: string; meta?: number; count: number }[]; machines?: unknown[] } = {}) {
  const tmp = tmpDir()
  writeRecipeBook(tmp.dir, ITEMS, HANDLERS, [...RECIPE_LINES, ...PLACED])
  const packdata = openPackData(tmp.dir)
  useLocalNames(packdata.items)
  const game = new FakeGame()
  const status = game.handlers['bot.status']!
  game.handlers['bot.status'] = (p) => ({ ...(status(p) as object), inventory: (opts.inventory ?? []).map((i, slot) => ({ slot, meta: 0, name: 'whatever the server calls it', ...i })) })
  const machines = opts.machines ?? MACHINES
  game.handlers['world.machines'] = () => ({ machines, total: machines.length })
  game.handlers['world.find'] = () => ({ matches: [{ x: 8, y: 64, z: -4, id: 'minecraft:crafting_table', meta: 0, dist: 3 }], total: 1 })
  const ctx = toolContext(game, tmp.dir, { packdata })
  const run = (input: Record<string, unknown>): Promise<ToolResult> => runTool(ALL_TOOLS, ctx, 'find_recipes', input, { maxResultChars: 6000 })
  const lines = async (input: Record<string, unknown>): Promise<string[]> => (await run(input)).content.split('\n')
  /** The numbers of the recipes a result lists, in its order. */
  const numbers = async (input: Record<string, unknown>): Promise<number[]> => (await lines(input)).flatMap((line) => /^(?:\[[^\]]+\] )?\s*#(\d+): /.exec(line)?.[1] ?? []).map(Number)
  return { game, packdata, run, lines, numbers }
}

describe('find_recipes: what "query" takes', () => {
  it('An item by id/meta, by id alone (meta 0), by its name in either language, or by a word only it has: each is the same lookup', async () => {
    const s = setup()
    const first = async (query: string): Promise<string> => (await s.lines({ query }))[0]!
    const plate = 'Steel Plate [gregtech:gt.metaitem.01/17305] can be made 5 way(s), 5 recipe(s) in all (1 exact duplicate(s) in the book are merged). By way of making:'
    assert.equal(await first(PLATE), plate)
    // "Steel Plate" is also part of "Dark Steel Plate": the one called exactly that is meant
    assert.equal(await first('steel plate'), plate)
    assert.equal(await first('钢板'), plate)
    assert.equal(await first('  Steel Plate '), plate)
    assert.equal(await first('minecraft:iron_ingot'), 'Iron Ingot [minecraft:iron_ingot] can be made 1 way(s), 1 recipe(s) in all. By way of making:')
    // No item is called "copter", and only one has the word
    assert.equal(await first('copter'), 'Copter Blades [adventurebackpack:backpackComponent/6] can be made 1 way(s), 1 recipe(s) in all. By way of making:')
  })

  it('A recipe number, with or without #: that one recipe in full, with what is carried; a number no recipe has says so', async () => {
    const s = setup({ inventory: [{ id: GT, meta: 11305, count: 5 }] })
    const whole = [
      'Recipe #3, by "有序合成":',
      '#3: 2× any ingotSteel (e.g. Steel Ingot [gregtech:gt.metaitem.01/11305]) (you carry 5); needs tool any craftingToolHardHammer (e.g. Hammer [gregtech:gt.metatool.01/12]) (you carry 0) (may wear out or be consumed) → 1× Steel Plate — needs a crafting table (3x3)',
    ]
    assert.deepEqual(await s.lines({ query: '#3' }), whole)
    assert.deepEqual(await s.lines({ query: '3' }), whole)
    const data = (await s.run({ query: '#3' })).data as { recipes: { recipe: number; way: string }[] }
    assert.deepEqual(data.recipes.map((r) => [r.recipe, r.way]), [[3, '有序合成']])
    // The mark of a recipe shown for display comes with its sentence
    assert.match((await s.run({ query: '#5' })).content, /\[NEI display\]\n\[NEI display\]: shown in NEI for display/)
    assert.equal(await fails(s.run({ query: '#999' })), 'There is no recipe #999.')
    // 26 is an entry of the book that is no recipe
    assert.equal(await fails(s.run({ query: '26' })), 'There is no recipe #26.')
  })

  it('A name several things have, or a word several things match, lists them to choose from; a name nothing has says what "query" takes', async () => {
    const s = setup()
    assert.equal(
      await fails(s.run({ query: '玄钢锭' })),
      `2 things are named "玄钢锭": Dark Steel Ingot [gregtech:gt.metaitem.01/11364]; Dark Steel [EnderIO:itemAlloy/6]. Ask again with one of them as "query": the id/meta, or a fluid's internal name, from the brackets.`,
    )
    assert.equal(
      await fails(s.run({ query: 'l dust' })),
      `5 things match "l dust": Steel Dust [gregtech:gt.metaitem.01/2305]; Coal Dust [gregtech:gt.metaitem.01/2535]; Dark Steel Dust [gregtech:gt.metaitem.01/2364]; Magnetic Steel Dust [gregtech:gt.metaitem.01/2365]; Tiny Pile of Steel Dust [gregtech:gt.metaitem.01/1305]. Ask again with one of them as "query": the id/meta, or a fluid's internal name, from the brackets.`,
    )
    // More than are listed: how many more, and where to page through them
    assert.match(await fails(s.run({ query: '锭' })), /^17 things match "锭": .*; and 5 more \(find_item pages through them\)\. Ask again with one of them as "query"/)
    assert.equal(
      await fails(s.run({ query: 'unobtainium' })),
      `Nothing is named "unobtainium". "query" takes an item id (id/meta), a Chinese or English name, a fluid's internal name, or a recipe # number; find_item searches by words and tooltip.`,
    )
    assert.equal(await fails(s.run({ query: '   ' })), 'Give "query": an item id (id/meta), a Chinese or English name, a fluid\'s internal name, or a recipe # number.')
    assert.equal(await fails(s.run({})), 'Invalid arguments for find_recipes: query is required')
  })
})

describe('find_recipes: the filters', () => {
  it('"maxTier" leaves the recipes a machine of that tier can run, and hand crafting; a word that is no tier is refused with the tiers there are', async () => {
    const s = setup()
    // Everything a machine makes steel plates with takes LV
    assert.deepEqual(await s.lines({ query: PLATE, maxTier: 'ULV' }), [
      'Steel Plate [gregtech:gt.metaitem.01/17305] can be made 1 way(s), 1 recipe(s) in all that a ULV machine can run (5 recipe(s) in 5 way(s) without the filters) (1 exact duplicate(s) in the book are merged). By way of making:',
      '1. 有序合成 — 1 recipe(s); at a crafting table, the nearest 2 block(s) from here; uses hand tools (may wear out or be consumed)',
      '   #3: 2× any ingotSteel (e.g. Steel Ingot [gregtech:gt.metaitem.01/11305]); needs tool any craftingToolHardHammer (e.g. Hammer [gregtech:gt.metatool.01/12]) (may wear out or be consumed) → 1× Steel Plate — needs a crafting table (3x3)',
      BY_NUMBER,
    ])
    assert.deepEqual((await s.numbers({ query: PLATE, maxTier: 'LV' })).sort(), [0, 2, 3, 4, 5])
    // The blast furnace's recipes take MV
    assert.equal((await s.run({ query: 'EnderIO:itemAlloy/6', maxTier: 'LV' })).content, 'No recipe for Dark Steel [EnderIO:itemAlloy/6] that a LV machine can run: 2 recipe(s) in 1 way(s) without the filters ("工业高炉" (2)).')
    assert.deepEqual(await s.numbers({ query: 'EnderIO:itemAlloy/6', maxTier: 'MV' }), [6, 7])
    assert.equal(await fails(s.run({ query: PLATE, maxTier: 'XL' })), '"maxTier" is a voltage tier: ULV, LV, MV, HV, EV, IV, LuV, ZPM, UV, UHV, UEV, UIV, UMV, UXV, MAX.')
  })

  it('"output" leaves the recipes with such a product, "input" those with such an ingredient; together both must hold', async () => {
    const s = setup()
    const DUST = `${GT}/2305`
    assert.deepEqual(await s.lines({ query: DUST, output: 'tiny' }), [
      'Steel Dust [gregtech:gt.metaitem.01/2305] with a product containing "tiny": 1 recipe(s).',
      '#27: 1× Steel Plate [gregtech:gt.metaitem.01/17305] (you carry 0) → 1× Steel Dust, 1× Tiny Pile of Steel Dust (10% chance) — ULV (2 EU/t), 5 s',
      BY_NUMBER,
    ])
    assert.equal((await s.run({ query: DUST, output: 'gold' })).content, 'No recipe for Steel Dust [gregtech:gt.metaitem.01/2305] with a product containing "gold": 1 recipe(s) in 1 way(s) without the filters ("研磨机" (1)).')
    assert.deepEqual(await s.numbers({ query: DUST, output: '钢粉', input: 'steel plate' }), [27])
    assert.equal((await s.run({ query: DUST, output: '钢粉', input: 'ingot' })).content, 'No recipe for Steel Dust [gregtech:gt.metaitem.01/2305] with an ingredient containing "ingot" with a product containing "钢粉": 1 recipe(s) in 1 way(s) without the filters ("研磨机" (1)).')
  })

  it('"have" leaves the recipes whose item ingredients and tools are carried (a programmed circuit and a fluid are not asked of the bot); with nothing fitting it says so; when the bot is not in the world it refuses', async () => {
    const s = setup({ inventory: [{ id: GT, meta: 11305, count: 2 }, { id: 'gregtech:gt.metatool.01', meta: 12, count: 1 }] })
    // Two ingots and a hammer: the bending machine's (1 ingot) and the one by hand; the forge hammer takes 3 ingots,
    // the alloy smelter a mold, the cutting machine a block
    assert.deepEqual(await s.lines({ query: PLATE, have: true }), [
      'Steel Plate [gregtech:gt.metaitem.01/17305] whose item ingredients you carry: 2 recipe(s) (5 recipe(s) in 5 way(s) without the filters) (1 exact duplicate(s) in the book are merged).',
      '卷板机: on Basic Bending Machine at (16,64,-4) LV',
      '有序合成: at a crafting table, the nearest 2 block(s) from here; uses hand tools (may wear out or be consumed)',
      '[卷板机] #0: 1× Steel Ingot [gregtech:gt.metaitem.01/11305] (or any ingotSteel) (you carry 2); needs programmed circuit 1 → 1× Steel Plate — LV (24 EU/t), 2.8 s',
      '[有序合成] #3: 2× any ingotSteel (e.g. Steel Ingot) (you carry 2); needs tool any craftingToolHardHammer (e.g. Hammer [gregtech:gt.metatool.01/12]) (you carry 1) (may wear out or be consumed) → 1× Steel Plate — needs a crafting table (3x3)',
      BY_NUMBER,
    ])
    // Together with "runnable" and a way
    assert.deepEqual(await s.numbers({ query: PLATE, have: true, runnable: true, way: '卷板机' }), [0])
    const empty = setup()
    assert.equal(
      (await empty.run({ query: PLATE, have: true })).content,
      'No recipe for Steel Plate [gregtech:gt.metaitem.01/17305] whose item ingredients you carry: 5 recipe(s) in 5 way(s) without the filters ("卷板机" (1), "锻造锤" (1), "有序合成" (1), "合金炉" (1), "板材切割机" (1)).',
    )
    // The fluid of the cutting machine's recipe is in a tank, not on the bot: the block alone is enough
    const block = setup({ inventory: [{ id: 'gregtech:gt.blockmetal6', meta: 13, count: 1 }] })
    assert.deepEqual(await block.numbers({ query: PLATE, have: true }), [5])
    block.game.connected = false
    assert.equal(await fails(block.run({ query: PLATE, have: true })), '"have" needs what you carry, and Alu is not in the game world now.')
    assert.equal(await fails(block.run({ query: PLATE, uses: true, have: true })), '"have" needs what you carry, and Alu is not in the game world now.')
  })

  it('With "uses": "runnable" leaves the ways a machine or crafting table nearby can do, each with where; "input" looks at the other ingredients and "have" at what is carried', async () => {
    const s = setup({ inventory: [{ id: GT, meta: 11305, count: 1 }] })
    const INGOT = `${GT}/11305`
    // The bending machine has power and there is a crafting table; the forge hammer has no power, and there is no
    // alloy smelter
    assert.deepEqual(await s.lines({ query: INGOT, uses: true, runnable: true }), [
      'Recipes that use Steel Ingot [gregtech:gt.metaitem.01/11305] that can be done near you now: 3 recipe(s).',
      '卷板机: on Basic Bending Machine at (16,64,-4) LV',
      '有序合成: at a crafting table, the nearest 2 block(s) from here; uses hand tools (may wear out or be consumed)',
      '[卷板机] #0: 1× Steel Ingot (or any ingotSteel); needs programmed circuit 1 → 1× Steel Plate — LV (24 EU/t), 2.8 s',
      '[卷板机] #1: 1× Steel Ingot (or any ingotSteel); needs programmed circuit 1 → 1× Steel Plate — LV (24 EU/t), 2.8 s',
      '[有序合成] #3: 2× any ingotSteel (e.g. Steel Ingot); needs tool any craftingToolHardHammer (e.g. Hammer [gregtech:gt.metatool.01/12]) (may wear out or be consumed) → 1× Steel Plate — needs a crafting table (3x3)',
    ])
    assert.deepEqual(await s.numbers({ query: INGOT, uses: true, have: true }), [0, 1])
    assert.deepEqual(await s.numbers({ query: INGOT, uses: true, input: 'mold' }), [4])
    assert.deepEqual(await s.numbers({ query: INGOT, uses: true, maxTier: 'ULV' }), [3])
    s.game.connected = false
    assert.equal(
      await fails(s.run({ query: INGOT, uses: true, runnable: true })),
      '"runnable" needs a look at the machines and crafting tables around you, and that could not be done: disconnected: bridge is not connected to the game server.',
    )
  })
})

describe('find_recipes: the order', () => {
  it('"sort" orders the recipes by time, by power or by how many a run makes; those without the measure come last; "yield" is about what is made, so with "uses" it is refused', async () => {
    const s = setup()
    // Ticks: 56, 56, 112, 1120, and none for the one by hand
    assert.deepEqual(await s.numbers({ query: PLATE, sort: 'time' }), [0, 2, 4, 5, 3])
    assert.equal((await s.lines({ query: PLATE, sort: 'time' }))[0], 'Steel Plate [gregtech:gt.metaitem.01/17305], shortest first: 5 recipe(s) (1 exact duplicate(s) in the book are merged).')
    // EU/t: 16, 24, 30, 30
    assert.deepEqual(await s.numbers({ query: PLATE, sort: 'power' }), [2, 0, 4, 5, 3])
    assert.match((await s.lines({ query: PLATE, sort: 'power' }))[0]!, /, least EU\/t first: 5 recipe\(s\)/)
    // Plates per run: 9, 2, then 1 each
    assert.deepEqual(await s.numbers({ query: PLATE, sort: 'yield' }), [5, 2, 0, 3, 4])
    assert.match((await s.lines({ query: PLATE, sort: 'yield' }))[0]!, /, most made per run first: 5 recipe\(s\)/)
    // What uses steel plates: #10 by hand, #25 (15 EU/t, 2.5 s), #27 (2 EU/t, 5 s), and the four of the assembler
    // (30 EU/t, 1 s)
    assert.deepEqual(await s.numbers({ query: PLATE, uses: true, sort: 'power' }), [27, 25, 31, 32, 33, 34, 10])
    assert.deepEqual(await s.numbers({ query: PLATE, uses: true, sort: 'time' }), [31, 32, 33, 34, 25, 27, 10])
    assert.equal(await fails(s.run({ query: PLATE, uses: true, sort: 'yield' })), '"sort": "yield" orders the recipes that make a thing; with "uses" give "time" or "power".')
    assert.match(await fails(s.run({ query: PLATE, sort: 'best' })), /^Invalid arguments for find_recipes: sort /)
  })

  it('Without "sort": what a machine nearby can do with what is carried comes first, then what has one of the two, then the rest, each group in the order of the book; in the summary the ways are ordered so, and nothing is said about it', async () => {
    // A block of steel is carried, and a cutting machine stands beside the fixture's machines: the cutting machine's
    // recipe (#5) has both; the bending machine's (#0) and the one by hand (#3) can be done nearby but nothing for
    // them is carried; the forge hammer has no power (#2) and there is no alloy smelter (#4)
    const s = setup({ inventory: [{ id: 'gregtech:gt.blockmetal6', meta: 13, count: 1 }], machines: [...MACHINES, SAW] })
    const summary = await s.lines({ query: PLATE })
    assert.deepEqual(summary.filter((line) => /^\d+\. /.test(line)), [
      '1. 板材切割机 — 1 recipe(s); on Basic Cutting Machine at (22,64,-4) LV',
      '2. 卷板机 — 1 recipe(s); on Basic Bending Machine at (16,64,-4) LV',
      '3. 有序合成 — 1 recipe(s); at a crafting table, the nearest 2 block(s) from here; uses hand tools (may wear out or be consumed)',
      '4. 锻造锤 — 1 recipe(s)',
      '5. 合金炉 — 1 recipe(s)',
    ])
    assert.equal(summary[0], 'Steel Plate [gregtech:gt.metaitem.01/17305] can be made 5 way(s), 5 recipe(s) in all (1 exact duplicate(s) in the book are merged). By way of making:')
    assert.doesNotMatch(summary.join('\n'), REMOVED)
    // The recipes themselves come in the same order
    assert.deepEqual(await s.numbers({ query: PLATE, page: 1 }), [5, 0, 3, 2, 4])
    assert.doesNotMatch((await s.run({ query: PLATE, page: 1 })).content, REMOVED)
    // An order asked for replaces it
    assert.deepEqual(await s.numbers({ query: PLATE, sort: 'time' }), [0, 2, 4, 5, 3])
    // Carried but no machine for it nearby is one of the two as well: without the cutting machine #5 stands with
    // #0 and #3, in the book's order
    const noSaw = setup({ inventory: [{ id: 'gregtech:gt.blockmetal6', meta: 13, count: 1 }] })
    assert.deepEqual(await noSaw.numbers({ query: PLATE }), [0, 3, 5, 2, 4])
    assert.deepEqual(await noSaw.numbers({ query: PLATE, limit: 10 }), [0, 3, 5, 2, 4])
  })

  it('Inside one way the recipes are ordered the same, so the two the summary shows are the ones that can be done', async () => {
    const s = setup({ inventory: [{ id: 'demo:ingot', meta: 7, count: 6 }, { id: 'minecraft:stick', count: 1 }] })
    assert.deepEqual(await s.numbers({ query: HAMMER }), [19, 12])
    assert.deepEqual(await s.numbers({ query: HAMMER, way: '有序合成' }), [19, 12, 13, 14, 15, 16, 17, 18, 20, 21])
  })

  it("When the surroundings can't be read or the bot is not in the world, the order goes by what is known, down to the book's own, and no error is made of it", async () => {
    const s = setup({ inventory: [{ id: 'gregtech:gt.blockmetal6', meta: 13, count: 1 }], machines: [...MACHINES, SAW] })
    // The machines can't be listed: what is carried still counts
    s.game.refuse('world.machines', 'internal', 'chunk not ready')
    const blind = await s.run({ query: PLATE })
    assert.equal(blind.isError, undefined)
    assert.deepEqual(blind.content.split('\n').filter((line) => /^\d+\. /.test(line)), ['1. 板材切割机 — 1 recipe(s)', '2. 卷板机 — 1 recipe(s)', '3. 锻造锤 — 1 recipe(s)', '4. 有序合成 — 1 recipe(s)', '5. 合金炉 — 1 recipe(s)'])
    assert.deepEqual(await s.numbers({ query: PLATE, page: 1 }), [5, 0, 2, 3, 4])
    // Not connected to the game: neither is known, and the book's order is what is left
    s.game.connected = false
    const offline = await s.run({ query: PLATE })
    assert.equal(offline.isError, undefined)
    assert.deepEqual(await s.numbers({ query: PLATE }), [0, 2, 3, 4, 5])
    assert.deepEqual(await s.numbers({ query: PLATE, page: 1 }), [0, 2, 3, 4, 5])
    // Without what is carried the recipes don't say how many of each ingredient there are
    assert.doesNotMatch((await s.run({ query: PLATE, page: 1 })).content, /you carry/)
    assert.doesNotMatch(`${blind.content}\n${offline.content}`, REMOVED)
  })
})

describe('find_recipes: pages', () => {
  it('A page holds 10 recipes, or as many as "limit" says (1 to 50): the pages are counted in that size, the last one holds the rest, and a page past the end says how many there are', async () => {
    const s = setup()
    const page = async (input: Record<string, unknown>): Promise<[string, number]> => {
      const lines = await s.lines({ query: HAMMER, ...input })
      return [lines[0]!, lines.filter((line) => line.startsWith('#')).length]
    }
    assert.deepEqual(await page({ page: 1 }), ['Hammer [gregtech:gt.metatool.01/12]: recipes 1–10 of 12 (page 1 of 2).', 10])
    // "limit" alone asks for the recipes, as "page" does
    assert.deepEqual(await page({ limit: 5 }), ['Hammer [gregtech:gt.metatool.01/12]: recipes 1–5 of 12 (page 1 of 3).', 5])
    assert.deepEqual(await page({ limit: 5, page: 2 }), ['Hammer [gregtech:gt.metatool.01/12]: recipes 6–10 of 12 (page 2 of 3).', 5])
    assert.deepEqual(await page({ limit: 5, page: 3 }), ['Hammer [gregtech:gt.metatool.01/12]: recipes 11–12 of 12 (page 3 of 3).', 2])
    assert.equal(await fails(s.run({ query: HAMMER, limit: 5, page: 4 })), 'There is no page 4: 12 recipe(s), 3 page(s).')
    assert.equal(await fails(s.run({ query: HAMMER, page: 3 })), 'There is no page 3: 12 recipe(s), 2 page(s).')
    assert.deepEqual(await page({ limit: 1, page: 12 }), ['Hammer [gregtech:gt.metatool.01/12]: recipes 12–12 of 12 (page 12 of 12).', 1])
    assert.deepEqual(await page({ limit: 50 }), ['Hammer [gregtech:gt.metatool.01/12]: 12 recipe(s).', 12])
    for (const limit of [0, 51, 2.5]) assert.match(await fails(s.run({ query: HAMMER, limit })), /^Invalid arguments for find_recipes: limit /, String(limit))
    // The recipes that use a thing are paged the same, and the data says so: a stick goes into the 12 hammers and
    // one more
    const uses = await s.run({ query: 'minecraft:stick', uses: true, limit: 4, page: 4 })
    assert.equal(uses.content.split('\n')[0], 'Recipes that use Stick [minecraft:stick]: recipes 13–13 of 13 (page 4 of 4).')
    const data = uses.data as { total: number; page: number; pages: number; recipes: unknown[] }
    assert.deepEqual([data.total, data.page, data.pages, data.recipes.length], [13, 4, 4, 1])
    assert.equal(await fails(s.run({ query: 'minecraft:stick', uses: true, limit: 4, page: 5 })), 'There is no page 5: 13 recipe(s), 4 page(s).')
  })
})

describe('find_recipes: how a recipe is written', () => {
  it("An item's id is written the first time one result names it; two items of one name keep theirs every time", () => {
    const nm = {
      name: (id: string) => (id.startsWith('twin:') ? 'Twin' : id.slice(id.indexOf(':') + 1)),
      label: (id: string, meta: number) => `${id.startsWith('twin:') ? 'Twin' : id.slice(id.indexOf(':') + 1)} [${id}/${meta}]`,
    } as unknown as Namer
    const once = idsOnce(nm)
    assert.deepEqual([once.label('a:plate', 1), once.label('a:plate', 1), once.label('a:rod', 0), once.label('a:plate', 1)], ['plate [a:plate/1]', 'plate', 'rod [a:rod/0]', 'plate'])
    // The same id with another meta is another item, and here it has the same name
    assert.deepEqual([once.label('a:plate', 2), once.label('a:plate', 1), once.label('a:plate', 2)], ['plate [a:plate/2]', 'plate [a:plate/1]', 'plate [a:plate/2]'])
    // Before the second of the name is met, the first is written short
    assert.deepEqual([once.label('twin:a', 0), once.label('twin:a', 0), once.label('twin:b', 0), once.label('twin:a', 0), once.label('twin:b', 0)], ['Twin [twin:a/0]', 'Twin', 'Twin [twin:b/0]', 'Twin [twin:a/0]', 'Twin [twin:b/0]'])
    // Another result starts over
    assert.equal(idsOnce(nm).label('a:rod', 0), 'rod [a:rod/0]')
  })

  it('In a result: the thing asked about is named with its id in the first line and without it after that, and so is every ingredient after its first mention', async () => {
    const s = setup()
    const uses = await s.lines({ query: PLATE, uses: true, way: '组装机' })
    assert.equal(uses[0], 'Recipes that use Steel Plate [gregtech:gt.metaitem.01/17305] by "组装机": 5 recipe(s).')
    assert.ok(uses.slice(1).every((line) => / Steel Plate(;| →)/.test(line) && !line.includes('17305')), uses.join('\n'))
    const made = (await s.lines({ query: PLATE })).join('\n')
    assert.equal(made.split('[gregtech:gt.metaitem.01/11305]').length - 1, 1)
    assert.equal(made.split('Steel Ingot').length - 1 > 3, true)
  })

  it('A place a recipe has to run in is said in words: a cleanroom, low gravity, or both; a number whose meaning is not known is given as it is', async () => {
    const s = setup()
    const end = async (query: string): Promise<string> => (await s.lines({ query }))[1]!.split(' — ')[1]!
    assert.equal(await end('#31'), 'LV (30 EU/t), 1 s, needs a cleanroom')
    assert.equal(await end('#32'), 'LV (30 EU/t), 1 s, needs low gravity')
    assert.equal(await end('#33'), 'LV (30 EU/t), 1 s, needs a cleanroom and low gravity')
    assert.equal(await end('#34'), 'LV (30 EU/t), 1 s, special value 7')
    assert.match((await s.lines({ query: '#6' }))[1]!, /, coil heat 1800 K$/)
  })
})

describe('a way the dataset has no name for is named from its machines', () => {
  it('With three or more machines: the ending most of their names share, tier numerals aside', () => {
    assert.equal(machinesName(['Basic Bending Machine', 'Advanced Bending Machine', 'Advanced Bending Machine II', 'Elite Bending Machine', 'Elite Bending Machine II', 'Ultimate Bending Machine']), 'Bending Machine')
    // Most, not all: one machine of another kind among them doesn't change it
    assert.equal(machinesName(['Basic Lathe', 'Advanced Lathe', 'Advanced Lathe II', 'Industrial Turning Centre']), 'Lathe')
    // The longest ending that most share
    assert.equal(machinesName(['Basic Fluid Extractor', 'Advanced Fluid Extractor', 'Turbo Fluid Extractor']), 'Fluid Extractor')
  })

  it("With fewer than three machines, or when most share no ending: the first machine's name", () => {
    assert.equal(machinesName(['Basic Bending Machine', 'Advanced Bending Machine']), 'Basic Bending Machine')
    assert.equal(machinesName(['Electric Blast Furnace']), 'Electric Blast Furnace')
    assert.equal(machinesName(['Large Chemical Reactor II']), 'Large Chemical Reactor')
    assert.equal(machinesName(['Furnace', 'Alloy Smelter', 'Arc Oven']), 'Furnace')
  })

  it('Machines without a name are passed over; with none named there is nothing to call it', () => {
    assert.equal(machinesName(['', 'Pyrolyse Oven', '  ']), 'Pyrolyse Oven')
    assert.equal(machinesName([]), undefined)
    assert.equal(machinesName(['', ' ']), undefined)
  })
})
