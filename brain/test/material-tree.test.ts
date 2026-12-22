// The core that walks a whole recipe tree and does the arithmetic (src/tools/material-tree.ts).
// It has only one user now: total_materials ("use only the recipes that were named", which is tested from the tool's
// entry point in the three suites total-materials / chisel / fluids-covers).
// What is tested here is what the tool can't reach yet: with another choosing function (the first in the list, a
// table of recorded choices, …) the tree is still walked to the end and the numbers are still right.
// So the only possible entry point is the core itself: give it a recipe book and a choosing function, and look at the
// "to make, raw materials, not consumed, fluids" it hands back.
// The recipe book is fixture-plan.ts's small sample, with a few more after it that only this suite needs (numbered
// from 53).
// The expected numbers were all worked out by hand from the recipes (4 shafts × 9 ingots = 36 ingots; 4 dark steel
// dust at 3 per mixer round = 2 rounds; …).

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { loadPackData } from '../src/packdata/index.ts'
import type { Recipe, RecipeSlot } from '../src/packdata/index.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { MaterialTree, isRecycling } from '../src/tools/material-tree.ts'
import type { Choose, TreeResult, TreeThing } from '../src/tools/material-tree.ts'
import { namer, slotName } from '../src/tools/recipe-book.ts'
import { HANDLERS, ITEMS, P, R, RECIPES } from './fixture-plan.ts'
import { tmpDir } from './helpers.ts'

