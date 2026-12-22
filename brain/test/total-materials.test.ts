// total_materials: for making something, what the whole tree needs and what to do first: recipes chosen by the base
// methods, stock subtracted first, and what was never decided laid out without choosing for the model.
// The entry point is the tool the model uses (a library function, called in a program or directly by name); the
// recipe book is fixture-plan.ts's small sample, and the base is its fake base:
// a bending machine, an extruder, a mixer, a macerator, a blast furnace, a crafting station, a compressed chest as
// the main storage, and a chest next to it with a hopper attached.
// The expected numbers were all worked out by hand from the recipes: a blade takes 4 shafts, a shaft 9 steel ingots;
// the die (shaft) 4 dark steel plates; the mixer gives 3 dark steel dust per round; …
// Walking the tree and the arithmetic themselves (loops, rounding up, what isn't consumed counting only once) are in
// material-tree.test.ts; the steps for chisel and fluids are in the chisel and fluids-covers suites.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { loadPackData } from '../src/packdata/index.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { MethodStore } from '../src/store/methods.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { LINE_TOOLS, runTool } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/types.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { BENDER, MACERATOR, MIXER, P, R, RECIPES, chest, furnace, inside, installBase, stack, writePlanFixture } from './fixture-plan.ts'
import type { Box } from './fixture-plan.ts'
import { tmpDir } from './helpers.ts'

const DAY = '2027-01-15'
/**
 * Main storage: 20 steel ingots, 3 steel screws, a hammer, a die (rod). The chest next to it has a hopper attached
 * and 64 steel ingots inside (the owner's automation: not counted).
 * The bending machine's slots still have 50 steel ingots (materials being processed: not stock).
 */
const STORE: Box[] = [
  chest([stack(P.steelIngot, 20), stack(P.steelScrew, 3), stack(P.hammer, 1), stack(P.rodShape, 1)]),
  { x: 14, y: 64, z: -4, name: 'Chest', attached: [{ x: 14, y: 65, z: -4, name: 'Hopper', kind: 'hopper' }], items: [stack(P.steelIngot, 64)] },
  inside(BENDER, [stack(P.steelIngot, 50)]),
]
const UNDECIDED_HEAD =
  'NOT DECIDED, {n} (each has more than one recipe and nothing says which: no recipe named, no base method for it or its kind of part, no way of the base\'s order makes it). Nothing below them is expanded. To decide one: set_base_method (it is then followed every time), or name a recipe # in "recipes" for this once; then run this again.'
const LOOKED = 'Storage was looked into (3 container(s); what you carry counts too): what is there is used first, only what is short is expanded. Things inside machines do not count.'
const TABLE = 'CAN CRAFT NOW (needs a crafting table, the nearest 2 block(s) from here; craft_item walks to the nearest one by itself); uses hand tools (may wear out or be consumed)'
const AUTOMATED = "In containers with pipes or hoppers attached (your owner's automation: not counted, not used): 64× Steel Ingot [gregtech:gt.metaitem.01/11305] ((14,64,-4), Hopper)"
const SCREWDRIVER = 'any craftingToolScrewdriver (e.g. Screwdriver [gregtech:gt.metatool.01/22])'

function setup(t: { onTestFinished(fn: () => void): void }, init: Parameters<typeof installBase>[1] = {}) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  writePlanFixture(tmp.dir)
  let packdata = loadPackData(tmp.dir)
  t.onTestFinished(() => packdata.recipes?.close())
  useLocalNames(packdata.items)
  t.onTestFinished(() => useLocalNames(undefined))
  const game = new FakeGame()
  const world = installBase(game, { boxes: STORE, ...init })
  const methods = new MethodStore(tmp.dir)
  let cap = 20_000
  const ctx = (): ToolContext => ({
    botName: 'Alu',
    line: 'work',
    bridge: new BridgeApi(game),
    memory: new MemoryStore(tmp.dir, () => 300),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, `${tmp.dir}/manuals`),
    packdata,
    methods,
    reminders: { add: (dueAt) => ({ id: 'r1', dueAt }) },
    hooks: {},
    now: () => 1_800_000_000_000,
    maxResultChars: () => cap,
  })
  const run = async (name: string, input: unknown) => {
    const res = await runTool(LINE_TOOLS.work, ctx(), name, input)
    return { ok: res.isError !== true, text: res.content, lines: res.content.split('\n'), data: res.data as any }
  }
  const total = (input: Record<string, unknown>) => run('total_materials', input)
  /**
   * Three things the owner taught: plates go by the bending machine (from ingots), the die (shaft) uses the recipe
   * with dark steel plates, and without a more specific rule the blast furnace and mixer come first; also that the
   * bending machine is only for pressing plates.
   */
  const teach = async () => {
    await run('set_base_method', { part: 'plate', way: '卷板机', from: 'ingot', by: 'owner', why: 'one ingot per plate' })
    await run('set_base_method', { ...P.shaftShape, recipe: R.shaftShape, by: 'self', why: 'the one for dark steel plates' })
    await run('set_base_method', { order: ['工业高炉', '搅拌机'], by: 'owner' })
    await run('set_base_method', { machine: { x: BENDER.x, y: BENDER.y, z: BENDER.z }, does: 'only presses plates', feed: { x: 16, y: 65, z: -8 }, collect: { x: 17, y: 64, z: -8 }, keep: 'leave the circuit alone', by: 'owner' })
  }
  /** Changes to a recipe book that was exported again. */
  const reexport = (recipes: Record<string, unknown>[]) => {
    fs.writeFileSync(path.join(tmp.dir, 'recipes.jsonl'), `${recipes.map((r) => JSON.stringify(r)).join('\n')}\n`)
    packdata.recipes?.close()
    packdata = loadPackData(tmp.dir)
  }
  return { game, world, run, total, teach, reexport, limit: (chars: number) => (cap = chars) }
}

