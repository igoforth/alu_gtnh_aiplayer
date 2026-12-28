// Everything about the recipe book: finding items, looking up how to make something (summarized by way of making, how
// much each product takes, whether it can be made nearby, filtering and paging), looking up uses,
// and the task parameters given to the body for crafting or processing by a recipe.
// The entry points are the tools the model uses; the data is a small made-up recipe book (fixture-recipes.ts) read by
// loadPackData; the game is a fake server that answers by method name.

import assert from 'node:assert/strict'
import { describe, it as base } from 'vitest'
import type { PackData } from '../src/packdata/index.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { ALL_TOOLS, runTool } from '../src/tools/index.ts'
import type { ToolContext, ToolResult } from '../src/tools/index.ts'
import { FakeGame } from './agent-harness.ts'
import { MACHINES, RECIPE_LINES, writeRecipeFixture } from './fixture-recipes.ts'
import { openPackData, tmpDir } from './helpers.ts'
import { fails, ok, sends, toolContext } from './tool-harness.ts'

const it = base.extend('s', () => setup())

/** How the summary's first line ends: the ways follow, one entry each. */
const LISTED = 'By way of making:'
/** How a recipe is used, at the end of every result that lists recipes. */
const BY_NUMBER = 'By # number: craft_item (hand crafting) or process_items (machine).'
/** What the mark after recipes the game calls "for display in NEI" means: said once in the result. */
const NEI_DISPLAY =
  '[NEI display]: shown in NEI for display; the machine finds what to make its own way, not by matching this exact line (a cutting machine shows one line per coolant). process_items can try them like any other.'
const PLATE = { id: 'gregtech:gt.metaitem.01', meta: 17305 }
const INGOT = { id: 'gregtech:gt.metaitem.01', meta: 11305 }
/** What a task made from a recipe has whatever the recipe; the recipe's number and count do not go to the body. */
const CRAFT = { type: 'craft', dig: false, recipe: undefined, count: undefined }
const PROCESS = { type: 'process', dig: false, recipe: undefined, rounds: undefined }
const HAMMER = { id: 'gregtech:gt.metatool.01', meta: 12 }
/** An item as find_recipes is asked about it. */
const q = (item: { id: string; meta?: number }): { query: string } => ({ query: item.meta === undefined ? item.id : `${item.id}/${item.meta}` })

function setup(opts: { inventory?: { id: string; meta?: number; count: number }[] } = {}) {
  const tmp = tmpDir()
  writeRecipeFixture(tmp.dir)
  const lines: string[] = []
  const packdata: PackData = openPackData(tmp.dir, (line) => lines.push(line))
  // What comes back from the server uses this item table's display names too (as set when the brain starts)
  useLocalNames(packdata.items)
  const game = new FakeGame()
  const status = game.handlers['bot.status']!
  game.handlers['bot.status'] = (p) => ({ ...(status(p) as object), inventory: (opts.inventory ?? []).map((i, slot) => ({ slot, meta: 0, name: 'whatever the server calls it', ...i })) })
  game.handlers['world.machines'] = () => ({ machines: MACHINES, total: MACHINES.length })
  game.handlers['world.find'] = () => ({ matches: [{ x: 8, y: 64, z: -4, id: 'minecraft:crafting_table', meta: 0, dist: 3 }], total: 1 })
  const ctx: ToolContext = toolContext(game, tmp.dir, { packdata })
  const run = (name: string, input: unknown = {}): Promise<ToolResult> => runTool(ALL_TOOLS, ctx, name, input, { maxResultChars: 6000 })
  /** The last task given to the body. */
  const lastTask = (): Record<string, unknown> => game.tasks.at(-1) as Record<string, unknown>
  return { game, packdata, lines, run, lastTask }
}

describe('the recipe book: reading it in', () => {
  it('Read once at startup to build the index: recipes the game marks as "for display in NEI" are indexed and readable as usual (with that mark), and the log says how many there are; a recipe is numbered by its id', ({ s }) => {
    // The 52 of the fixture and the crafting table, which a recipe page names as its machine
    assert.ok(s.lines.includes('Item table: 53 items.'), s.lines.join('\n'))
    const loaded = s.lines.find((l) => l.startsWith('Recipe book: '))!
    assert.match(loaded, /^Recipe book: 30 recipes, 11 recipe pages \(2 NEI display\) \(indexed in \d+ ms\)\.$/)
    const book = s.packdata.recipes!
    // Entry 26 of the fixture is no recipe: it takes a number and leaves none
    assert.equal(book.size, RECIPE_LINES.length - 1)
    // Steel plate: the six recipes 0–5 make it; number 5 (cutting machine) is marked fake by the game and is included
    // all the same
    assert.deepEqual([...book.makesOf(PLATE.id, PLATE.meta)], [0, 1, 2, 3, 4, 5])
    assert.deepEqual([book.get(5)?.fake, book.get(5)?.handler.name, book.get(5)?.fin, book.get(0)?.fake], [true, '板材切割机', [{ f: 'water', name: '水', mb: 52 }], undefined])
    // What steel blocks can be used for: that one is found too
    assert.deepEqual([...book.usesOf('gregtech:gt.blockmetal6', 13)], [5])
    assert.equal(book.get(26), undefined)
    assert.equal(book.get(999), undefined)
    const hammered = book.get(2)!
    assert.deepEqual([hammered.ref, hammered.handler.name, hammered.in, hammered.out, hammered.eut, hammered.ticks], [2, '锻造锤', [{ kind: 'item', id: PLATE.id, meta: 11305, n: 3 }], [{ id: PLATE.id, meta: 17305, n: 2 }], 16, 56])
    // Those that use steel ingots: the ones that name it (0, 1, 2, 4) plus the hand recipe that takes "any
    // ingotSteel" (3)
    assert.deepEqual(book.usesOf(PLATE.id, 11305, ['ingotSteel']), [0, 1, 2, 3, 4])
    assert.deepEqual(book.usesOf(PLATE.id, 11305), [0, 1, 2, 4])
  })

  it('Without a dataset it starts as usual and says why', () => {
    const tmp = tmpDir()
    const lines: string[] = []
    assert.equal(openPackData(tmp.dir, (l) => lines.push(l)).recipes, undefined)
    assert.deepEqual(lines, [`No packdata (${tmp.dir} has no data.sqlite): the quest book and recipes are asked of the server, in English. docs/PACKDATA.md says where the dataset comes from.`])
  })
})

