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
    made: res.made.map((x) => `#${x.recipe!.ref} ${x.recipe!.handler.name} × ${x.rounds} → ${x.rounds * x.yield!} ${name(x)}（要 ${x.needed}，第 ${x.level} 层）`),
    raw: res.raw.map((x) => `${x.needed} ${name(x)}${x.loop ? `（#${x.loop.recipe.ref} 要回头用${name(x.loop.needs)}）` : ''}${x.unfit ? `（#${x.unfit.ref} 做不出它）` : ''}`),
    kept: res.kept.map(name),
    fluids: res.fluids.map((x) => `${x.needed} mB ${name(x)}${x.loop ? `（#${x.loop.recipe.ref} 要回头用${name(x.loop.needs)}）` : ''}`),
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

describe('走完整棵配方树（内核）', () => {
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

  it('每样都取配方册里列在最前的那条：直升机桨叶的树走到底——4 根柄 36 个钢锭，钢锭从钢粉炼；钢粉的配方要回头用钢锭，所以钢粉算原料，并记下是哪条配方绕回去的', (t) => {
    const s = setup(t)
    assert.deepEqual(s.walk(P.blades, 1, firstListed), {
      made: [`#${R.smeltSteel} 工业高炉 × 36 → 36 钢锭（要 36，第 2 层）`, `#${R.shaft} 压模机 × 4 → 4 精炼铁柄（要 4，第 1 层）`, `#${R.blades} 有序合成 × 1 → 1 直升机桨叶（要 1，第 0 层）`],
      raw: ['3 钢螺丝', '1 钢齿轮', `36 钢粉（#${R.grindIngot} 要回头用钢锭）`],
      kept: ['any craftingToolScrewdriver (e.g. 螺丝刀)', '模头（转轴）'],
      fluids: [],
    })
    // The recycling page (taking a steel pin apart into nuggets) comes first, and the choosing function said not to
    // choose it; the one that drops a nugget only by chance doesn't count as a method; the one chosen is the real
    // method after them: 9 from 1 steel ingot, so 10 take 2 rounds
    assert.deepEqual(s.walk(X.nugget, 10, firstListed).made.at(-1), `#${M.nugget} 有序合成 × 2 → 18 钢粒（要 10，第 0 层）`)
    // With another choosing function that accepts recycling pages: the same thing goes by the recycling one (a steel
    // pin gives 2, so 10 take 5 rounds)
    const anyFirst: Choose = (_thing, options, asked) => {
      const recipe = asked.kept ? undefined : options.first()
      return recipe ? { recipe } : {}
    }
    assert.deepEqual(s.walk(X.nugget, 10, anyFirst).made.at(-1), `#${M.nuggetRecycle} 电弧炉回收 × 5 → 10 钢粒（要 10，第 0 层）`)
  })

  it('照一张记好的表走（哪样东西用哪条配方）：3 个桨叶——12 根柄 108 个钢锭，模头（转轴）只做 1 个，玄钢粉搅拌机一轮出 3 个所以 4 个要 2 轮，高炉要的氧合计 4000 mB；表里没有的都算原料', (t) => {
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
        `#${R.mixDark} 搅拌机 × 2 → 6 玄钢粉（要 4，第 5 层）`,
        `#${R.smeltDarkOxygen} 工业高炉 × 4 → 4 玄钢锭（要 4，第 4 层）`,
        `#${R.bendDark} 卷板机 × 4 → 4 玄钢板（要 4，第 3 层）`,
        `#${R.shaftShape} 有序合成 × 1 → 1 模头（转轴）（要 1，第 2 层）`,
        `#${R.shaft} 压模机 × 12 → 12 精炼铁柄（要 12，第 1 层）`,
        `#${R.blades} 有序合成 × 3 → 3 直升机桨叶（要 3，第 0 层）`,
      ],
      raw: ['9 钢螺丝', '3 钢齿轮', '108 钢锭', '1 模头（杆）', '2 磁钢粉', '2 煤粉', '2 黑曜石粉'],
      kept: ['any craftingToolScrewdriver (e.g. 螺丝刀)', 'any craftingToolHardHammer (e.g. 锤)'],
      fluids: ['4000 mB 氧'],
    })
  })

  it('两格写法不同、定下来是同一条配方的同一样产物：并成一行、数量加在一起（锁要 1 个钢片，门闩那格“钢销或钢片”要 2 个 → 钢片一共压 3 个）；拿锁自己当原料的那条不算做锁的办法', (t) => {
    const s = setup(t)
    assert.deepEqual(s.walk(X.lock, 1, firstListed), {
      // 3 steel sheets take 3 steel ingots; by "the first in the list" the ingots are smelted from steel dust, and
      // steel dust comes back to steel ingots
      made: [`#${R.smeltSteel} 工业高炉 × 3 → 3 钢锭（要 3，第 2 层）`, `#${R.sheetExtrude} 压模机 × 3 → 3 钢片（要 3，第 1 层）`, `#${M.latch} 无序合成 × 1 → 1 门闩（要 1，第 1 层）`, `#${M.lock} 有序合成 × 1 → 1 锁（要 1，第 0 层）`],
      raw: ['1 钢螺丝', `3 钢粉（#${R.grindIngot} 要回头用钢锭）`],
      kept: ['模头（板）'],
      fluids: [],
    })
  })

  it('模头（杆）先只是留在压模机里（不消耗），后来又被合进模头（转轴）用掉：被用掉时再问一次要不要做——做的话是 2 个（留在机器里的 1 个 + 用掉的 1 个），8 块钢板', (t) => {
    const s = setup(t)
    const table = s.byTable({ 'demo:crank/0': M.crank, 'ore:stickSteel': R.rodExtrude, 'miscutils:MU-metaitem.01/32040': R.shaftShape, 'gregtech:gt.metaitem.01/32351': M.rodShape })
    // Things that only sit in the machine and aren't consumed aren't made; only what is used up is made by the table
    const consumedOnly: Choose = (thing, options, asked) => (asked.kept ? {} : table(thing, options, asked))
    const res = s.walk(X.crank, 1, consumedOnly)
    assert.deepEqual(res.made, [
      `#${M.rodShape} 有序合成 × 2 → 2 模头（杆）（要 2，第 2 层）`,
      `#${R.rodExtrude} 压模机 × 1 → 2 钢杆（要 1，第 1 层）`,
      `#${R.shaftShape} 有序合成 × 1 → 1 模头（转轴）（要 1，第 1 层）`,
      `#${M.crank} 有序合成 × 1 → 1 曲柄（要 1，第 0 层）`,
    ])
    assert.deepEqual([res.raw, res.kept], [['4 玄钢板', '1 钢锭', '8 钢板'], ['any craftingToolHardHammer (e.g. 锤)']])
  })

  it('流体：表里记了出它的配方，就算到那条配方头上，按 mB 取整轮数（5 个钢销 180 mB，一轮化出 144，所以化 2 个钢锭）；钢锭要是又记成拿熔融钢浇，那是绕回去了，钢锭算原料', (t) => {
    const s = setup(t)
    const pour = { 'demo:pin/0': R.pinCast, 'fluid:molten.steel': M.meltIngot }
    assert.deepEqual(s.walk(P.pin, 5, s.byTable(pour)), {
      made: [`#${M.meltIngot} 流体提取机 × 2 → 288 熔融钢（要 180，第 1 层）`, `#${R.pinCast} 流体固化器 × 5 → 5 钢销（要 5，第 0 层）`],
      raw: ['2 钢锭'],
      kept: [],
      fluids: [],
    })
    // Where the molten steel comes from isn't recorded: it is a fluid to be supplied
    assert.deepEqual(s.walk(P.pin, 5, s.byTable({ 'demo:pin/0': R.pinCast })), { made: [`#${R.pinCast} 流体固化器 × 5 → 5 钢销（要 5，第 0 层）`], raw: [], kept: [], fluids: ['180 mB 熔融钢'] })
    assert.deepEqual(s.walk(P.pin, 5, s.byTable({ ...pour, 'ore:ingotSteel': M.castIngot })).raw, [`2 钢锭（#${M.castIngot} 要回头用熔融钢）`])
  })

  it('给了库存：现成的先用掉，只把缺的往下算——柄有 5 根就只压 7 根，模头（转轴）有现成的，它下面那一截（玄钢板、玄钢锭、玄钢粉）整个不用做；目标自己不扣；换一份库存可以再算一遍', (t) => {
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
    assert.deepEqual(got.made, [`#${R.shaft} 压模机 × 7 → 7 精炼铁柄（要 12，第 1 层）`, `#${R.blades} 有序合成 × 3 → 3 直升机桨叶（要 3，第 0 层）`])
    assert.deepEqual(got.raw, ['9 钢螺丝', '3 钢齿轮', '63 钢锭'])
    assert.deepEqual(res.stocked.map((x) => [x.key, x.needed, x.fromStock]), [['ore:screwSteel', 9, 2], ['IC2:itemRecipePart/12', 12, 5], ['miscutils:MU-metaitem.01/32040', 1, 1], ['ore:ingotSteel', 63, 20]])
    // The same tree computed again without stock: everything from scratch
    const zero = s.show(tree.count(3))
    assert.equal(zero.made.length, 6)
    assert.deepEqual(zero.raw, ['9 钢螺丝', '3 钢齿轮', '108 钢锭', '1 模头（杆）', '2 磁钢粉', '2 煤粉', '2 黑曜石粉'])
  })

  it('表里记的配方做不出那样东西（配方册重新导出、编号对不上了）：那样东西算原料，并带着那条对不上的配方', (t) => {
    const s = setup(t)
    // The recorded choice for shafts is the one that bends steel plates in the bending machine
    assert.deepEqual(s.walk(P.blades, 1, s.byTable({ 'adventurebackpack:backpackComponent/6': R.blades, 'IC2:itemRecipePart/12': R.bendSteel })), {
      made: [`#${R.blades} 有序合成 × 1 → 1 直升机桨叶（要 1，第 0 层）`],
      raw: [`4 精炼铁柄（#${R.bendSteel} 做不出它）`, '3 钢螺丝', '1 钢齿轮'],
      kept: ['any craftingToolScrewdriver (e.g. 螺丝刀)'],
      fluids: [],
    })
    // Not even the target itself has a recipe: the target counts as a raw material, as many as wanted
    assert.deepEqual(s.walk(P.blades, 2, s.byTable({})), { made: [], raw: ['2 直升机桨叶'], kept: [], fluids: [] })
  })
})