const SHAPED = 'codechicken.nei.recipe.ShapedRecipeHandler'
const SHAPELESS = 'codechicken.nei.recipe.ShapelessRecipeHandler'
const X = {
  latch: { id: 'demo:latch', meta: 0 },
  lock: { id: 'demo:lock', meta: 0 },
  paintedLock: { id: 'demo:lock', meta: 1 },
  nugget: { id: 'demo:nugget', meta: 0 },
  crank: { id: 'demo:crank', meta: 0 },
  board: { id: 'demo:board', meta: 0 },
  panel: { id: 'demo:panel', meta: 0 },
}
const MORE_ITEMS = [
  { ...X.latch, name: '门闩', en: 'Latch' },
  { ...X.lock, name: '锁', en: 'Lock' },
  { ...X.paintedLock, name: '上了漆的锁', en: 'Painted Lock' },
  { ...X.nugget, name: '钢粒', en: 'Steel Nugget' },
  { ...X.crank, name: '曲柄', en: 'Crank' },
]
const item = (p: { id: string; meta: number }, n: number) => ({ ...p, n })
const hammer = { ore: 'craftingToolHardHammer', n: 1, any: [[P.hammer.id, P.hammer.meta]], more: 0 }
const solder = (alloy: number) => {
  const alt = [{ f: 'molten.lead', name: '熔融铅', mb: alloy * 4 }, { f: 'molten.solder', name: '焊锡', mb: alloy }, { f: 'molten.tin', name: '熔融锡', mb: alloy * 2 }]
  return { ...alt[0]!, alt }
}
/** The ones after the small recipe book; the number is RECIPES.length + index. */
const M = {
  latch: RECIPES.length,
  lockRepaint: RECIPES.length + 1,
  lock: RECIPES.length + 2,
  nuggetRecycle: RECIPES.length + 3,
  nuggetByChance: RECIPES.length + 4,
  nugget: RECIPES.length + 5,
  crank: RECIPES.length + 6,
  rodShape: RECIPES.length + 7,
  meltIngot: RECIPES.length + 8,
  castIngot: RECIPES.length + 9,
  board: RECIPES.length + 10,
  panel: RECIPES.length + 11,
  meltTin: RECIPES.length + 12,
}
const MORE_RECIPES = [
  // Latch = 2 "steel pins or steel sheets" (without an ore dictionary name, either of the two kinds listed) + 1 steel
  // screw
  { h: SHAPELESS, in: [{ n: 2, any: [[P.pin.id, P.pin.meta], [P.sheet.id, P.sheet.meta]] }, item(P.steelScrew, 1)], out: [item(X.latch, 1)] },
  // Washing a lock (painted or not) back into an unpainted one: with itself as the ingredient, which doesn't count as
  // a way of "making" the lock; it comes before the real one
  { h: SHAPELESS, in: [{ n: 1, any: [[X.lock.id, 0], [X.lock.id, 1]] }], out: [item(X.lock, 1)] },
  // Lock = 1 steel sheet + 1 latch
  { h: SHAPED, in: [item(P.sheet, 1), item(X.latch, 1)], out: [item(X.lock, 1)] },
  // Steel nugget: the recycling page comes first (taking a steel pin apart into 2); grinding a steel sheet drops one
  // half of the time (not reliable, so not a method); the real method is 9 from 1 steel ingot
  { h: 'gt.recipe.category.arc_furnace_recycling', in: [item(P.pin, 1)], out: [item(X.nugget, 2)], eut: 30, ticks: 100 },
  { h: 'gt.recipe.macerator', in: [item(P.sheet, 1)], out: [item(P.steelDust, 1), { ...X.nugget, n: 1, chance: 0.5 }], eut: 2, ticks: 100 },
  { h: SHAPED, in: [item(P.steelIngot, 1)], out: [item(X.nugget, 9)] },
  // Crank = 1 steel rod + 1 die (shaft), where the die is used up
  { h: SHAPED, in: [item(P.steelRod, 1), item(P.shaftShape, 1)], out: [item(X.crank, 1)] },
  // Die (rod) = 4 steel plates with a hammer (not consumed)
  { h: SHAPED, in: [hammer, item(P.steelPlate, 4)], out: [item(P.rodShape, 1)] },
  // A steel ingot melts into 144 mB of molten steel, and 144 mB of molten steel can be cast into 1 steel ingot again
  { h: 'gt.recipe.fluidextractor', in: [item(P.steelIngot, 1)], out: [], fout: [{ f: 'molten.steel', name: '熔融钢', mb: 144 }], eut: 32, ticks: 40 },
  { h: 'gt.recipe.fluidsolidifier', in: [], out: [item(P.steelIngot, 1)], fin: [{ f: 'molten.steel', name: '熔融钢', mb: 144 }], eut: 8, ticks: 40 },
  // Solder: lead, soldering alloy or tin, always 4 : 1 : 2
  { h: 'gt.recipe.fluidsolidifier', in: [item(P.pin, 1)], out: [item(X.board, 1)], fin: [solder(72)], eut: 8, ticks: 40 },
  { h: 'gt.recipe.fluidsolidifier', in: [item(X.board, 2)], out: [item(X.panel, 1)], fin: [solder(144)], eut: 8, ticks: 40 },
  { h: 'gt.recipe.fluidextractor', in: [item(P.sheet, 1)], out: [], fout: [{ f: 'molten.tin', name: '熔融锡', mb: 144 }], eut: 32, ticks: 40 },
]