describe('find_item: finding items', () => {
  it('Chinese name, English name, id and ore name can all be searched; exact name matches come first; with how many recipes make it and use it', async ({ s }) => {
    const zh = (await s.run('find_item', { query: '钢板' })).content.split('\n')
    assert.equal(zh[0], '"钢板" matches 3 item(s), most alike first.')
    // The one called exactly "钢板" comes first; "钢板标牌", which begins with it, comes before "玄钢板"
    assert.deepEqual(zh.slice(1).map((l) => l.split(':')[0]), ['- Steel Plate [gregtech', '- Plate on a Stick [demo', '- Dark Steel Plate [gregtech'])
    // One of the six recipes for steel plates is the cutting machine's (marked "for display in NEI" by the game): it
    // counts as usual
    assert.equal(zh[1], '- Steel Plate [gregtech:gt.metaitem.01/17305] (钢板): 6 recipe(s) make it; used in 3; ore names: plateSteel')
    // Searching in English: the results have the English names
    await ok(s.run('find_item', { query: 'steel plate' }), /^"steel plate" matches 2 item\(s\), most alike first\.\n- Steel Plate \[gregtech:gt\.metaitem\.01\/17305\]: /)
    assert.match((await s.run('find_item', { query: 'craftingToolHardHammer' })).content, /- Hammer \[gregtech:gt\.metatool\.01\/12\]: 12 recipe\(s\) make it; used in 1; ore names: craftingToolHardHammer; 3 variants that differ only in their data/)
    assert.match((await s.run('find_item', { query: 'metaitem.01/2364' })).content, /^"metaitem\.01\/2364" matches 1 item\(s\), most alike first\.\n- Dark Steel Dust /)
    // Two are both called "玄钢锭": the English names tell them apart
    const twins = (await s.run('find_item', { query: '玄钢锭' })).content
    assert.match(twins, /- Dark Steel Ingot \[gregtech:gt\.metaitem\.01\/11364\] \(玄钢锭\): /)
    assert.match(twins, /- Dark Steel \[EnderIO:itemAlloy\/6\] \(玄钢锭\): 2 recipe\(s\) make it/)
  })

  it('Many results are given page by page, saying how many there are and which ones these are; when nothing matches that is said clearly too', async ({ s }) => {
    const first = await s.run('find_item', { query: '锭', limit: 5 })
    // 17 kinds of ingot: steel, wrought iron and iron ingots, two kinds of dark steel ingots, and those of twelve
    // materials
    assert.match(first.content, /^"锭" matches 17 items; these are 1–5, most alike first \(page 1 of 4\)\. Add a word to narrow it, or ask for the next page\.\n/)
    assert.equal(first.content.split('\n').length, 6)
    const last = await ok(s.run('find_item', { query: '锭', limit: 5, page: 4 }), /^"锭" matches 17 items; these are 16–17, most alike first \(page 4 of 4\)/)
    assert.equal(last.split('\n').length, 3)
    assert.equal(await fails(s.run('find_item', { query: '锭', limit: 5, page: 5 })), '"锭" matches 17 item(s): there is no page 5 (4 page(s)).')
    assert.match((await s.run('find_item', { query: '不存在的东西' })).content, /^No item or fluid matches "不存在的东西"\. Try fewer or other words/)
  })
})