describe("total_materials: expanding the whole tree by the base's methods", () => {
  it('The base\'s methods are still empty and "what does making a copter blade need" is asked without recipe numbers: what has a single recipe follows it, what has a choice isn\'t expanded and its ways are laid out; the stock is used first, and what is in chests with a hopper attached is counted separately and not included', async (t) => {
    const s = setup(t)
    const res = await s.total({ ...P.blades })
    assert.deepEqual(res.lines, [
      "For 1× Copter Blades [adventurebackpack:backpackComponent/6]: 2 thing(s) to make in 2 wave(s) (2 with only one recipe); 2 thing(s) NOT DECIDED — the tree stops at them. This adds up amounts by the base's methods (0 entries); it chooses no recipe.",
      LOOKED,
      UNDECIDED_HEAD.replace('{n}', '2'),
      // 4 shafts take 36 steel ingots, storage has 20, 16 are missing; steel ingots can be made in two ways (the page
      // that recycles gears doesn't count)
      '1. 16× Steel Ingot [gregtech:gt.metaitem.01/11305] (need 36, 20 in storage; 64 more in automated containers, not counted)',
      `   - 工业高炉 #${R.smeltSteel}: 1× Steel Dust + circuit 1 → 1× Steel Ingot — CAN RUN NOW on Electric Blast Furnace at (-5,64,9) HV`,
      `   - 烧制 #${R.furnaceSteel}: 1× Steel Dust → 1× Steel Ingot — no such machine within 112 blocks`,
      // The die just stays in the extruder: 1 is needed; it has two recipes (dark steel plates, titanium plates)
      '2. 1× Extruder Shape (Shaft) [miscutils:MU-metaitem.01/32040] (need 1, none in storage) — not used up, one is enough',
      `   - 有序合成 #${R.shaftShape}: 4× Dark Steel Plate + 1× Extruder Shape (Rod) + any craftingToolHardHammer (e.g. Hammer) (not used up) → 1× Extruder Shape (Shaft) (+1 more of this way) — ${TABLE}`,
      'Raw materials still missing after storage (1):',
      '- nothing in the recipe book makes it (1): 1× Steel Gear [gregtech:gt.metaitem.02/31305] (need 1, none in storage)',
      'Missing capability:',
      `- needed at hand but not used up, one of each, none in storage: ${SCREWDRIVER}`,
      'Used from storage (2): 3× Steel Screw [gregtech:gt.metaitem.01/27305] (there are 3 at (12,64,-4)); 20× Steel Ingot [gregtech:gt.metaitem.01/11305] (there are 20 at (12,64,-4))',
      AUTOMATED,
      'Jobs, 2, by when they can start and by way:',
      'Wave 1 — these take only raw materials and what is in storage:',
      '- 压模机 (1 job(s)) — CAN RUN NOW on Advanced Extruder at (18,64,-8) MV',
      `  - #${R.shaft} × 4 → 4× Shaft (Refined Iron) [IC2:itemRecipePart/12] [only recipe] — takes NOT DECIDED: Steel Ingot, Extruder Shape (Shaft)`,
      'Wave 2 — these take things made in wave 1 (or earlier):',
      `- 有序合成 (1 job(s)) — ${TABLE}`,
      `  - #${R.blades} × 1 → 1× Copter Blades [adventurebackpack:backpackComponent/6] [only recipe]`,
    ])
    // Programs get the same facts: everything undecided comes with its ways of making, everything missing with how
    // many are in stock
    assert.deepEqual(res.data.summary, { toMake: 2, waves: 2, byMethods: 0, named: 0, onlyRecipe: 2, undecided: 2, missing: 1, stock: 'used' })
    assert.deepEqual(
      res.data.undecided.map((u: any) => [u.name, u.count, u.needed, u.inStorage, u.automated ?? 0, u.ways.map((w: any) => [w.way, w.recipe])]),
      [
        ['Steel Ingot', 16, 36, 20, 64, [['工业高炉', R.smeltSteel], ['烧制', R.furnaceSteel]]],
        ['Extruder Shape (Shaft)', 1, 1, 0, 0, [['有序合成', R.shaftShape]]],
      ],
    )
    assert.deepEqual(res.data.missing, [{ id: 'gregtech:gt.metaitem.02', meta: 31305, name: 'Steel Gear', count: 1, needed: 1, why: 'none', inStorage: 0 }])
  })

  it('total_materials: two ender chests share an inventory, and the body reports the one without a hopper while the other has one: all of it counts as automated', async (t) => {
    const ender = { id: 'EnderStorage:enderChest', name: 'Ender Chest', shared: 'ender:global/7' }
    const hopper = [{ x: 14, y: 65, z: -4, name: 'Hopper', kind: 'hopper' }]
    const s = setup(t, {
      boxes: [chest([stack(P.steelIngot, 20)], { ...ender, x: 12 }), chest([stack(P.steelIngot, 20)], { ...ender, x: 14, attached: hopper })],
    })
    const res = await s.total({ ...P.steelIngot, count: 5 })
    assert.equal(res.ok, true)
    // The hopper is attached to another ender chest: these 20 steel ingots are part of the automation and don't count
    // as stock
    assert.match(res.text, /none in storage; 20 more in automated containers, not counted/)
    assert.doesNotMatch(res.text, /20 in storage/)
  })

  it("total_materials: a chest a network read in another dimension isn't the one with a hopper at the same position here: its steel ingots count as stock", async (t) => {
    const hopper = [{ x: 13, y: 64, z: -4, name: 'Hopper', kind: 'hopper' }]
    const s = setup(t, {
      boxes: [chest([stack(P.steelIngot, 20)], { x: 12, attached: hopper }), chest([stack(P.steelIngot, 30)], { x: 12, dim: -1 })],
    })
    const res = await s.total({ ...P.steelIngot, count: 5 })
    assert.equal(res.ok, true)
    // The 30 in the nether are stock; only the 20 with the hopper here count as part of the automation
    assert.match(res.text, /need 5, 30 in storage; 20 more in automated containers, not counted/)
  })

  it('With automated: true the steel ingots in the chest with a hopper count as stock too, and when they are enough none have to be made; where it was used it says what is attached to it', async (t) => {
    const s = setup(t)
    const res = await s.total({ ...P.blades, automated: true })
    assert.deepEqual(
      res.data.undecided.map((u: any) => u.name),
      ['Extruder Shape (Shaft)'],
    )
    const used = res.lines.find((l: string) => l.startsWith('Used from storage'))
    assert.match(used ?? '', /36× Steel Ingot \[gregtech:gt\.metaitem\.01\/11305\] \(there are 64 at \(\S+\) \(AUTOMATED: [^)]+\), 20 at \(12,64,-4\)\)/)
    assert.equal(res.lines.includes(AUTOMATED), false)
  })

  it("Making 3 blades after the owner taught a few entries: everything goes to the end by the base's methods, and each step says which entry decided it; jobs are in batches by order and grouped by way, and machines with a recorded purpose come with where their materials go in and products come out; only the part the stock lacks is worked out further", async (t) => {
    const s = setup(t)
    await s.teach()
    const res = await s.total({ ...P.blades, count: 3 })
    assert.deepEqual(res.lines, [
      "For 3× Copter Blades [adventurebackpack:backpackComponent/6]: 7 thing(s) to make in 6 wave(s) (5 by the base's methods, 2 with only one recipe); 1 thing(s) NOT DECIDED — the tree stops at them. This adds up amounts by the base's methods (4 entries); it chooses no recipe.",
      LOOKED,
      UNDECIDED_HEAD.replace('{n}', '1'),
      // 12 shafts take 108 steel ingots, storage has 20, and the missing 88 go by the blast furnace according to the
      // general order, which takes 88 steel dust; how steel dust is made was never decided
      '1. 88× Steel Dust [gregtech:gt.metaitem.01/2305] (need 88, none in storage)',
      `   - 研磨机 #${R.grindIngot}: 1× Steel Ingot → 1× Steel Dust (+1 more of this way) — CAN RUN NOW on Basic Macerator at (22,64,-8) LV`,
      'Raw materials still missing after storage (5):',
      '- nothing in the recipe book makes it (5): 6× Steel Screw [gregtech:gt.metaitem.01/27305] (need 9, 3 in storage), 3× Steel Gear [gregtech:gt.metaitem.02/31305] (need 3, none in storage), 2× Magnetic Steel Dust [gregtech:gt.metaitem.01/2365] (need 2, none in storage), 2× Coal Dust [gregtech:gt.metaitem.01/2535] (need 2, none in storage), 2× Obsidian Dust [gregtech:gt.metaitem.01/2804] (need 2, none in storage)',
      'Missing capability:',
      `- needed at hand but not used up, one of each, none in storage: ${SCREWDRIVER}`,
      // Storage has the die (rod) and the hammer: they are what is used for making the die (shaft)
      'Used from storage (4): 3× Steel Screw [gregtech:gt.metaitem.01/27305] (there are 3 at (12,64,-4)); 1× Extruder Shape (Rod) [gregtech:gt.metaitem.01/32351] (there are 1 at (12,64,-4)); 1× any craftingToolHardHammer (e.g. Hammer [gregtech:gt.metatool.01/12]) (there are 1 at (12,64,-4)); 20× Steel Ingot [gregtech:gt.metaitem.01/11305] (there are 20 at (12,64,-4))',
      AUTOMATED,
      'Jobs, 7, by when they can start and by way:',
      'Wave 1 — these take only raw materials and what is in storage:',
      '- 工业高炉 (1 job(s)) — CAN RUN NOW on Electric Blast Furnace at (-5,64,9) HV',
      `  - #${R.smeltSteel} × 88 → 88× Steel Ingot [gregtech:gt.metaitem.01/11305]; 20 more come from storage [base order: 工业高炉] — takes NOT DECIDED: Steel Dust`,
      '- 搅拌机 (1 job(s)) — CAN RUN NOW on Basic Mixer at (20,64,-8) LV',
      // 4 dark steel dust at 3 per mixer round: 2 rounds, 2 extra
      `  - #${R.mixDark} × 2 → 6× Dark Steel Dust [gregtech:gt.metaitem.01/2364]; 2 left over [base order: 搅拌机]`,
      'Wave 2 — these take things made in wave 1 (or earlier):',
      '- 工业高炉 (1 job(s)) — CAN RUN NOW on Electric Blast Furnace at (-5,64,9) HV',
      `  - #${R.smeltDark} × 4 → 4× Dark Steel [EnderIO:itemAlloy/6] [base order: 工业高炉]`,
      'Wave 3 — these take things made in wave 2 (or earlier):',
      '- 卷板机 (1 job(s)) — CAN RUN NOW on Basic Bending Machine at (16,64,-8) LV',
      `  Basic Bending Machine at (16,64,-8) LV — base's methods: only presses plates; feed: (16,65,-8); collect: (17,64,-8); do not touch: leave the circuit alone (your owner, ${DAY})`,
      `  - #${R.bendDark} × 4 → 4× Dark Steel Plate [gregtech:gt.metaitem.01/17364] [base method part:plate]`,
      'Wave 4 — these take things made in wave 3 (or earlier):',
      `- 有序合成 (1 job(s)) — ${TABLE}`,
      // Only 1 die is needed however many shafts are made
      `  - #${R.shaftShape} × 1 → 1× Extruder Shape (Shaft) [miscutils:MU-metaitem.01/32040] [base method for it (you)]`,
      'Wave 5 — these take things made in wave 4 (or earlier):',
      '- 压模机 (1 job(s)) — CAN RUN NOW on Advanced Extruder at (18,64,-8) MV',
      `  - #${R.shaft} × 12 → 12× Shaft (Refined Iron) [IC2:itemRecipePart/12] [only recipe]`,
      'Wave 6 — these take things made in wave 5 (or earlier):',
      `- 有序合成 (1 job(s)) — ${TABLE}`,
      `  - #${R.blades} × 3 → 3× Copter Blades [adventurebackpack:backpackComponent/6] [only recipe]`,
    ])
    assert.deepEqual(
      res.data.jobs.map((j: any) => [j.wave, j.way, j.recipe, j.rounds, j.rule, j.method ?? '']),
      [
        [1, '工业高炉', R.smeltSteel, 88, 'order', 'order'],
        [1, '搅拌机', R.mixDark, 2, 'order', 'order'],
        [2, '工业高炉', R.smeltDark, 4, 'order', 'order'],
        [3, '卷板机', R.bendDark, 4, 'part', 'part:plate'],
        [4, '有序合成', R.shaftShape, 1, 'thing', 'thing:miscutils:MU-metaitem.01/32040'],
        [5, '压模机', R.shaft, 12, 'only', ''],
        [6, '有序合成', R.blades, 3, 'only', ''],
      ],
    )
  })

  it("Recipes named this time come before the base's methods; stock: false counts from nothing (what is in storage isn't deducted either, and tools not at hand become something to decide too)", async (t) => {
    const s = setup(t)
    await s.teach()
    // Steel ingots name the furnace recipe, dark steel ingots the one with oxygen, dark steel dust mixing by hand (2
    // per round)
    const named = await s.total({ ...P.blades, count: 3, recipes: [R.furnaceSteel, R.smeltDarkOxygen, R.handMixDark] })
    assert.match(named.lines[0]!, /7 thing\(s\) to make in 6 wave\(s\) \(2 by the base's methods, 3 named by you, 2 with only one recipe\); 1 thing\(s\) NOT DECIDED/)
    const job = (res: Awaited<ReturnType<typeof s.total>>, recipe: number) => res.lines.find((line) => line.startsWith(`  - #${recipe} `))
    assert.equal(job(named, R.furnaceSteel), `  - #${R.furnaceSteel} × 88 → 88× Steel Ingot [gregtech:gt.metaitem.01/11305]; 20 more come from storage [named by you] — takes NOT DECIDED: Steel Dust`)
    assert.equal(job(named, R.handMixDark), `  - #${R.handMixDark} × 2 → 4× Dark Steel Dust [gregtech:gt.metaitem.01/2364] [named by you]`)
    assert.equal(job(named, R.smeltDarkOxygen), `  - #${R.smeltDarkOxygen} × 4 → 4× Dark Steel [EnderIO:itemAlloy/6] [named by you]`)
    // What isn't named still goes by the base methods
    assert.equal(job(named, R.bendDark), `  - #${R.bendDark} × 4 → 4× Dark Steel Plate [gregtech:gt.metaitem.01/17364] [base method part:plate]`)
    // The fluid a named recipe needs and a way for which the base has no machine are both under the missing abilities
    assert.deepEqual(named.lines.slice(named.lines.indexOf('Missing capability:') + 1, named.lines.indexOf('Missing capability:') + 3), [
      `- 烧制, 1 of its 1 job(s) (#${R.furnaceSteel}): no such machine within 112 blocks`,
      "- fluids to supply (a fluid is made only by a recipe you name or one the base's methods record for it): 4000 mB 氧 [fluid oxygen] (no machine tank here holds any that can be read)",
    ])

    const zero = await s.total({ ...P.blades, count: 3, stock: false })
    assert.equal(zero.lines[1], 'Storage was not looked into (stock: false): everything is counted from nothing.')
    // All 108 steel ingots have to be smelted; storage has a hammer, but it isn't looked at this time: with twelve
    // recipes the hammer is undecided
    assert.deepEqual(zero.lines.slice(3, 7), [
      '1. 108× Steel Dust [gregtech:gt.metaitem.01/2305]',
      `   - 研磨机 #${R.grindIngot}: 1× Steel Ingot → 1× Steel Dust (+1 more of this way) — CAN RUN NOW on Basic Macerator at (22,64,-8) LV`,
      '2. 1× any craftingToolHardHammer (e.g. Hammer [gregtech:gt.metatool.01/12]) — not used up, one is enough',
      `   - 有序合成 #${R.hammer(0)}: 6× Ingot 0 + 1× any stickWood (e.g. Stick) → 1× Hammer (+11 more of this way) — CAN CRAFT NOW (needs a crafting table, the nearest 2 block(s) from here; craft_item walks to the nearest one by itself)`,
    ])
    assert.equal(zero.lines[8], '- nothing in the recipe book makes it (6): 9× Steel Screw [gregtech:gt.metaitem.01/27305], 3× Steel Gear [gregtech:gt.metaitem.02/31305], 1× Extruder Shape (Rod) [gregtech:gt.metaitem.01/32351], 2× Magnetic Steel Dust [gregtech:gt.metaitem.01/2365], 2× Coal Dust [gregtech:gt.metaitem.01/2535], 2× Obsidian Dust [gregtech:gt.metaitem.01/2804]')
    assert.equal(zero.text.includes('Used from storage'), false)
    assert.equal(job(zero, R.smeltSteel), `  - #${R.smeltSteel} × 108 → 108× Steel Ingot [gregtech:gt.metaitem.01/11305] [base order: 工业高炉] — takes NOT DECIDED: Steel Dust`)
  })

  it("Missing capabilities are listed truthfully: a way used for which the base has no machine, a machine whose heat isn't enough, and for a fluid that is needed, which tank holds how much now", async (t) => {
    // The extruder is gone; the blast furnace's heat is only 1900 K, and its input hatch has 8000 mB of oxygen
    const s = setup(t, { machines: [BENDER, MIXER, MACERATOR, furnace({ heat: 1900, oxygen: 8000 })] })
    await s.teach()
    const lacking = (res: Awaited<ReturnType<typeof s.total>>) => res.lines.slice(res.lines.indexOf('Missing capability:') + 1, res.lines.findIndex((line) => line.startsWith('Used from storage')))
    // Dark steel ingots go by the blast furnace according to the general order: the first in the list needs 2200 K
    assert.deepEqual(lacking(await s.total({ ...P.blades, count: 3 })), [
      `- 工业高炉, 1 of its 2 job(s) (#${R.smeltDark}): machine here but not usable now: Electric Blast Furnace at (-5,64,9) HV: the recipe needs 2200 K, its coils reach 1900 K`,
      `- 压模机, 1 of its 1 job(s) (#${R.shaft}): no such machine within 112 blocks`,
      `- needed at hand but not used up, one of each, none in storage: ${SCREWDRIVER}`,
    ])
    // Naming the one with oxygen (1800 K): the blast furnace can do it with 4000 mB of oxygen, and the hatch has 8000
    // now
    const oxygen = await s.total({ ...P.blades, count: 3, recipes: [R.smeltDarkOxygen] })
    assert.deepEqual(lacking(oxygen), [
      `- 压模机, 1 of its 1 job(s) (#${R.shaft}): no such machine within 112 blocks`,
      "- fluids to supply (a fluid is made only by a recipe you name or one the base's methods record for it): 4000 mB 氧 [fluid oxygen] (tanks here hold 8000 mB in Electric Blast Furnace at (-5,64,9) HV)",
      `- needed at hand but not used up, one of each, none in storage: ${SCREWDRIVER}`,
    ])
    // That group in the list of jobs states the same fact
    assert.ok(oxygen.lines.includes('- 压模机 (1 job(s)) — no such machine within 112 blocks'))
  })

  it('a fluid slot that takes any of several: all of them with their amounts and what the tanks hold, nothing chosen', async (t) => {
    const s = setup(t, { machines: [BENDER, MIXER, MACERATOR, furnace({ heat: 2700, oxygen: 8000 })] })
    await s.teach()
    const alt = [{ f: 'argon', name: '氩', mb: 500 }, { f: 'oxygen', name: '氧', mb: 1000 }]
    s.reexport(RECIPES.map((r, n) => (n === R.smeltDarkOxygen ? { ...r, fin: [{ ...alt[0]!, alt }] } : r)) as Record<string, unknown>[])
    const res = await s.total({ ...P.blades, count: 3, recipes: [R.smeltDarkOxygen] })
    assert.ok(res.lines.includes("- fluids to supply (a fluid is made only by a recipe you name or one the base's methods record for it): any one of: 2000 mB 氩 [fluid argon] or 4000 mB 氧 [fluid oxygen] (tanks here hold 8000 mB 氧 in Electric Blast Furnace at (-5,64,9) HV)"), res.text)
    assert.deepEqual(res.data.fluids, [{ fluid: 'argon', name: '氩', mb: 2000, alt: [{ fluid: 'argon', name: '氩', mb: 2000 }, { fluid: 'oxygen', name: '氧', mb: 4000 }] }])
  })

  it('How an entry for a kind of part matches a thing: with "from which material" it picks that recipe (not the first one listed for the way); an entry limited to a material comes first; what is carried counts as stock too', async (t) => {
    // Carrying 1 steel gear and 2 steel screws
    const s = setup(t, { inventory: [stack(P.steelGear, 1), stack(P.steelScrew, 2)] })
    // One exported again: another recipe at the very front, in which the bending machine presses steel plates from
    // steel dust (#0), and all old numbers are one higher
    s.reexport([{ h: 'gt.recipe.metalbender', in: [{ ...P.steelDust, n: 1 }, { id: 'gregtech:gt.integrated_circuit', meta: 2, n: 0 }], out: [{ ...P.steelPlate, n: 1 }], eut: 24, ticks: 56 }, ...RECIPES])
    const plateJob = async () => (await s.total({ ...P.steelPlate, count: 2 })).lines.at(-1)
    // Only "plates go by the bending machine": the first in the list for the bending machine is used (the one with
    // dust)
    await s.run('set_base_method', { part: 'plate', way: '卷板机', by: 'owner' })
    assert.equal(await plateJob(), '  - #0 × 2 → 2× Steel Plate [gregtech:gt.metaitem.01/17305] [base method part:plate] — takes NOT DECIDED: Steel Dust')
    // With "from ingots": the one with steel ingots
    await s.run('set_base_method', { part: 'plate', way: '卷板机', from: 'ingot', by: 'owner', why: 'one ingot per plate' })
    assert.equal(await plateJob(), `  - #${R.bendSteel + 1} × 2 → 2× Steel Plate [gregtech:gt.metaitem.01/17305] [base method part:plate]`)
    // Another entry only for steel: steel plates go by hand according to it, and dark steel plates still by "plates
    // go by the bending machine"
    await s.run('set_base_method', { part: 'plate', material: 'Steel', way: '有序合成', by: 'self', why: 'the bending machine is taken' })
    assert.equal(await plateJob(), `  - #${R.hammerSteel + 1} × 2 → 2× Steel Plate [gregtech:gt.metaitem.01/17305] [base method part:plate:Steel]`)
    await s.run('set_base_method', { order: ['工业高炉', '搅拌机'], by: 'owner' })
    const blades = await s.total({ ...P.blades, recipes: [R.shaftShape + 1] })
    assert.ok(blades.lines.includes(`  - #${R.bendDark + 1} × 4 → 4× Dark Steel Plate [gregtech:gt.metaitem.01/17364] [base method part:plate]`), blades.text)
    // The 1 gear carried is enough; 3 screws are needed: 3 in storage plus 2 carried, and none is missing
    assert.equal(blades.lines.find((line) => line.startsWith('- nothing in the recipe book makes it')), '- nothing in the recipe book makes it (3): 2× Magnetic Steel Dust [gregtech:gt.metaitem.01/2365] (need 2, none in storage), 2× Coal Dust [gregtech:gt.metaitem.01/2535] (need 2, none in storage), 2× Obsidian Dust [gregtech:gt.metaitem.01/2804] (need 2, none in storage)')
    assert.match(blades.text, /1× Steel Gear \[gregtech:gt\.metaitem\.02\/31305\] \(there are 1 on you\)/)
    assert.match(blades.text, /3× Steel Screw \[gregtech:gt\.metaitem\.01\/27305\] \(there are 2 on you, 3 at \(12,64,-4\)\)/)
  })

  it('"Taken ready-made": counting a whole line from nothing stops at ingots; steel ingots and dark steel ingots aren\'t made and are recorded as needed ready-made, saying by which entry (a specific ore name comes before a prefix); when the target itself is an ingot it is still worked out', async (t) => {
    const s = setup(t)
    await s.teach()
    await s.run('set_base_method', { ready: 'ingot', by: 'owner', why: 'counting from nothing, stop at ingots' })
    await s.run('set_base_method', { ready: 'ingotSteel', by: 'owner' })
    const res = await s.total({ ...P.blades, count: 3, stock: false })
    // Nothing below dark steel ingots (dark steel dust, the mixer step) or below steel ingots (steel dust, the blast
    // furnace step) is made: only plates, the die, shafts and blades are left to make
    assert.match(res.lines[0]!, /^For 3× Copter Blades \[adventurebackpack:backpackComponent\/6\]: 4 thing\(s\) to make in 4 wave\(s\)/)
    assert.deepEqual(res.lines.slice(res.lines.indexOf('Raw materials needed (5):'), res.lines.indexOf('Raw materials needed (5):') + 3), [
      'Raw materials needed (5):',
      "- taken ready-made, by the base's methods (2): 108× Steel Ingot [gregtech:gt.metaitem.01/11305] [ready:ingotSteel], 4× Dark Steel [EnderIO:itemAlloy/6] [ready:ingot]",
      '- nothing in the recipe book makes it (3): 9× Steel Screw [gregtech:gt.metaitem.01/27305], 3× Steel Gear [gregtech:gt.metaitem.02/31305], 1× Extruder Shape (Rod) [gregtech:gt.metaitem.01/32351]',
    ])
    assert.deepEqual(res.data.missing.filter((m: any) => m.why === 'ready').map((m: any) => [m.name, m.count]), [['Steel Ingot', 108], ['Dark Steel', 4]])
    assert.equal(res.text.includes('#' + R.mixDark + ' '), false)
    // Asked for steel ingots themselves: goes on as usual (by the blast furnace according to the general order, with
    // steel dust undecided)
    const ingot = await s.total({ ...P.steelIngot, count: 5, stock: false })
    assert.match(ingot.lines[0]!, /: 1 thing\(s\) to make in 1 wave\(s\) \(1 by the base's methods\); 1 thing\(s\) NOT DECIDED/)
    assert.equal(ingot.lines.at(-1), `  - #${R.smeltSteel} × 5 → 5× Steel Ingot [gregtech:gt.metaitem.01/11305] [base order: 工业高炉] — takes NOT DECIDED: Steel Dust`)
  })

  it('"Which way when two use the same ingredients": dark steel dust by hand and in the mixer use the same ingredients (one each of three dusts, giving 3), so with "shapeless crafting over the mixer, only when the hand recipe needs no tools" recorded it goes by hand and says that this entry decided it; when the hand recipe needs a tool or the ingredients differ the entry has no effect, and the general order comes next', async (t) => {
    const s = setup(t)
    const dusts = [{ ...P.magneticDust, n: 1 }, { ore: 'dustCoal', n: 1, any: [[P.coalDust.id, P.coalDust.meta]], more: 0 }, { ore: 'dustObsidian', n: 1, any: [[P.obsidianDust.id, P.obsidianDust.meta]], more: 0 }]
    const SHAPELESS = 'codechicken.nei.recipe.ShapelessRecipeHandler'
    const SHAPED = 'codechicken.nei.recipe.ShapedRecipeHandler'
    const hammer = { ore: 'craftingToolHardHammer', n: 1, any: [[P.hammer.id, P.hammer.meta]], more: 0 }
    // A newly exported book: one more by hand, with the same materials as the mixer's (#6: three dusts + programmed
    // circuit 2 → 3), also giving 3
    const HAND = RECIPES.length
    s.reexport([...RECIPES, { h: SHAPELESS, in: dusts, out: [{ ...P.darkDust, n: 3 }] }])
    await s.teach()
    const darkDust = async () => (await s.total({ ...P.blades, count: 3 })).lines.find((line) => line.includes('Dark Steel Dust [gregtech:gt.metaitem.01/2364]'))
    // Without this entry yet: by the mixer according to the general order (blast furnace > mixer)
    assert.equal(await darkDust(), `  - #${R.mixDark} × 2 → 6× Dark Steel Dust [gregtech:gt.metaitem.01/2364]; 2 left over [base order: 搅拌机]`)
    await s.run('set_base_method', { use: '无序合成', over: '搅拌机', noTools: true, by: 'owner', why: 'same materials, and by hand uses no power' })
    // Of the two by hand, #7 gives 2 (other materials, doesn't count) and the new one gives 3: that is the one used
    assert.equal(await darkDust(), `  - #${HAND} × 2 → 6× Dark Steel Dust [gregtech:gt.metaitem.01/2364]; 2 left over [base rule: same ingredients → 无序合成]`)
    // Another book: the same materials and also 3, but the one by hand needs a hammer
    s.reexport([...RECIPES, { h: SHAPED, in: [hammer, ...dusts], out: [{ ...P.darkDust, n: 3 }] }])
    await s.run('set_base_method', { use: '有序合成', over: '搅拌机', noTools: true, by: 'owner' })
    assert.equal(await darkDust(), `  - #${R.mixDark} × 2 → 6× Dark Steel Dust [gregtech:gt.metaitem.01/2364]; 2 left over [base order: 搅拌机]`)
    // Without the condition "no tools": the one by hand is used
    await s.run('set_base_method', { use: '有序合成', over: '搅拌机', by: 'owner' })
    assert.equal(await darkDust(), `  - #${HAND} × 2 → 6× Dark Steel Dust [gregtech:gt.metaitem.01/2364]; 2 left over [base rule: same ingredients → 有序合成]`)
  })

  it("When one result can't hold all jobs: what isn't decided and what is missing come first, as many jobs as fit are listed, with how many there are and how to get the rest; the data a program gets is complete", async (t) => {
    const s = setup(t)
    await s.teach()
    s.limit(2800)
    const first = await s.total({ ...P.blades, count: 3 })
    assert.ok(first.text.length <= 2800, `${first.text.length} characters`)
    assert.equal(first.lines.find((line) => line.startsWith('Jobs, ')), 'Jobs, 7, by when they can start and by way (jobs 1–2 of 7; the rest: the same call with from: 3; data has all of them):')
    assert.equal(first.lines.at(-1), `  - #${R.mixDark} × 2 → 6× Dark Steel Dust [gregtech:gt.metaitem.01/2364]; 2 left over [base order: 搅拌机]`)
    // What doesn't fit into the list is truthfully counted too
    assert.match(first.text, /2× Coal Dust \[gregtech:gt\.metaitem\.01\/2535\] \(need 2, none in storage\), … and 1 more \(all of them are in data\)/)
    assert.deepEqual([first.data.jobs.length, first.data.missing.length], [7, 5])
    const rest = await s.total({ ...P.blades, count: 3, from: 4 })
    assert.deepEqual(rest.lines.slice(0, 6), [
      'For 3× Copter Blades [adventurebackpack:backpackComponent/6], the jobs from 4 on (what is not decided, what is missing and the rest are in the first part).',
      'Jobs, 7, by when they can start and by way (jobs 4–7 of 7; data has all of them):',
      'Wave 3 — these take things made in wave 2 (or earlier):',
      '- 卷板机 (1 job(s)) — CAN RUN NOW on Basic Bending Machine at (16,64,-8) LV',
      `  Basic Bending Machine at (16,64,-8) LV — base's methods: only presses plates; feed: (16,65,-8); collect: (17,64,-8); do not touch: leave the circuit alone (your owner, ${DAY})`,
      `  - #${R.bendDark} × 4 → 4× Dark Steel Plate [gregtech:gt.metaitem.01/17364] [base method part:plate]`,
    ])
    assert.equal(rest.lines.at(-1), `  - #${R.blades} × 3 → 3× Copter Blades [adventurebackpack:backpackComponent/6] [only recipe]`)
  })

  it("When it isn't in the game: neither stock nor machines can be seen, which is said truthfully, and the amounts are counted from nothing as usual", async (t) => {
    const s = setup(t)
    await s.teach()
    s.game.online = false
    const res = await s.total({ ...P.blades })
    assert.equal(res.lines[1], 'Storage could not be looked into (offline: Alu is not in the game world): nothing is deducted, and which machines stand in the base is not known.')
    assert.equal(res.lines.find((line) => line.startsWith('Raw materials')), 'Raw materials needed (6):')
    assert.ok(res.lines.includes('Which machines and crafting tables stand in the base could not be checked (offline: Alu is not in the game world).'))
    assert.equal(res.lines[3], '1. 36× Steel Dust [gregtech:gt.metaitem.01/2305]')
    assert.ok(res.lines.includes('- 工业高炉 (1 job(s))'))
    assert.equal(res.data.summary.stock, 'unknown')
  })

  it("A recipe recorded in the base's methods is gone from the re-exported recipe book: it says truthfully which entry is void and what it was, and the thing goes on by the rules after it", async (t) => {
    const s = setup(t)
    await s.teach()
    // A new book: one more at the front (so all numbers changed), the dark steel plate recipe for the die (shaft) is
    // gone and only the titanium one is left
    s.reexport([{ h: 'gt.recipe.metalbender', in: [{ ...P.titanPlate, n: 9 }], out: [{ ...P.sheet, n: 1 }] }, ...RECIPES.filter((_, n) => n !== R.shaftShape)])
    const res = await s.total({ ...P.blades })
    assert.equal(
      res.lines[2],
      "Recorded in the base's methods but no longer in the recipe book (set_base_method records it anew, or removes it): Extruder Shape (Shaft) — it was 有序合成: 4× Dark Steel Plate + 1× Extruder Shape (Rod) + any craftingToolHardHammer (e.g. Hammer) (not used up) → 1× Extruder Shape (Shaft) [key thing:miscutils:MU-metaitem.01/32040]",
    )
    // The die (shaft) has only one recipe now (titanium plates), so there is no choice; its number is a new one (one
    // fewer and one more, so it happens to be the same)
    assert.ok(res.lines.includes(`  - #${R.shaftShapeTitan} × 1 → 1× Extruder Shape (Shaft) [miscutils:MU-metaitem.01/32040] [only recipe]`), res.text)
    // The bending machine's entry "plates from ingots" doesn't apply to titanium plates (which only a fluid
    // solidifier can cast): they have only one recipe too
    assert.ok(res.lines.includes(`  - #${R.castTitanPlate} × 4 → 4× Titanium Plate [gregtech:gt.metaitem.01/17028] [only recipe]`), res.text)
    assert.deepEqual(res.data.stale, [{ id: 'miscutils:MU-metaitem.01', meta: 32040, name: 'Extruder Shape (Shaft)', key: 'thing:miscutils:MU-metaitem.01/32040', was: '4× Dark Steel Plate + 1× Extruder Shape (Rod) + any craftingToolHardHammer (e.g. Hammer) (not used up) → 1× Extruder Shape (Shaft)' }])
  })

  it("Recycling pages (taking a steel gear apart into ingots) don't count as a way of making: when a steel ingot has only one other recipe, there is no choice", async (t) => {
    const s = setup(t)
    // A book exported again without the furnace recipe that smelts steel dust: for steel ingots only the blast
    // furnace recipe is left, and the page that recycles gears
    s.reexport(RECIPES.filter((_, n) => n !== R.furnaceSteel))
    const res = await s.total({ ...P.blades })
    assert.ok(res.lines.includes(`  - #${R.smeltSteel} × 16 → 16× Steel Ingot [gregtech:gt.metaitem.01/11305]; 20 more come from storage [only recipe] — takes NOT DECIDED: Steel Dust`), res.text)
    // Undecided is steel dust (the macerator has two), and the ways laid out don't include a recycling page either
    assert.equal(res.lines[3], '1. 16× Steel Dust [gregtech:gt.metaitem.01/2305] (need 16, none in storage)')
    assert.equal(res.text.includes('回收'), false)
  })

  it("The target itself has no recipe, the recipes named form a circle, or the target isn't clear: each is said for what it is without guessing; when storage has enough, nothing is missing", async (t) => {
    const s = setup(t)
    await s.teach()
    assert.deepEqual((await s.total({ ...P.steelGear })).lines, [
      "For 1× Steel Gear [gregtech:gt.metaitem.02/31305]: 0 thing(s) to make; 0 thing(s) NOT DECIDED. This adds up amounts by the base's methods (4 entries); it chooses no recipe.",
      LOOKED,
      'Nothing is expanded: no recipe is settled for the target itself — nothing in the recipe book makes it.',
      'Raw materials still missing after storage (1):',
      '- nothing in the recipe book makes it (1): 1× Steel Gear [gregtech:gt.metaitem.02/31305] (need 1, none in storage)',
    ])
    // Steel ingots smelted from steel dust, and steel dust ground from steel ingots: both are named
    const circle = await s.total({ ...P.steelIngot, recipes: [R.smeltSteel, R.grindIngot] })
    assert.deepEqual([circle.ok, circle.text], [false, `These recipes feed each other in a circle (recipe #${R.smeltSteel} ends up needing its own product), so the amounts cannot be added up. Leave out the recipe that turns a product back into its ingredient.`])
    assert.deepEqual([(await s.total({ id: 'x', fluid: 'y' })).text, (await s.total({})).text], Array(2).fill('Give exactly one target: "id" (an item) or "fluid" (a fluid; "count" is then mB).'))
    // 2 steel plates: by "plates go by the bending machine", and storage has the 2 steel ingots
    assert.deepEqual((await s.total({ ...P.steelPlate, count: 2 })).lines, [
      "For 2× Steel Plate [gregtech:gt.metaitem.01/17305]: 1 thing(s) to make in 1 wave(s) (1 by the base's methods); 0 thing(s) NOT DECIDED. This adds up amounts by the base's methods (4 entries); it chooses no recipe.",
      LOOKED,
      'No raw material is missing: storage covers them.',
      'Used from storage (1): 2× Steel Ingot [gregtech:gt.metaitem.01/11305] (there are 20 at (12,64,-4))',
      AUTOMATED,
      'Jobs, 1, by when they can start and by way:',
      'Wave 1 — these take only raw materials and what is in storage:',
      '- 卷板机 (1 job(s)) — CAN RUN NOW on Basic Bending Machine at (16,64,-8) LV',
      `  Basic Bending Machine at (16,64,-8) LV — base's methods: only presses plates; feed: (16,65,-8); collect: (17,64,-8); do not touch: leave the circuit alone (your owner, ${DAY})`,
      `  - #${R.bendSteel} × 2 → 2× Steel Plate [gregtech:gt.metaitem.01/17305] [base method part:plate]`,
    ])
  })
})