function setup(t: { onTestFinished(fn: () => void): void }) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  const lines = (rows: unknown[]) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`
  fs.writeFileSync(path.join(tmp.dir, 'items.jsonl'), lines([...ITEMS, ...MORE_ITEMS]))
  fs.writeFileSync(path.join(tmp.dir, 'handlers.json'), JSON.stringify([...HANDLERS, { key: 'gt.recipe.fluidextractor', name: '流体提取机', mod: 'GregTech', machines: [], read: 'gregtech' }]))
  fs.writeFileSync(path.join(tmp.dir, 'recipes.jsonl'), lines([...RECIPES, ...MORE_RECIPES]))
  const packdata = loadPackData(tmp.dir)
  t.onTestFinished(() => packdata.recipes?.close())
  useLocalNames(packdata.items)
  t.onTestFinished(() => useLocalNames(undefined))
  const book = packdata.recipes!
  const items = packdata.items
  const nm = namer(items)
  const name = (thing: TreeThing): string => (thing.fluid ? thing.fluid.name : thing.made ? nm.name(thing.made.id, thing.made.meta) : slotName(thing.slot!, nm, false))
  /** Writes a result as a few readable lines: to make (first things first), raw materials, not consumed, fluids. */
  const show = (res: TreeResult) => ({
    made: res.made.map((x) => `#${x.recipe!.ref} ${x.recipe!.handler.name} × ${x.rounds} → ${x.rounds * x.yield!} ${name(x)} (needs ${x.needed}, level ${x.level})`),
    raw: res.raw.map((x) => `${x.needed} ${name(x)}${x.loop ? ` (#${x.loop.recipe.ref} needs ${name(x.loop.needs)} again)` : ''}${x.unfit ? ` (#${x.unfit.ref} does not make it)` : ''}`),
    kept: res.kept.map(name),
    fluids: res.fluids.map((x) => `${x.needed} mB ${name(x)}${x.loop ? ` (#${x.loop.recipe.ref} needs ${name(x.loop.needs)} again)` : ''}`),
  })
  const slot = (p: { id: string; meta: number }): RecipeSlot => ({ kind: 'item', id: p.id, meta: p.meta, n: 1 })
  const walk = (target: { id: string; meta: number }, count: number, choose: Choose) => show(new MaterialTree(book, items, choose).run({ slot: slot(target) }, count))
  /** A table of recorded choices: which thing (TreeThing.key) uses which recipe; what isn't in the table isn't made. */
  const byTable = (table: Record<string, number>): Choose => (thing) => {
    const ref = table[thing.key]
    return ref === undefined ? {} : { recipe: book.get(ref) as Recipe }
  }
  return { book, items, walk, byTable, show, slot }
}

/**
 * For each thing the first recipe in the book; recycling pages aren't chosen; molds and tools (not consumed) aren't
 * made.
 */
const firstListed: Choose = (_thing, options, asked) => {
  if (asked.kept) return {}
  const recipe = options.first((way) => !isRecycling(way))
  return recipe ? { recipe } : {}
}

describe('walking the whole recipe tree (the core)', () => {
  it('a slot that takes any of several fluids: one line for the group in its ratio, or the fluid that has a recipe chosen', (t) => {
    const s = setup(t)
    const boards = { [`${X.panel.id}/0`]: M.panel, [`${X.board.id}/0`]: M.board }
    // 3 panels: 3 × 144 of solder for them, 6 × 72 for their boards
    const open = new MaterialTree(s.book, s.items, s.byTable(boards)).run({ slot: s.slot(X.panel) }, 3)
    assert.equal(open.fluids.length, 1)
    const group = open.fluids[0]!
    assert.deepEqual(group.fluidAlt!.map((f) => [f.f, f.mb * group.needed]), [['molten.lead', 3456], ['molten.solder', 864], ['molten.tin', 1728]])
    // Tin has a recipe chosen: it is used in every slot, in tin's own amounts
    const tin = new MaterialTree(s.book, s.items, s.byTable({ ...boards, 'fluid:molten.tin': M.meltTin })).run({ slot: s.slot(X.panel) }, 3)
    assert.deepEqual(tin.fluids, [])
    const melted = tin.made.find((x) => x.fluid)!
    assert.deepEqual([melted.fluid!.f, melted.needed, melted.rounds], ['molten.tin', 1728, 12])
  })

  it('Everything takes the recipe listed first in the book: the tree of copter blades goes to the end: 4 shafts, 36 steel ingots, ingots smelted from steel dust; the recipe for steel dust needs steel ingots again, so steel dust counts as a raw material, with a record of which recipe led back', (t) => {
    const s = setup(t)
    assert.deepEqual(s.walk(P.blades, 1, firstListed), {
      made: [`#${R.smeltSteel} 工业高炉 × 36 → 36 Steel Ingot (needs 36, level 2)`, `#${R.shaft} 压模机 × 4 → 4 Shaft (Refined Iron) (needs 4, level 1)`, `#${R.blades} 有序合成 × 1 → 1 Copter Blades (needs 1, level 0)`],
      raw: ['3 Steel Screw', '1 Steel Gear', `36 Steel Dust (#${R.grindIngot} needs Steel Ingot again)`],
      kept: ['any craftingToolScrewdriver (e.g. Screwdriver)', 'Extruder Shape (Shaft)'],
      fluids: [],
    })
    // The recycling page (taking a steel pin apart into nuggets) comes first, and the choosing function said not to
    // choose it; the one that drops a nugget only by chance doesn't count as a method; the one chosen is the real
    // method after them: 9 from 1 steel ingot, so 10 take 2 rounds
    assert.deepEqual(s.walk(X.nugget, 10, firstListed).made.at(-1), `#${M.nugget} 有序合成 × 2 → 18 Steel Nugget (needs 10, level 0)`)
    // With another choosing function that accepts recycling pages: the same thing goes by the recycling one (a steel
    // pin gives 2, so 10 take 5 rounds)
    const anyFirst: Choose = (_thing, options, asked) => {
      const recipe = asked.kept ? undefined : options.first()
      return recipe ? { recipe } : {}
    }
    assert.deepEqual(s.walk(X.nugget, 10, anyFirst).made.at(-1), `#${M.nuggetRecycle} 电弧炉回收 × 5 → 10 Steel Nugget (needs 10, level 0)`)
  })

  it("By a table worked out beforehand (which recipe for which thing): 3 blades: 12 shafts and 108 steel ingots, the extruder shape (shaft) is made only once, a round of the mixer gives 3 dark steel dust so 4 take 2 rounds, and the oxygen the furnace needs is 4000 mB in all; what the table doesn't have counts as a raw material", (t) => {
    const s = setup(t)
    const table = {
      'adventurebackpack:backpackComponent/6': R.blades,
      'IC2:itemRecipePart/12': R.shaft,
      'miscutils:MU-metaitem.01/32040': R.shaftShape,
      // Materials are recorded by ore dictionary name: the recipe names EnderIO's dark steel ingot, which is also the
      // kind the blast furnace gives, and it counts as the same as GregTech's
      'ore:plateDarkSteel': R.bendDark,
      'ore:ingotDarkSteel': R.smeltDarkOxygen,
      'ore:dustDarkSteel': R.mixDark,
    }
    assert.deepEqual(s.walk(P.blades, 3, s.byTable(table)), {
      made: [
        `#${R.mixDark} 搅拌机 × 2 → 6 Dark Steel Dust (needs 4, level 5)`,
        `#${R.smeltDarkOxygen} 工业高炉 × 4 → 4 Dark Steel (needs 4, level 4)`,
        `#${R.bendDark} 卷板机 × 4 → 4 Dark Steel Plate (needs 4, level 3)`,
        `#${R.shaftShape} 有序合成 × 1 → 1 Extruder Shape (Shaft) (needs 1, level 2)`,
        `#${R.shaft} 压模机 × 12 → 12 Shaft (Refined Iron) (needs 12, level 1)`,
        `#${R.blades} 有序合成 × 3 → 3 Copter Blades (needs 3, level 0)`,
      ],
      raw: ['9 Steel Screw', '3 Steel Gear', '108 Steel Ingot', '1 Extruder Shape (Rod)', '2 Magnetic Steel Dust', '2 Coal Dust', '2 Obsidian Dust'],
      kept: ['any craftingToolScrewdriver (e.g. Screwdriver)', 'any craftingToolHardHammer (e.g. Hammer)'],
      fluids: ['4000 mB 氧'],
    })
  })

  it('The same product of the same recipe reached through two differently written slots: merged into one line with the amounts added up (the lock needs 1 steel sheet, the latch\'s slot "steel pin or steel sheet" needs 2, so 3 sheets are pressed in all); the recipe that takes a lock itself as an ingredient doesn\'t count as a way to make a lock', (t) => {
    const s = setup(t)
    assert.deepEqual(s.walk(X.lock, 1, firstListed), {
      // 3 steel sheets take 3 steel ingots; by "the first in the list" the ingots are smelted from steel dust, and
      // steel dust comes back to steel ingots
      made: [`#${R.smeltSteel} 工业高炉 × 3 → 3 Steel Ingot (needs 3, level 2)`, `#${R.sheetExtrude} 压模机 × 3 → 3 Steel Sheet (needs 3, level 1)`, `#${M.latch} 无序合成 × 1 → 1 Latch (needs 1, level 1)`, `#${M.lock} 有序合成 × 1 → 1 Lock (needs 1, level 0)`],
      raw: ['1 Steel Screw', `3 Steel Dust (#${R.grindIngot} needs Steel Ingot again)`],
      kept: ['Extruder Shape (Plate)'],
      fluids: [],
    })
  })

  it('The extruder shape (rod) first only stays in the extruder (not used up) and is then used up in the extruder shape (shaft): when it is used up, whether to make it is asked again; if so it is 2 (the 1 that stays in the machine + the 1 used up), 8 steel plates', (t) => {
    const s = setup(t)
    const table = s.byTable({ 'demo:crank/0': M.crank, 'ore:stickSteel': R.rodExtrude, 'miscutils:MU-metaitem.01/32040': R.shaftShape, 'gregtech:gt.metaitem.01/32351': M.rodShape })
    // Things that only sit in the machine and aren't consumed aren't made; only what is used up is made by the table
    const consumedOnly: Choose = (thing, options, asked) => (asked.kept ? {} : table(thing, options, asked))
    const res = s.walk(X.crank, 1, consumedOnly)
    assert.deepEqual(res.made, [
      `#${M.rodShape} 有序合成 × 2 → 2 Extruder Shape (Rod) (needs 2, level 2)`,
      `#${R.rodExtrude} 压模机 × 1 → 2 Steel Rod (needs 1, level 1)`,
      `#${R.shaftShape} 有序合成 × 1 → 1 Extruder Shape (Shaft) (needs 1, level 1)`,
      `#${M.crank} 有序合成 × 1 → 1 Crank (needs 1, level 0)`,
    ])
    assert.deepEqual([res.raw, res.kept], [['4 Dark Steel Plate', '1 Steel Ingot', '8 Steel Plate'], ['any craftingToolHardHammer (e.g. Hammer)']])
  })

  it('Fluids: when the table records the recipe that gives one, it is worked out through that recipe, with rounds rounded up by mB (5 steel pins take 180 mB and a round melts 144, so 2 steel ingots are melted); if steel ingots are recorded as cast from molten steel, that leads back, and steel ingots count as a raw material', (t) => {
    const s = setup(t)
    const pour = { 'demo:pin/0': R.pinCast, 'fluid:molten.steel': M.meltIngot }
    assert.deepEqual(s.walk(P.pin, 5, s.byTable(pour)), {
      made: [`#${M.meltIngot} 流体提取机 × 2 → 288 熔融钢 (needs 180, level 1)`, `#${R.pinCast} 流体固化器 × 5 → 5 Steel Pin (needs 5, level 0)`],
      raw: ['2 Steel Ingot'],
      kept: [],
      fluids: [],
    })
    // Where the molten steel comes from isn't recorded: it is a fluid to be supplied
    assert.deepEqual(s.walk(P.pin, 5, s.byTable({ 'demo:pin/0': R.pinCast })), { made: [`#${R.pinCast} 流体固化器 × 5 → 5 Steel Pin (needs 5, level 0)`], raw: [], kept: [], fluids: ['180 mB 熔融钢'] })
    assert.deepEqual(s.walk(P.pin, 5, s.byTable({ ...pour, 'ore:ingotSteel': M.castIngot })).raw, [`2 Steel Ingot (#${M.castIngot} needs 熔融钢 again)`])
  })

  it("With stock given: what is there is used first and only what is missing is worked out further: with 5 shafts only 7 are pressed, and with an extruder shape (shaft) ready the whole part below it (dark steel plate, ingot, dust) isn't made; the target itself isn't deducted; it can be worked out again with other stock", (t) => {
    const s = setup(t)
    const table = s.byTable({
      'adventurebackpack:backpackComponent/6': R.blades,
      'IC2:itemRecipePart/12': R.shaft,
      'miscutils:MU-metaitem.01/32040': R.shaftShape,
      'ore:plateDarkSteel': R.bendDark,
      'ore:ingotDarkSteel': R.smeltDark,
      'ore:dustDarkSteel': R.mixDark,
    })
    const tree = new MaterialTree(s.book, s.items, table)
    tree.walk({ slot: s.slot(P.blades) })
    // In storage: 5 shafts, 20 steel ingots, 1 die (shaft), 100 blades (how many of the target itself there are
    // doesn't matter), 2 steel screws
    const stock: Record<string, number> = { 'IC2:itemRecipePart/12': 5, 'ore:ingotSteel': 20, 'miscutils:MU-metaitem.01/32040': 1, 'adventurebackpack:backpackComponent/6': 100, 'ore:screwSteel': 2 }
    const res = tree.count(3, (thing) => stock[thing.key] ?? 0)
    const got = s.show(res)
    // 12 shafts with 5 in stock, so 7 are pressed: 63 steel ingots
    assert.deepEqual(got.made, [`#${R.shaft} 压模机 × 7 → 7 Shaft (Refined Iron) (needs 12, level 1)`, `#${R.blades} 有序合成 × 3 → 3 Copter Blades (needs 3, level 0)`])
    assert.deepEqual(got.raw, ['9 Steel Screw', '3 Steel Gear', '63 Steel Ingot'])
    assert.deepEqual(res.stocked.map((x) => [x.key, x.needed, x.fromStock]), [['ore:screwSteel', 9, 2], ['IC2:itemRecipePart/12', 12, 5], ['miscutils:MU-metaitem.01/32040', 1, 1], ['ore:ingotSteel', 63, 20]])
    // The same tree computed again without stock: everything from scratch
    const zero = s.show(tree.count(3))
    assert.equal(zero.made.length, 6)
    assert.deepEqual(zero.raw, ['9 Steel Screw', '3 Steel Gear', '108 Steel Ingot', '1 Extruder Shape (Rod)', '2 Magnetic Steel Dust', '2 Coal Dust', '2 Obsidian Dust'])
  })

  it("A recipe in the table doesn't make the thing (the recipe book was exported again and the numbers no longer match): the thing counts as a raw material, together with the recipe that doesn't fit", (t) => {
    const s = setup(t)
    // The recorded choice for shafts is the one that bends steel plates in the bending machine
    assert.deepEqual(s.walk(P.blades, 1, s.byTable({ 'adventurebackpack:backpackComponent/6': R.blades, 'IC2:itemRecipePart/12': R.bendSteel })), {
      made: [`#${R.blades} 有序合成 × 1 → 1 Copter Blades (needs 1, level 0)`],
      raw: [`4 Shaft (Refined Iron) (#${R.bendSteel} does not make it)`, '3 Steel Screw', '1 Steel Gear'],
      kept: ['any craftingToolScrewdriver (e.g. Screwdriver)'],
      fluids: [],
    })
    // Not even the target itself has a recipe: the target counts as a raw material, as many as wanted
    assert.deepEqual(s.walk(P.blades, 2, s.byTable({})), { made: [], raw: ['2 Copter Blades'], kept: [], fluids: [] })
  })
})