describe('find_recipes: how to make something', () => {
  it('First a summary by way of making: how many recipes of each, what each product costs in materials, voltage and time, and whether a circuit or mold is needed; a way that a machine or crafting table nearby can do comes first and names it; duplicates are merged; those the game marks as "for display in NEI" are listed as usual with the mark, whose meaning is explained once at the end', async ({ s }) => {
    const res = await ok(s.run('find_recipes', q(PLATE)))
    assert.deepEqual(res.split('\n'), [
      'Steel Plate [gregtech:gt.metaitem.01/17305] can be made 5 way(s), 5 recipe(s) in all (1 exact duplicate(s) in the book are merged). ' + LISTED,
      // Bending machine: 1 ingot for 1 plate, and the one nearby has power
      '1. 卷板机 — 1 recipe(s); on Basic Bending Machine at (16,64,-4) LV',
      '   #0: 1× Steel Ingot [gregtech:gt.metaitem.01/11305] (or any ingotSteel); needs programmed circuit 1 → 1× Steel Plate — LV (24 EU/t), 2.8 s',
      // Hammer by hand: 2 ingots for 1 plate; says truthfully that it needs a tool (whether to use it is up to the
      // model). For one that needs a crafting table it only says that there is one nearby and how far, without
      // coordinates (craft_item finds the one nearest at the time of crafting). The ingot's id was given a line above
      '2. 有序合成 — 1 recipe(s); at a crafting table, the nearest 2 block(s) from here; uses hand tools (may wear out or be consumed)',
      '   #3: 2× any ingotSteel (e.g. Steel Ingot); needs tool any craftingToolHardHammer (e.g. Hammer [gregtech:gt.metatool.01/12]) (may wear out or be consumed) → 1× Steel Plate — needs a crafting table (3x3)',
      // Forge hammer: 3 ingots for 2 plates, 1.5 ingots per plate; the one nearby has no power, so nothing is said of it
      '3. 锻造锤 — 1 recipe(s)',
      '   #2: 3× Steel Ingot (or any ingotSteel) → 2× Steel Plate (per Steel Plate: 1.5 Steel Ingot) — LV (16 EU/t), 2.8 s',
      '4. 合金炉 — 1 recipe(s)',
      '   #4: 2× Steel Ingot (or any ingotSteel); needs Mold (Plate) [gregtech:gt.metaitem.01/32301] (stays in the machine, not used up) → 1× Steel Plate — LV (30 EU/t), 5.6 s',
      // Cutting machine: the game marks all recipes on this page as "for display in NEI". It is listed as usual with
      // the mark at the end of the line
      '5. 板材切割机 — 1 recipe(s)',
      '   #5: 1× Block of Steel [gregtech:gt.blockmetal6/13] + 52 mB 水 → 9× Steel Plate (per Steel Plate: 0.11 Block of Steel + 5.78 mB 水) — LV (30 EU/t), 56 s [NEI display]',
      NEI_DISPLAY,
      BY_NUMBER,
    ])
    // It looked at the machines and crafting tables in the base. A base is often larger than what one query of the
    // body covers (storage at one end, blast furnaces at the other):
    // around where it stands, (10,64,-4), it asks once at an offset in each of the four diagonal directions, which
    // together covers some hundred blocks each way
    const around = (step: number) => [[-step, -step], [-step, step], [step, -step], [step, step]].map(([dx, dz]) => ({ x: 10 + dx!, y: 64, z: -4 + dz!, dim: 0 }))
    assert.deepEqual(s.game.callsOf('world.machines'), around(48).map((at) => ({ ...at, radius: 64, limit: 60 })))
    // All four kinds of crafting station the body looks for itself are recognized
    assert.deepEqual(s.game.callsOf('world.find'), around(40).map((at) => ({ ...at, blocks: ['minecraft:crafting_table', 'TConstruct:CraftingStation', 'TConstruct:CraftingSlab', 'Natura:Natura.workbench'], radius: 48, limit: 4 })))
  })

  it('With "runnable" only the ways a machine or crafting table nearby can do now stay; nothing nearby for a way asked for is said plainly, and so is that the surroundings cannot be read', async ({ s }) => {
    const res = await ok(s.run('find_recipes', { ...q(PLATE), runnable: true }))
    assert.deepEqual(res.split('\n'), [
      'Steel Plate [gregtech:gt.metaitem.01/17305] can be made 2 way(s), 2 recipe(s) in all that can be done near you now (5 recipe(s) in 5 way(s) without the filters) (1 exact duplicate(s) in the book are merged). ' + LISTED,
      '1. 卷板机 — 1 recipe(s); on Basic Bending Machine at (16,64,-4) LV',
      '   #0: 1× Steel Ingot [gregtech:gt.metaitem.01/11305] (or any ingotSteel); needs programmed circuit 1 → 1× Steel Plate — LV (24 EU/t), 2.8 s',
      '2. 有序合成 — 1 recipe(s); at a crafting table, the nearest 2 block(s) from here; uses hand tools (may wear out or be consumed)',
      '   #3: 2× any ingotSteel (e.g. Steel Ingot); needs tool any craftingToolHardHammer (e.g. Hammer [gregtech:gt.metatool.01/12]) (may wear out or be consumed) → 1× Steel Plate — needs a crafting table (3x3)',
      // The forge hammer nearby has no power, and there is no alloy smelter or cutting machine: those three are left out
      BY_NUMBER,
    ])
    // Narrowed to one way, the recipes themselves come with the same facts
    assert.deepEqual((await s.run('find_recipes', { ...q(PLATE), runnable: true, way: '卷板机' })).content.split('\n'), [
      'Steel Plate [gregtech:gt.metaitem.01/17305] by "卷板机" that can be done near you now: 1 recipe(s) (5 recipe(s) in 5 way(s) without the filters) (1 exact duplicate(s) in the book are merged).',
      '卷板机: on Basic Bending Machine at (16,64,-4) LV',
      '#0: 1× Steel Ingot [gregtech:gt.metaitem.01/11305] (or any ingotSteel) (you carry 0); needs programmed circuit 1 → 1× Steel Plate — LV (24 EU/t), 2.8 s',
      BY_NUMBER,
    ])
    // A way that nothing nearby can do: it says so, with what there is without the filter
    assert.equal(
      (await s.run('find_recipes', { ...q(PLATE), runnable: true, way: '合金炉' })).content,
      'No recipe for Steel Plate [gregtech:gt.metaitem.01/17305] by "合金炉" that can be done near you now: 5 recipe(s) in 5 way(s) without the filters ("卷板机" (1), "锻造锤" (1), "有序合成" (1), "合金炉" (1), "板材切割机" (1)).',
    )
    // The surroundings cannot be read: it refuses, since leaving every way out would say "nothing can be done"
    s.game.connected = false
    assert.equal(
      await fails(s.run('find_recipes', { ...q(PLATE), runnable: true })),
      '"runnable" needs a look at the machines and crafting tables around you, and that could not be done: disconnected: bridge is not connected to the game server.',
    )
  })

  it('The owner asks "are there enough materials for diamond plates" and it looks up how to make them: the recipe book has only the cutting machine\'s recipe (which the game marks as "for display in NEI"), and it is given all the same: 1 diamond block + 720 mB of water gives 9; the machine can be started with this number; what a diamond block is good for finds it too', async ({ s }) => {
    const DIAMOND_PLATE = { id: 'gregtech:gt.metaitem.01', meta: 17500 }
    const res = await ok(s.run('find_recipes', q(DIAMOND_PLATE)))
    assert.deepEqual(res.split('\n'), [
      'Diamond Plate [gregtech:gt.metaitem.01/17500] can be made 1 way(s), 1 recipe(s) in all. ' + LISTED,
      '1. 板材切割机 — 1 recipe(s)',
      '   #30: 1× Block of Diamond [minecraft:diamond_block] + 720 mB 水 → 9× Diamond Plate (per Diamond Plate: 0.11 Block of Diamond + 80 mB 水) — LV (30 EU/t), 648 s [NEI display]',
      NEI_DISPLAY,
      BY_NUMBER,
    ])
    // It is also there when looking recipe by recipe, with the same mark and sentence
    assert.deepEqual((await s.run('find_recipes', { ...q(DIAMOND_PLATE), way: '板材切割机' })).content.split('\n'), [
      'Diamond Plate [gregtech:gt.metaitem.01/17500]: 1 recipe(s).',
      '#30: 1× Block of Diamond [minecraft:diamond_block] (you carry 0) + 720 mB 水 → 9× Diamond Plate (per Diamond Plate: 0.11 Block of Diamond + 80 mB 水) — LV (30 EU/t), 648 s [NEI display]',
      NEI_DISPLAY,
      BY_NUMBER,
    ])
    // "How many recipes make it" in the item search includes it
    assert.equal((await s.run('find_item', { query: '钻石板' })).content.split('\n')[1], '- Diamond Plate [gregtech:gt.metaitem.01/17500] (钻石板): 1 recipe(s) make it; used in none; ore names: plateDiamond')
    // Starting a machine by this recipe's number: the mark doesn't keep it from being tried
    await ok(s.run('process_items', { machine: { x: 30, y: 64, z: 0 }, recipe: 30, rounds: 2 }), / This recipe also takes 1440 mB 水 in all, from inside the machine/)
    assert.deepEqual([s.lastTask().inputs, s.lastTask().expect], [[{ id: 'minecraft:diamond_block', meta: 0, count: 2 }], [{ id: 'gregtech:gt.metaitem.01', meta: 17500, count: 18 }]])
    // What a diamond block can be used for: this one, with that fact in the data
    const uses = await s.run('find_recipes', { query: 'minecraft:diamond_block', uses: true, way: '板材切割机' })
    assert.deepEqual(uses.content.split('\n'), [
      'Recipes that use Block of Diamond [minecraft:diamond_block]: 1 recipe(s).',
      '#30: 1× Block of Diamond + 720 mB 水 → 9× Diamond Plate — LV (30 EU/t), 648 s [NEI display]',
      NEI_DISPLAY,
    ])
    assert.equal((uses.data as { recipes: { fake?: boolean }[] }).recipes[0]!.fake, true)
  })

  it("When a hand recipe and a machine recipe can both be done: each says where, and what each product costs is written for both (mixing the dust by hand gives 2, the mixer gives 3 from the same materials)", async ({ s }) => {
    s.game.handlers['world.machines'] = () => ({
      machines: [...MACHINES, { x: 20, y: 64, z: -4, name: 'Basic Mixer', id: 'gregtech:gt.blockmachines', meta: 581, recipes: 'Mixer', recipeKey: 'gt.recipe.mixer', tier: 'LV', inputSlots: 6, active: false, storedEU: 5000, inputVoltage: 32, dist: 9 }],
      total: MACHINES.length + 1,
    })
    assert.deepEqual((await s.run('find_recipes', { query: 'gregtech:gt.metaitem.01/2364' })).content.split('\n').slice(1, 5), [
      '1. 无序合成 — 1 recipe(s); in your own 2x2 grid',
      '   #28: 1× Magnetic Steel Dust [gregtech:gt.metaitem.01/2365] + 1× any dustCoal (e.g. Coal Dust [gregtech:gt.metaitem.01/2535]) + 1× any dustObsidian (e.g. Obsidian Dust [gregtech:gt.metaitem.01/2804]) → 2× Dark Steel Dust (per Dark Steel Dust: 0.5 Magnetic Steel Dust + 0.5 any dustCoal (e.g. Coal Dust) + 0.5 any dustObsidian (e.g. Obsidian Dust)) — fits your 2x2 grid',
      '2. 搅拌机 — 1 recipe(s); on Basic Mixer at (20,64,-4) LV',
      '   #29: 1× Magnetic Steel Dust + 1× Coal Dust + 1× Obsidian Dust; needs programmed circuit 2 → 3× Dark Steel Dust (per Dark Steel Dust: 0.33 Magnetic Steel Dust + 0.33 Coal Dust + 0.33 Obsidian Dust) — ULV (7 EU/t), 5 s',
    ])
  })

  it("The machines' condition is compared point by point: with voltage too low, furnace heat too low, a structure not complete or the machine switched off, its way is not runnable; a recipe of a runnable way that this machine cannot do says what is missing", async ({ s }) => {
    // Blast furnace with a heat of 1801 K: the one that needs 1800 K can be made, the one that needs 2200 K can't
    const DARK_STEEL = { query: 'EnderIO:itemAlloy/6', runnable: true }
    const ingot = (await s.run('find_recipes', DARK_STEEL)).content.split('\n')
    assert.equal(ingot[1], '1. 工业高炉 — 2 recipe(s); on Electric Blast Furnace at (-5,64,9) HV')
    assert.equal(ingot[2], '   #6: 1× Dark Steel Dust [gregtech:gt.metaitem.01/2364] + 1000 mB 氧气; needs programmed circuit 11 → 1× Dark Steel — MV (120 EU/t), 50 s, coil heat 1800 K [the input hatches of the Electric Blast Furnace at (-5,64,9) now hold 8000 mB 氧气 (one round takes 1000)]')
    assert.match(ingot[3]!, /^ {3}#7: .* coil heat 2200 K \[NOT on the machine\(s\) here: the recipe needs 2200 K, its coils reach 1801 K\]$/)

    // A way no machine here can do now is left out of what is runnable
    const NONE = 'No recipe for Dark Steel [EnderIO:itemAlloy/6] that can be done near you now: 2 recipe(s) in 1 way(s) without the filters ("工业高炉" (2)).'
    const judge = async (machine: Record<string, unknown>): Promise<string> => {
      s.game.handlers['world.machines'] = () => ({ machines: [{ ...MACHINES[2], ...machine }], total: 1 })
      return (await s.run('find_recipes', DARK_STEEL)).content.split('\n').slice(0, 2).at(-1)!
    }
    for (const machine of [
      { inputVoltage: 32, tier: 'LV' },
      { formed: false, idleReason: 'Incomplete Structure' },
      { switchedOff: true, shutdownReason: 'Shut down due to power loss.' },
      { heat: 1500 },
    ]) assert.equal(await judge(machine), NONE)
    // The recipe page's recipeKey alone is enough to recognize that this machine runs such recipes (its id/meta isn't
    // in the page's machine table)
    assert.equal(await judge({ id: 'gregtech:gt.blockmachines', meta: 9999 }), '1. 工业高炉 — 2 recipe(s); on Electric Blast Furnace at (-5,64,9) HV')
    assert.equal(await judge({ recipeKey: 'gt.recipe.other', meta: 9999 }), NONE)

    // Powerfail, shutdownReason, steam tank readings and blocked steam exhaust are surfaced directly in find_machines
    s.game.handlers['world.machines'] = () => ({
      machines: [
        {
          ...MACHINES[2],
          active: false,
          switchedOff: true,
          powerfail: true,
          shutdownReason: 'Shut down due to power loss.',
          idleReason: 'Shut down due to power loss.',
        },
        {
          x: 18,
          y: 64,
          z: -4,
          name: 'Bronze Macerator',
          recipes: 'Macerator',
          recipeKey: 'gt.recipe.macerator',
          tier: 'ULV',
          inputSlots: 1,
          outputSlots: 1,
          steam: true,
          storedSteam: 4000,
          ventBlocked: true,
          ventSide: 'south',
          active: false,
          dist: 5,
        },
      ],
      total: 2,
    })
    const shown = (await s.run('find_machines')).content
    assert.match(shown, /POWERFAIL \(lost power or steam mid-run\), SWITCHED OFF \(Shut down due to power loss\.\), idle,/)
    assert.doesNotMatch(shown, /idle \(it says: Shut down due to power loss\.\)/)
    assert.match(shown, /"Bronze Macerator": .*steam-powered \(4000 mB steam stored\), STEAM VENT BLOCKED \(south face\), idle/)
  })

  it("Crafting by hand, asked for what is runnable: without a crafting table nearby a recipe that needs one is left out, unless it fits into 2×2; when a machine the body doesn't know (a furnace) is nearby it says that it can be tried and how; when not connected to the game the recipes are given all the same", async ({ s }) => {
    s.game.handlers['world.find'] = () => ({ matches: [], total: 0 })
    const near = async (query: string): Promise<string[]> => (await s.run('find_recipes', { query, runnable: true })).content.split('\n')
    assert.equal((await near('Backpack:backpack'))[0], 'No recipe for Backpack [Backpack:backpack] that can be done near you now: 1 recipe(s) in 1 way(s) without the filters ("有序合成" (1)).')
    const pocket = await near('demo:plateOnAStick')
    assert.equal(pocket[1], '1. 无序合成 — 1 recipe(s); in your own 2x2 grid')
    // 2 at a time: each takes half of the ingredients
    assert.equal(pocket[2], '   #10: 1× Steel Plate [gregtech:gt.metaitem.01/17305] + 1× any stickWood (e.g. Stick [minecraft:stick]) → 2× Plate on a Stick (per Plate on a Stick: 0.5 Steel Plate + 0.5 any stickWood (e.g. Stick)) — fits your 2x2 grid')
    // A furnace isn't a machine the body knows (it isn't in world.machines). No furnace nearby: no such machine
    assert.equal((await near('minecraft:iron_ingot'))[0], 'No recipe for Iron Ingot [minecraft:iron_ingot] that can be done near you now: 1 recipe(s) in 1 way(s) without the filters ("烧制" (1)).')
    // There is one nearby (a burning furnace is another block id): the recipe book says that the machine of the
    // smelting page is a furnace, and that container in the world is one, so it can be tried
    s.game.handlers['world.containers'] = () => ({ containers: [{ x: 14, y: 64, z: -4, id: 'minecraft:lit_furnace', name: 'Furnace', slots: 3, usedSlots: 1, items: [{ id: 'minecraft:coal', meta: 1, count: 3, name: 'Charcoal' }] }], total: 1, offset: 0 })
    assert.equal(
      (await near('minecraft:iron_ingot'))[1],
      '1. 烧制 — 1 recipe(s); on Furnace at (14,64,-4): its state cannot be read (not a machine the body knows); if it needs fuel or anything else the recipe does not list, add that to "inputs"',
    )
    // Using it by this recipe: like other machines, with the machine's position and the recipe number (without a
    // programmed circuit)
    await s.run('process_items', { machine: { x: 14, y: 64, z: -4 }, recipe: 24, rounds: 4 })
    assert.deepEqual(s.lastTask(), { type: 'process', machine: { x: 14, y: 64, z: -4 }, inputs: [{ id: 'gregtech:gt.metaitem.01', meta: 2032, count: 4 }], expect: [{ id: 'minecraft:iron_ingot', meta: 0, count: 4 }], dig: false, recipe: { ref: 24, rounds: 4 } })
    s.game.handlers['world.containers'] = () => ({ containers: [], total: 0, offset: 0 })
    // With a crafting table nearby, a recipe that needs tools says so truthfully
    s.game.handlers['world.find'] = () => ({ matches: [{ x: 8, y: 64, z: -4, id: 'minecraft:crafting_table', meta: 0, dist: 3 }], total: 1 })
    assert.equal((await near('adventurebackpack:backpackComponent/6'))[1], '1. 有序合成 — 1 recipe(s); at a crafting table, the nearest 2 block(s) from here; uses hand tools (may wear out or be consumed)')

    s.game.connected = false
    const offline = (await s.run('find_recipes', q(PLATE))).content.split('\n')
    assert.equal(offline[1], '1. 卷板机 — 1 recipe(s)')
    // Two lines for each of the five ways (the way and one of its recipes), plus the line at the beginning, the
    // sentence about "for display in NEI" and one at the end
    assert.equal(offline.length, 13)
  })

  it('The same thing with two ids (dark steel ingot): looking up either gives the ways to make it and says that they are interchangeable', async ({ s }) => {
    const gt = (await s.run('find_recipes', { query: 'gregtech:gt.metaitem.01/11364' })).content.split('\n')
    assert.equal(
      gt[0],
      'Dark Steel Ingot [gregtech:gt.metaitem.01/11364] can be made 1 way(s), 2 recipe(s) in all. Recipes that make Dark Steel [EnderIO:itemAlloy/6] are included: under the ore name ingotDarkSteel it is the same thing (GregTech machines and "any ingotDarkSteel" recipes take either). ' + LISTED,
    )
    assert.match(gt[2]!, /^ {3}#6: 1× Dark Steel Dust /)
    // A machine recipe names the other id: states that anything under the same ore dictionary name will do
    assert.match((await s.run('find_recipes', { query: 'gregtech:gt.metaitem.01/17364' })).content, /#8: 1× Dark Steel \[EnderIO:itemAlloy\/6\] \(or any ingotDarkSteel\); needs programmed circuit 1 → 1× Dark Steel Plate/)
  })

  it('Many recipes in one way (a hammer for every material): the summary gives only examples and says how many more there are; filtering by way and by "the ingredients contain something", and paging, with the total and which page this is', async () => {
    const s = setup({ inventory: [{ id: 'demo:ingot', meta: 3, count: 9 }, { id: 'minecraft:stick', count: 2 }] })
    const summary = (await s.run('find_recipes', q(HAMMER))).content.split('\n')
    assert.equal(summary[0], 'Hammer [gregtech:gt.metatool.01/12] can be made 1 way(s), 12 recipe(s) in all. ' + LISTED)
    assert.equal(summary[1], '1. 有序合成 — 12 recipe(s); at a crafting table, the nearest 2 block(s) from here')
    // The two shown as examples: the one whose ingredients are carried, then the first of the others
    assert.deepEqual(summary.slice(2, 4), [
      '   #15: 6× Ingot 3 [demo:ingot/3] + 1× any stickWood (e.g. Stick [minecraft:stick]) → 1× Hammer — needs a crafting table (3x3)',
      '   #12: 6× Ingot 0 [demo:ingot/0] + 1× any stickWood (e.g. Stick) → 1× Hammer — needs a crafting table (3x3)',
    ])
    assert.equal(summary[4], '   … 10 more recipe(s) of this way are not shown')

    // Those containing "钢": two; with how many are carried
    const steel = (await s.run('find_recipes', { ...q(HAMMER), input: '钢' })).content.split('\n')
    assert.deepEqual(steel, [
      'Hammer [gregtech:gt.metatool.01/12] with an ingredient containing "钢": 2 recipe(s) (12 recipe(s) in 1 way(s) without the filters).',
      '有序合成: at a crafting table, the nearest 2 block(s) from here',
      '#15: 6× Ingot 3 [demo:ingot/3] (you carry 9) + 1× any stickWood (e.g. Stick [minecraft:stick]) (you carry 2) → 1× Hammer — needs a crafting table (3x3)',
      '#23: 6× Ingot 11 [demo:ingot/11] (you carry 0) + 1× any stickWood (e.g. Stick) (you carry 2) → 1× Hammer — needs a crafting table (3x3)',
      BY_NUMBER,
    ])
    // All of one way: 12 recipes, 10 per page; the one whose ingredients are carried comes first
    const page1 = (await s.run('find_recipes', { ...q(HAMMER), way: '有序合成' })).content.split('\n')
    assert.equal(page1[0], 'Hammer [gregtech:gt.metatool.01/12]: recipes 1–10 of 12 (page 1 of 2).')
    assert.equal(page1[1], '有序合成: at a crafting table, the nearest 2 block(s) from here')
    assert.deepEqual(page1.slice(2, 12).map((l) => l.split(':')[0]), ['#15', '#12', '#13', '#14', '#16', '#17', '#18', '#19', '#20', '#21'])
    const page2 = (await s.run('find_recipes', { ...q(HAMMER), page: 2 })).content.split('\n')
    assert.equal(page2[0], 'Hammer [gregtech:gt.metatool.01/12]: recipes 11–12 of 12 (page 2 of 2).')
    assert.deepEqual(page2.slice(2, 4).map((l) => l.split(':')[0]), ['#22', '#23'])
    assert.equal(await fails(s.run('find_recipes', { ...q(HAMMER), page: 3 })), 'There is no page 3: 12 recipe(s), 2 page(s).')
    // The recipe page's id or part of its name selects the way too
    assert.match((await s.run('find_recipes', { ...q(PLATE), way: 'gt.recipe.hammer' })).content, /^Steel Plate \[gregtech:gt\.metaitem\.01\/17305\] by "锻造锤": 1 recipe\(s\)/)
    assert.match((await s.run('find_recipes', { ...q(PLATE), way: '卷板' })).content, / by "卷板机": 1 recipe\(s\) \(5 recipe\(s\) in 5 way\(s\) without the filters\) \(1 exact duplicate/)
  })

  it("When the question is wrong it says so clearly: no such way (listing those there are), nothing left after filtering, the item doesn't exist, it has no recipe", async ({ s }) => {
    assert.equal(await fails(s.run('find_recipes', { ...q(PLATE), way: '车床' })), 'Steel Plate [gregtech:gt.metaitem.01/17305] is not made by any way matching "车床". Its ways: "卷板机" (1), "锻造锤" (1), "有序合成" (1), "合金炉" (1), "板材切割机" (1).')
    assert.equal((await s.run('find_recipes', { ...q(PLATE), input: '铜' })).content, 'No recipe for Steel Plate [gregtech:gt.metaitem.01/17305] with an ingredient containing "铜": 5 recipe(s) in 5 way(s) without the filters ("卷板机" (1), "锻造锤" (1), "有序合成" (1), "合金炉" (1), "板材切割机" (1)).')
    assert.equal(await fails(s.run('find_recipes', { query: 'gregtech:gt.metaitem.01/99999' })), 'No item gregtech:gt.metaitem.01/99999 is known. Get the exact id and meta with find_item (many GregTech items share one id and differ only in meta).')
    // The recipe book has no recipe for it: only that is stated (the book was exported from this client's NEI),
    // without vouching that "it can't be made"
    assert.equal((await s.run('find_recipes', { query: 'Backpack:tannedLeather' })).content, 'The recipe book has no recipe that makes Tanned Leather [Backpack:tannedLeather]. "uses": true shows what it is used for.')
  })
})

describe('find_recipes with "uses": what something is used for', () => {
  it('What this item can be made into: how many recipes by way of making, with a few products as examples; the individual recipes filtered by way and product', async ({ s }) => {
    assert.deepEqual((await s.run('find_recipes', { ...q(PLATE), uses: true })).content.split('\n'), [
      'Steel Plate [gregtech:gt.metaitem.01/17305] is an ingredient of 3 recipe(s), in 3 way(s) (the same recipe can be listed more than once in the book):',
      '- 无序合成: 1 recipe(s), e.g. makes Plate on a Stick',
      '- 组装机: 1 recipe(s), e.g. makes Solid Steel Machine Casing',
      '- 研磨机: 1 recipe(s), e.g. makes Steel Dust',
      'See the recipes with "way" (one of the names above), narrowed with "output" (a word of a product), "input" (a word of another ingredient) and "circuit" (the programmed circuit number), page by page.',
    ])
    // Steel ingot: machine recipes that name it and hand recipes that take "any ingotSteel" both count
    const ingot = (await s.run('find_recipes', { query: 'gregtech:gt.metaitem.01/11305', uses: true })).content
    assert.match(ingot, /^Steel Ingot \[gregtech:gt\.metaitem\.01\/11305\] is an ingredient of 5 recipe\(s\), in 4 way\(s\)/)
    assert.match(ingot, /\n- 有序合成: 1 recipe\(s\), e\.g\. makes Steel Plate\n/)
    // The dark steel ingot with the other id: the bending machine's recipe names EnderIO's, which counts as using it
    // too
    assert.match((await s.run('find_recipes', { query: 'gregtech:gt.metaitem.01/11364', uses: true })).content, /^Dark Steel Ingot \[gregtech:gt\.metaitem\.01\/11364\] is an ingredient of 1 recipe\(s\), in 1 way\(s\)[^\n]*\n- 卷板机: 1 recipe\(s\), e\.g\. makes Dark Steel Plate/)

    const casing = (await s.run('find_recipes', { ...q(PLATE), uses: true, output: '外壳' })).content.split('\n')
    assert.deepEqual(casing, [
      'Recipes that use Steel Plate [gregtech:gt.metaitem.01/17305] with a product containing "外壳": 1 recipe(s).',
      // Without a way given, each has the way it belongs to in front
      '[组装机] #25: 8× Steel Plate; needs programmed circuit 1 → 1× Solid Steel Machine Casing — LV (15 EU/t), 2.5 s',
    ])
    // Byproducts with a chance are written out
    assert.match((await s.run('find_recipes', { ...q(PLATE), uses: true, way: '研磨机' })).content, /#27: 1× Steel Plate → 1× Steel Dust, 1× Tiny Pile of Steel Dust \(10% chance\) — ULV \(2 EU\/t\), 5 s/)
    assert.equal((await s.run('find_recipes', { query: 'Backpack:backpack', uses: true })).content, 'Nothing in the recipe book uses Backpack [Backpack:backpack] as an ingredient.')
    assert.equal(await fails(s.run('find_recipes', { ...q(PLATE), uses: true, way: '高炉' })), 'Steel Plate [gregtech:gt.metaitem.01/17305] is not used by any way matching "高炉". Ways that use it: "无序合成" (1), "组装机" (1), "研磨机" (1).')
  })
})

describe('craft_item: crafting by hand from a recipe in the recipe book', () => {
  it('Shaped crafting: each ingredient goes into the slot the recipe book says, and slots with an ore name are left to the body to recognize (tools too); as many rounds as needed for the amount wanted', async ({ s }) => {
    // When it looked up how to make it, the crafting table nearby was at (8,64,-4); then it went elsewhere for the
    // materials, and when crafting another one is nearest
    s.game.handlers['world.find'] = () => ({ matches: [{ x: -503, y: 69, z: 105, id: 'TConstruct:CraftingStation', meta: 0, dist: 2 }], total: 2 })
    const shaft = { id: 'IC2:itemRecipePart', meta: 12 }
    const screw = { id: 'gregtech:gt.metaitem.01', meta: 27305 }
    const [answer] = await sends(s, ['craft_item', { recipe: 9 }, {
      ...CRAFT,
      // The 3×3 row by row: shaft screw shaft / screw gear screw / shaft screwdriver shaft
      grid: [shaft, screw, shaft, screw, { id: 'gregtech:gt.metaitem.02', meta: 31305 }, screw, shaft, { ore: 'craftingToolScrewdriver' }, shaft],
      gives: { id: 'adventurebackpack:backpackComponent', meta: 6, count: 1 },
      rounds: 1,
      // Without a crafting table given: the one nearest at the moment of crafting is used (looking for all four kinds
      // the body accepts), not the one seen earlier when looking up the recipe
      table: { x: -503, y: 69, z: 105 },
    }])
    assert.match(answer!, /^Task t1 \(craft\) started\./)
    assert.deepEqual(s.game.callsOf('world.find').at(-1), { x: 50, y: 64, z: 36, dim: 0, blocks: ['minecraft:crafting_table', 'TConstruct:CraftingStation', 'TConstruct:CraftingSlab', 'Natura:Natura.workbench'], radius: 48, limit: 1 })
    // For a queued one it isn't known where it will be when its turn comes: nothing is decided for it, and the body
    // finds the nearest itself then
    await s.run('craft_item', { recipe: 9, queue: true })
    assert.equal('table' in s.lastTask(), false)
    // No crafting table is found nearby: it starts all the same and the body looks for one (and says so when there is
    // none)
    s.game.handlers['world.find'] = () => ({ matches: [], total: 0 })
    await s.run('craft_item', { recipe: 9 })
    assert.equal('table' in s.lastTask(), false)
    // The hand recipe for steel plates takes only the left column; 3 of them are 3 rounds; with a crafting table
    // given
    const grid = [{ ore: 'craftingToolHardHammer' }, null, null, { ore: 'ingotSteel' }, null, null, { ore: 'ingotSteel' }, null, null]
    await sends(s, ['craft_item', { recipe: 3, count: 3, table: { x: 8, y: 64, z: -4 }, queue: true }, { ...CRAFT, grid, gives: { ...PLATE, count: 1 }, rounds: 3 }])
  })

  it('Shapeless crafting fills from the start; when a round gives 2 and 5 are wanted, 3 rounds are done; three or four ingredients are laid out as 2×2 (the body can do it in its own crafting grid, in agreement with what looking up the recipe says)', async ({ s }) => {
    await s.run('craft_item', { recipe: 10, count: 5 })
    assert.deepEqual(s.lastTask(), { type: 'craft', grid: [PLATE, { ore: 'stickWood' }, null, null, null, null, null, null, null], gives: { id: 'demo:plateOnAStick', meta: 0, count: 2 }, rounds: 3, dig: false })
    // Three dusts: the 2×2 in the upper left (two cells in the first row, one in the second) instead of three in a
    // row
    await s.run('craft_item', { recipe: 28 })
    assert.deepEqual(s.lastTask().grid, [{ id: 'gregtech:gt.metaitem.01', meta: 2365 }, { ore: 'dustCoal' }, null, { ore: 'dustObsidian' }, null, null, null, null, null])
  })

  it('Not a hand recipe, a wrong number, or too many wanted at once: no task is started and the reason is given', async ({ s }) => {
    const notHand = (n: number, page: string) => `Recipe #${n} is a "${page}" recipe, not hand crafting: run it on a machine with process_items.`
    for (const [input, why] of [
      [{ recipe: 0 }, notHand(0, '卷板机')],
      [{ recipe: 24 }, notHand(24, '烧制')],
      // The one the game marks as "for display in NEI" is a recipe as well: it is a machine recipe
      [{ recipe: 5 }, notHand(5, '板材切割机')],
      [{ recipe: 26 }, 'There is no recipe #26. Take the number from find_recipes (numbers change when the recipe book is re-exported).'],
      [{}, 'Give "recipe": the # number of a hand-crafting recipe from find_recipes.'],
      [{ recipe: 10, count: 200 }, '200 would take 100 rounds of this recipe (2 per round); one task does at most 64 rounds (128). Split it into several tasks.'],
    ] as const) {
      assert.equal(await fails(s.run('craft_item', input)), why)
    }
    assert.equal(s.game.callsOf('task.start').length, 0)
  })
})

describe("machines whose state the body can't read fully: recognized through the recipe book, and they can be tried", () => {
  it("find_machines also lists other mods' machines and furnaces: a recipe page lists it (as an item) as a machine that does such recipes, and in the world it is a container; chests don't count; it can be filtered by name", async ({ s }) => {
    s.game.handlers['world.containers'] = () => ({
      containers: [
        { x: 14, y: 64, z: -4, id: 'minecraft:furnace', name: 'Furnace', slots: 3, usedSlots: 0, items: [], attached: [{ x: 14, y: 65, z: -4, name: 'Hopper', kind: 'hopper' }] },
        { x: 12, y: 64, z: -4, id: 'minecraft:chest', name: 'Chest', slots: 27, usedSlots: 0, items: [] },
        // Machines the body knows are containers too: they are already in the part above and aren't listed again
        { x: 16, y: 64, z: -4, id: 'gregtech:gt.blockmachines', name: 'Basic Bending Machine', kind: 'machine', slots: 4, usedSlots: 0, items: [] },
      ],
      total: 3,
      offset: 0,
    })
    const lines = (await s.run('find_machines')).content.split('\n')
    assert.match(lines[0]!, /^3 GregTech machine\(s\) within 32 blocks of you, nearest first\./)
    assert.deepEqual(lines.slice(-2), [
      "1 other machine(s) within 32 blocks (other mods' machines, furnaces, recognised from the recipe book; their state cannot be read, process_items can try them):",
      '- (14,64,-4) "Furnace": runs "烧制" recipes; AUTOMATED: Hopper at (14,65,-4) feeds or drains it',
    ])
    // The same area is searched as for the machines the body knows
    assert.deepEqual(s.game.callsOf('world.containers').at(-1), { bot: 'Alu', radius: 32, limit: 100 })
    // Filtering by name: the body has none called that, and the one recognized by the recipe book does
    s.game.handlers['world.machines'] = () => ({ machines: [], total: 0 })
    const furnace = (await s.run('find_machines', { query: '烧制' })).content.split('\n')
    assert.match(furnace[0]!, /^No GregTech machine whose name or recipe type contains "烧制" within 32 blocks of you/)
    assert.equal(furnace.at(-1), '- (14,64,-4) "Furnace": runs "烧制" recipes; AUTOMATED: Hopper at (14,65,-4) feeds or drains it')
    assert.doesNotMatch((await s.run('find_machines', { query: 'Lathe' })).content, /other machine/)
  })

  it('Steam machines burn no power: 0 EU stored isn\'t "no power" and there is no voltage to compare; they count as able to do it, saying that the steam can\'t be read and that it has to be tried; the same for a formed multiblock without an energy hatch (a steam multiblock)', async ({ s }) => {
    const steamHammer = { x: 18, y: 64, z: -4, name: 'Steam Forge Hammer', id: 'gregtech:gt.blockmachines', meta: 112, recipes: 'Forge Hammer', recipeKey: 'gt.recipe.hammer', tier: 'ULV', inputSlots: 1, active: false, storedEU: 0, inputVoltage: 0, dist: 8 }
    s.game.handlers['world.machines'] = () => ({ machines: [steamHammer], total: 1 })
    const way = async (): Promise<string | undefined> => (await s.run('find_recipes', { ...q(PLATE), runnable: true })).content.split('\n').find((l) => / 锻造锤 — /.test(l))
    assert.match((await way())!, / on Steam Forge Hammer at \(18,64,-4\) ULV \(steam-powered: whether it has steam, and whether this recipe is within its pressure, cannot be read — try it\)$/)
    assert.match((await s.run('find_machines')).content, /\(18,64,-4\) "Steam Forge Hammer": runs "锻造锤" recipes, tier ULV, 1 input slot\(s\), steam-powered \(whether it has steam cannot be read\), idle/)
    // If the same hammer were electric (without Steam in its name): 0 EU means no power, and its way is not runnable
    s.game.handlers['world.machines'] = () => ({ machines: [{ ...steamHammer, name: 'Basic Forge Hammer', tier: 'LV' }], total: 1 })
    assert.equal(await way(), undefined)
    // A steam multiblock: formed, without an energy hatch (0 V): voltage isn't held against it
    s.game.handlers['world.machines'] = () => ({ machines: [{ x: 30, y: 64, z: 0, name: 'Steam Presser', id: 'gregtech:gt.blockmachines', meta: 31083, kind: 'multiblock', formed: true, recipes: 'Forge Hammer', recipeKey: 'gt.recipe.hammer', inputVoltage: 0, tier: 'ULV', active: false, inputBuses: [{ x: 31, y: 64, z: 0, name: 'Input Bus (Steam)', kind: 'input bus', slots: 4, usedSlots: 0 }], dist: 20 }], total: 1 })
    assert.match((await way())!, / on Steam Presser at \(30,64,0\) ULV \(steam-powered: /)
  })
})

describe('process_items: processing in a machine from a recipe in the recipe book', () => {
  it('Given the machine and the recipe number: ingredients are multiplied by the rounds, the programmed circuit is taken from the recipe and set separately (not put in as an item), and the expected products are told to the body too', async ({ s }) => {
    const made = { inputs: [{ id: 'gregtech:gt.metaitem.01', meta: 2364, count: 3 }], circuit: 11, expect: [{ id: 'EnderIO:itemAlloy', meta: 6, count: 3 }] }
    const [furnace] = await sends(s, ['process_items', { machine: { x: -5, y: 64, z: 9 }, recipe: 6, rounds: 3, collect: true, wait: 600 }, { ...PROCESS, ...made, collect: true, wait: 600 }])
    // The fluids a recipe needs aren't prepared for it: without cells carried it reminds how much is needed and that
    // it has to be in the machine already
    assert.match(furnace!, /^Task t1 \(process\) started\..* This recipe also takes 3000 mB 氧气 in all, from inside the machine \(its tank, or a multiblock's input hatch\)\. Its input hatches now hold 8000 mB 氧气\.$/)
    // Only 1 of what isn't consumed, like molds, is put in, not multiplied by rounds, and the body is told that it
    // stays in the machine (when a batch left after loading is done, its being left in the input slot doesn't count
    // as unfinished)
    assert.doesNotMatch((await s.run('process_items', { machine: { x: 1, y: 64, z: 1 }, recipe: 4, rounds: 5 })).content, /also needs/)
    assert.deepEqual(s.lastTask().inputs, [
      { id: 'gregtech:gt.metaitem.01', meta: 11305, count: 10 },
      { id: 'gregtech:gt.metaitem.01', meta: 32301, count: 1, stays: true },
    ])
    // This recipe needs no programmed circuit: the circuit is cleared to 0, so that one left in the machine doesn't
    // make the same materials match another recipe (feedback entry f5: circuit 1 left in an assembler made iron bars
    // out of iron rods + iron rings)
    assert.equal(s.lastTask().circuit, 0)
    // The mold is already in the machine (moldInside): without override it is refused because the mold in the input
    // slots is not this bot's; with override it isn't carried or put in, only what is consumed is
    const needsOverride = await s.run('process_items', { machine: { x: 1, y: 64, z: 1 }, recipe: 4, rounds: 5, moldInside: true })
    assert.equal(needsOverride.isError, true)
    assert.match(needsOverride.content, /override: true/)
    await s.run('process_items', { machine: { x: 1, y: 64, z: 1 }, recipe: 4, rounds: 5, moldInside: true, override: true })
    assert.deepEqual(s.lastTask().inputs, [{ ...INGOT, count: 10 }])
    assert.equal(s.lastTask().override, true)
    // Byproducts that come only by chance don't count as "has to be taken back"
    await s.run('process_items', { machine: { x: 1, y: 64, z: 1 }, recipe: 27 })
    assert.deepEqual(s.lastTask().expect, [{ id: 'gregtech:gt.metaitem.01', meta: 2305, count: 1 }])
  })

  it("Without collect (drop and go) the body is told which recipe and how many rounds this batch is and how many ticks a round takes by the recipe book; with inputs written by hand the number of rounds isn't certain and isn't included; with collect the body is told to wait and take the products, and for how long", async ({ s }) => {
    const machine = { x: 16, y: 64, z: -4 }
    const batch = { ...PROCESS, inputs: [{ ...INGOT, count: 5 }], circuit: 1, expect: [{ ...PLATE, count: 5 }] }
    const byHand = [{ ...INGOT, count: 7 }]
    // Written by hand, an input is the item's id with its meta
    const written = [{ id: `${INGOT.id}/${INGOT.meta}`, count: 7 }]
    await sends(
      s,
      // Bending machine #0: 56 ticks per round
      ['process_items', { machine, recipe: 0, rounds: 5 }, { ...batch, recipe: { ref: 0, rounds: 5, ticks: 56 } }],
      // With a recipe given and what to put in written out as well (7 ingots): the recipe can't say how many rounds
      // that is, so it isn't sent
      ['process_items', { machine, recipe: 0, inputs: written }, { ...batch, inputs: byHand, expect: [{ ...PLATE, count: 1 }] }],
      // Collecting, the batch is waited for, and for how long at most
      ['process_items', { machine, recipe: 0, rounds: 5, collect: true, wait: 90 }, { ...batch, collect: true, wait: 90 }],
    )
    // "wait" is the collecting path's: alone it starts nothing
    assert.match(await fails(s.run('process_items', { machine, recipe: 0, wait: 90 })), /"wait" is how long a batch is waited for, which is done with collect: true/)
  })

  it("The id the recipe names isn't carried but another id of the same thing is: the kind that is carried is put in", async () => {
    // The bending machine's recipe names EnderIO's dark steel ingot, and GregTech's is carried
    const s = setup({ inventory: [{ id: 'gregtech:gt.metaitem.01', meta: 11364, count: 4 }] })
    await s.run('process_items', { machine: { x: 16, y: 64, z: -4 }, recipe: 8, rounds: 4 })
    assert.deepEqual([s.lastTask().inputs, s.lastTask().circuit], [[{ id: 'gregtech:gt.metaitem.01', meta: 11364, count: 4 }], 1])
    // When neither is enough, go by what the recipe says (the task will report what is missing)
    await s.run('process_items', { machine: { x: 16, y: 64, z: -4 }, recipe: 8, rounds: 9 })
    assert.deepEqual(s.lastTask().inputs, [{ id: 'EnderIO:itemAlloy', meta: 6, count: 9 }])
  })

  it("What to put in can also be written by hand; a multiblock's fluid cells, a given bus and the expected products are passed on to the body as they are", async ({ s }) => {
    await sends(s, ['process_items', {
      machine: { x: -5, y: 64, z: 9 },
      inputs: [{ id: 'gregtech:gt.metaitem.01/2364', count: 2 }],
      circuit: 1,
      fluids: [{ id: 'IC2:itemCellEmpty/5', count: 2 }],
      expect: [{ id: 'EnderIO:itemAlloy/6', count: 2 }],
      bus: { x: -4, y: 64, z: 9 },
    }, {
      ...PROCESS,
      // The body gets each id and its meta apart
      inputs: [{ id: 'gregtech:gt.metaitem.01', meta: 2364, count: 2 }],
      fluids: [{ id: 'IC2:itemCellEmpty', meta: 5, count: 2 }],
      expect: [{ id: 'EnderIO:itemAlloy', meta: 6, count: 2 }],
    }])
    // With a recipe given, the circuit number can still be changed
    await s.run('process_items', { machine: { x: -5, y: 64, z: 9 }, recipe: 7, circuit: 2 })
    assert.equal(s.lastTask().circuit, 2)
    for (const [input, why] of [
      [{ machine: { x: 1, y: 1, z: 1 }, recipe: 3 }, 'Recipe #3 is a "有序合成" recipe, not a machine recipe: make it with craft_item.'],
      [{ machine: { x: 1, y: 1, z: 1 } }, 'Give "recipe" (the # number from find_recipes) or "inputs".'],
    ] as const) {
      assert.equal(await fails(s.run('process_items', input)), why)
    }
  })
})

describe('without a local recipe book', () => {
  it("Finding items and looking up recipes fall back to asking the server; crafting uses the recipes the server itself knows; looking up uses says that it can't be done", async () => {
    const tmp = tmpDir()
    const game = new FakeGame()
    game.handlers['item.search'] = () => ({ items: [{ id: 'minecraft:stick', meta: 0, name: 'Stick', recipes: { crafting: 1 } }] })
    game.refuse('recipe.find', 'not_found', 'no such item is known: mod:x/0; item.search finds ids')
    const ctx: ToolContext = toolContext(game, tmp.dir)
    const run = (name: string, input: unknown): Promise<ToolResult> => runTool(ALL_TOOLS, ctx, name, input)
    assert.match((await run('find_item', { query: 'stick' })).content, /minecraft:stick "Stick"/)
    assert.deepEqual(game.callsOf('item.search'), [{ query: 'stick' }])
    assert.match((await run('find_recipes', { query: 'mod:x' })).content, /^No item mod:x is known on this server\. Use find_item/)
    for (const input of [{ query: 'mod:x', uses: true }, { query: 'steel plate' }]) assert.equal(await fails(run('find_recipes', input)), 'There is no recipe book on this brain: only how an item is made can be asked, by its id ("query": id/meta), from the game server.')
    assert.deepEqual(game.callsOf('recipe.find'), [{ id: 'mod:x', bot: 'Alu' }])
    await run('craft_item', { id: 'minecraft:stick', count: 4, recipe: 0 })
    assert.deepEqual(game.tasks.at(-1), { type: 'craft', id: 'minecraft:stick', meta: 0, count: 4, recipe: 0, dig: false })
    assert.equal((await run('craft_item', { recipe: 3 })).isError, true)
    assert.equal((await run('process_items', { machine: { x: 1, y: 1, z: 1 }, recipe: 3 })).content, 'There is no recipe book on this brain: give "inputs" (and "circuit") yourself.')
  })
})
