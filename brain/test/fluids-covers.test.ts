// Covers, fluid tanks, recipes with fluids, and all of a block's data.
// The owner's case: making steel rings from two steel plates: a fluid extractor melts the plates into molten steel,
// and the fluid solidifier next to it casts them into rings with a mold (ring);
// the mold is in the "basic slot extension" cover on the solidifier's west side. Plus the distillation tower's: which
// recipe is oil + circuit 9 doing.
// The entry points are the tools the model uses and the programs it writes; the data is a small set made up here (a
// few items, a few fluids, seven recipes); the game is a fake server that answers by method name.

import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it as base } from 'vitest'
import { DesignWorkspace } from '../src/design/index.ts'
import { setFallbackLanguage } from '../src/i18n/index.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { makeAgent, modelCalls } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { openPackData, tmpDir } from './helpers.ts'
import { fails, ok, sends, writePackdata } from './tool-harness.ts'

const it = base.extend('h', () => setup())

const GT = 'gregtech:gt.metaitem.01'
const NEI = 'NotEnoughItems:neiFluidDisplay'
const ITEMS = [
  { id: GT, meta: 17305, name: '钢板', en: 'Steel Plate', ores: ['plateSteel'] },
  { id: GT, meta: 28305, name: '钢环', en: 'Steel Ring', ores: ['ringSteel'] },
  { id: GT, meta: 32322, name: '模具（环）', en: 'Mold (Ring)' },
  { id: GT, meta: 32380, name: '基础槽位扩展', en: 'Basic Item Holder' },
  { id: 'gregtech:gt.integrated_circuit', meta: 1, name: '编程电路 1', en: 'Programmed Circuit' },
  { id: 'gregtech:gt.integrated_circuit', meta: 9, name: '编程电路 9', en: 'Programmed Circuit' },
  { id: 'gregtech:gt.blockmachines', meta: 511, name: '基础流体提取机', en: 'Basic Fluid Extractor' },
  { id: 'gregtech:gt.blockmachines', meta: 521, name: '基础流体固化器', en: 'Basic Fluid Solidifier' },
  { id: 'gregtech:gt.blockmachines', meta: 1126, name: '蒸馏塔', en: 'Distillation Tower' },
  { id: 'gregtech:gt.blockmachines', meta: 130, name: '超级缸 I', en: 'Super Tank I' },
  // The "fluid display" items NEI makes for each fluid: just the picture that stands for a fluid on the recipe screen
  { id: NEI, meta: 30, name: '熔融钢', en: 'Molten Steel' },
  { id: NEI, meta: 52, name: '石油', en: 'Oil' },
  { id: NEI, meta: 137, name: '含硫轻燃油', en: 'Sulfuric Light Fuel' },
  { id: NEI, meta: 77, name: '炼油气', en: 'Refinery Gas' },
  { id: NEI, meta: 78, name: '重油', en: 'Heavy Oil' },
]
const HANDLERS = [
  { key: 'gt.recipe.fluidextractor', name: '流体提取机', mod: 'GregTech', machines: [{ id: 'gregtech:gt.blockmachines', meta: 511 }], read: 'gregtech' },
  { key: 'gt.recipe.fluidsolidifier', name: '流体固化器', mod: 'GregTech', machines: [{ id: 'gregtech:gt.blockmachines', meta: 521 }], read: 'gregtech' },
  { key: 'gt.recipe.distillationtower', name: '蒸馏塔', mod: 'GregTech', machines: [{ id: 'gregtech:gt.blockmachines', meta: 1126 }], read: 'gregtech' },
  // Not a GregTech page: fluids are drawn as items
  { key: 'demo.pumpjack', name: '抽油机', mod: 'Demo', machines: [], read: 'all' },
]
const circuit = (n: number) => ({ id: 'gregtech:gt.integrated_circuit', meta: n, n: 0 })
const fluid = (f: string, name: string, mb: number) => ({ f, name, mb })
const LIGHT = 'liquid_sufluriclight_fuel'
const RECIPES = [
  // #0: fluid extractor, 1 steel plate → 144 mB of molten steel
  { h: 'gt.recipe.fluidextractor', in: [{ id: GT, meta: 17305, n: 1 }], out: [], fout: [fluid('molten.steel', '熔融钢', 144)], eut: 30, ticks: 24 },
  // #1: fluid solidifier, mold (ring) not consumed + 36 mB of molten steel → 1 steel ring
  { h: 'gt.recipe.fluidsolidifier', in: [{ id: GT, meta: 32322, n: 0 }], out: [{ id: GT, meta: 28305, n: 1 }], fin: [fluid('molten.steel', '熔融钢', 36)], eut: 30, ticks: 100 },
  // #2, #3: distillation tower, oil; circuit 1 and circuit 9 give different things
  { h: 'gt.recipe.distillationtower', in: [circuit(1)], out: [], fin: [fluid('oil', '石油', 100)], fout: [fluid(LIGHT, '含硫轻燃油', 100), fluid('gas_gas', '炼油气', 120)], eut: 96, ticks: 30 },
  { h: 'gt.recipe.distillationtower', in: [circuit(9)], out: [], fin: [fluid('oil', '石油', 1000)], fout: [fluid(LIGHT, '含硫轻燃油', 1000), fluid('gas_gas', '炼油气', 1200)], eut: 480, ticks: 64 },
  // #4: distillation tower, heavy oil, also circuit 9 and also giving sulfuric light fuel
  { h: 'gt.recipe.distillationtower', in: [circuit(9)], out: [], fin: [fluid('liquid_heavy_oil', '重油', 1000)], fout: [fluid(LIGHT, '含硫轻燃油', 450)], eut: 480, ticks: 64 },
  // #5: another mod's page, whose product is a "fluid display" item (oil)
  { h: 'demo.pumpjack', in: [], out: [{ id: NEI, meta: 52, n: 1 }] },
  // #6: another fluid also called "Molten Steel" (Tinkers' steel.molten)
  { h: 'gt.recipe.fluidsolidifier', in: [{ id: GT, meta: 32322, n: 0 }], out: [{ id: GT, meta: 17305, n: 1 }], fin: [fluid('steel.molten', '熔融钢', 144)], eut: 30, ticks: 80 },
]

const SOLIDIFIER = { x: -525, y: 70, z: 41 }
const EXTRACTOR = { x: -527, y: 70, z: 41 }
const TOWER = { x: -518, y: 69, z: 56 }
const SUPER_TANK = { x: -524, y: 69, z: 48 }
const HATCH = { x: -518, y: 70, z: 58 }
const MOLD = { id: GT, meta: 32322, count: 1, name: 'Mold (Ring)' }
const HOLDER = { id: GT, meta: 32380, name: 'Basic Item Holder', screen: true }
const COVERS = [
  { side: 'west', ...HOLDER, slots: 9, usedSlots: 1, items: [MOLD], moreKinds: 0 },
  { side: 'south', ...HOLDER, slots: 9, usedSlots: 0, items: [], moreKinds: 0 },
]
const SOLIDIFIER_TANKS = [{ fluid: 'molten.steel', name: 'Molten Steel', amount: 144, capacity: 16000 }]
const MACHINES = [
  { ...SOLIDIFIER, name: 'Basic Fluid Solidifier', id: 'gregtech:gt.blockmachines', meta: 521, recipes: 'Fluid Solidifier', recipeKey: 'gt.recipe.fluidsolidifier', tier: 'LV', inputSlots: 1, active: false, storedEU: 4000, inputVoltage: 32, dist: 3, covers: COVERS, tanks: SOLIDIFIER_TANKS },
  { ...EXTRACTOR, name: 'Basic Fluid Extractor', id: 'gregtech:gt.blockmachines', meta: 511, recipes: 'Fluid Extractor', recipeKey: 'gt.recipe.fluidextractor', tier: 'LV', inputSlots: 1, active: false, storedEU: 4000, inputVoltage: 32, dist: 5, tanks: [{ amount: 0, capacity: 16000 }] },
  {
    ...TOWER, name: 'Distillation Tower', id: 'gregtech:gt.blockmachines', meta: 1126, kind: 'multiblock', formed: true, recipes: 'Distillation Tower', recipeKey: 'gt.recipe.distillationtower', tier: 'HV', inputVoltage: 512, active: false, idleReason: 'Not enough output space', dist: 16,
    inputBuses: [{ x: -519, y: 69, z: 56, name: 'Input Bus (LV)', kind: 'input bus', slots: 4, usedSlots: 0, circuit: 9 }],
    inputHatches: [{ x: -517, y: 69, z: 56, name: 'Input Hatch (HV)', kind: 'input hatch', capacity: 16000, fluid: 'oil', fluidName: 'Oil', amount: 16000 }],
    outputHatches: [{ ...HATCH, name: 'Output Hatch (HV)', kind: 'output hatch', capacity: 16000, fluid: LIGHT, fluidName: 'Sulfuric Light Fuel', amount: 16000 }],
  },
]
const BLOCK = { air: false, solid: true, liquid: false, replaceable: false, hardness: 2, tileEntity: true, inventory: true }
// The data the output hatch stores itself: only here can be seen which fluid it is locked to
const HATCH_SAYS = ['Output Hatch', 'Stored Fluid: No Fluid', '0 L 16,000 L', 'Locked to fluid.gas_gas']
const HATCH_SAVED = {
  Inventory: [],
  lockedFluidName: 'gas_gas',
  mFacing: 5,
  mMode: 9,
  // Saved data is written in all sorts of ways: this one looks like an item in a tool result (id + English name) and
  // still mustn't be touched
  mDisplayed: { id: GT, meta: 32380, name: 'Basic Item Holder' },
  'gt.covers': [{ side: 4, item: { item: GT, meta: 32380, count: 1, name: 'Basic Item Holder' } }],
}

function setup(settings: { toolResultMaxChars?: number } = {}): AgentHarness {
  const tmp = tmpDir()
  const dir = writePackdata(path.join(tmp.dir, 'packdata'), { items: ITEMS, handlers: HANDLERS, recipes: RECIPES })
  const packdata = openPackData(dir)
  // This is how it is set when the brain starts: items and fluids are both called by their display names
  useLocalNames(packdata.items, packdata.fluids)
  const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir, packdata }), packdata, settings })
  const g = h.game.handlers
  g['world.machines'] = () => ({ machines: MACHINES, total: MACHINES.length })
  g['world.find'] = () => ({ matches: [], total: 0 })
  // The solidifier (with covers on two sides) and the super tank (a tank of chlorine) both count as containers
  g['world.containers'] = () => ({
    containers: [
      { ...SOLIDIFIER, id: 'gregtech:gt.blockmachines', name: 'Basic Fluid Solidifier', kind: 'machine', slots: 2, usedSlots: 0, items: [], covers: COVERS, tanks: SOLIDIFIER_TANKS },
      { ...SUPER_TANK, id: 'gregtech:gt.blockmachines', name: 'Super Tank I', kind: 'machine', slots: 2, usedSlots: 0, items: [], tanks: [{ fluid: 'chlorine', name: 'Chlorine', amount: 67000, capacity: 4000000 }] },
    ],
    total: 2,
    offset: 0,
  })
  // The mold (ring) is only in the cover on the solidifier's west side
  g['world.stock'] = (p) => ({
    containersLookedInto: 7,
    items: (p.items as { id: string; meta?: number }[]).map((q) =>
      q.id === GT && q.meta === 32322 ? { ...q, total: 1, places: [{ ...SOLIDIFIER, container: 'Basic Fluid Solidifier', kind: 'cover', cover: 'Basic Item Holder', side: 'west', count: 1 }] } : { ...q, total: 0, places: [] },
    ),
  })
  g['world.block'] = (p) => {
    const at = (b: { x: number; y: number; z: number }) => b.x === p.x && b.y === p.y && b.z === p.z
    if (at(SOLIDIFIER)) return { ...BLOCK, id: 'gregtech:gt.blockmachines', meta: 0, name: 'Basic Fluid Solidifier', covers: COVERS, tanks: SOLIDIFIER_TANKS }
    if (at(SUPER_TANK)) return { ...BLOCK, id: 'gregtech:gt.blockmachines', meta: 0, name: 'Super Tank I', tanks: [{ fluid: 'chlorine', name: 'Chlorine', amount: 67000, capacity: 4000000 }] }
    if (at(HATCH)) {
      const base = { ...BLOCK, id: 'gregtech:gt.blockmachines', meta: 0, name: 'Output Hatch (HV)', tanks: [{ amount: 0, capacity: 16000 }] }
      if (p.detail !== true) return base
      const detail = { ...base, class: 'gregtech.api.metatileentity.BaseMetaTileEntity', says: HATCH_SAYS }
      if (p.path === 'gt.covers') return { ...detail, path: 'gt.covers', saved: HATCH_SAVED['gt.covers'] }
      if (typeof p.path === 'string') return { ...detail, path: p.path, pathNotFound: true, saved: { Inventory: [], lockedFluidName: 'gas_gas' } }
      return { ...detail, saved: HATCH_SAVED }
    }
    const stone = { air: false, solid: true, liquid: false, replaceable: false, hardness: 1.5, tileEntity: false, inventory: false, id: 'minecraft:stone', meta: 0, name: 'Stone' }
    return p.detail === true ? { ...stone, detail: 'this block keeps no data of its own: its id and meta are all there is' } : stone
  }
  g['screen.open'] = () => ({ open: true, screen: 'Basic Item Holder', slotCount: 45, slots: [{ slot: 0, item: MOLD }] })
  return h
}

/** The model runs a program with run_program; returns the value it returned (JSON). */
async function program(h: AgentHarness, code: string): Promise<any> {
  const res = await ok(modelCalls(h, 'run_program', { code }))
  return JSON.parse(/^Returned: (.*)$/ms.exec(res)![1]!)
}

const COVER_NOTE =
  'What a cover holds is behind the cover\'s own screen, opened by sneaking and right-clicking that face: deposit_items / withdraw_items reach it with container {x, y, z, side, sneak: true}, open_screen with "at", "side" and sneak: true.'
const WEST = 'cover on its west face: Basic Item Holder [gregtech:gt.metaitem.01/32380], 1/9 slots used: 1× gregtech:gt.metaitem.01/32322 "Mold (Ring)"'
const SOUTH = 'cover on its south face: Basic Item Holder [gregtech:gt.metaitem.01/32380], 0/9 slots used: empty'

describe('what is inside covers', () => {
  it('Finding a mold that is in a cover on some face of a machine: find_in_containers says which machine, which face and which cover, and how to write the container to take it from; taken that way, the container the body gets has the face and "sneaking"', async ({ h }) => {
    const found = await modelCalls(h, 'find_in_containers', { items: [`${GT}/32322`], radius: 32 })
    assert.deepEqual(found.content.split('\n'), [
      'Looked into 7 container(s) within 32 blocks of you.',
      '- gregtech:gt.metaitem.01/32322 "Mold (Ring)": 1 in total',
      '  - (-525,70,41) Basic Fluid Solidifier, in the cover "Basic Item Holder" on its west face: 1 — container {x: -525, y: 70, z: 41, side: "west", sneak: true}',
      'A place "in the cover … on its … face" is behind the cover\'s own screen: withdraw_items / deposit_items take the container written after it.',
    ])
    // Fetch it as written, then put it back: container reaches the body unchanged with side and sneak
    const container = { ...SOLIDIFIER, side: 'west', sneak: true }
    await sends({ game: h.game, run: (tool, input) => modelCalls(h, tool, input) },
      ['withdraw_items', { container, items: [{ id: `${GT}/32322`, count: 1 }] }, { type: 'withdraw', dig: false, items: [{ id: GT, meta: 32322, count: 1 }] }],
      ['deposit_items', { container, items: [{ id: `${GT}/32322` }] }, { type: 'deposit', dig: false, items: [{ id: GT, meta: 32322 }] }])
    // A wrong side is stopped
    assert.equal((await modelCalls(h, 'withdraw_items', { container: { ...SOLIDIFIER, side: 'left' }, items: [{ id: `${GT}/32322` }] })).content, 'Invalid arguments for withdraw_items: container.side must be one of: down, up, north, south, west, east')
  })

  it("Without a range (looking over the whole base): a machine's own slots and the covers on its faces are different places, and the same place found in all four overlapping directions counts only once", async ({ h }) => {
    h.game.handlers['world.stock'] = () => ({
      containersLookedInto: 3,
      items: [{ id: GT, meta: 32322, total: 3, places: [
        { ...SOLIDIFIER, container: 'Basic Fluid Solidifier', kind: 'cover', cover: 'Basic Item Holder', side: 'west', count: 1 },
        { ...SOLIDIFIER, container: 'Basic Fluid Solidifier', kind: 'cover', cover: 'Basic Item Holder', side: 'south', count: 1 },
        { ...SOLIDIFIER, container: 'Basic Fluid Solidifier', kind: 'machine', count: 1 },
      ] }],
    })
    const places = await program(h, `const r = await tool('find_in_containers', { items: ['${GT}/32322'] }); return r.data.items[0].places.map((p) => [p.kind, p.side ?? null, p.count, p.cover ?? null])`)
    assert.deepEqual(places, [['cover', 'west', 1, 'Basic Item Holder'], ['cover', 'south', 1, 'Basic Item Holder'], ['machine', null, 1, null]])
  })

  it("Opening a cover's own screen: open_screen passes on which face, which point and whether to sneak to the body; when the block isn't given it says so", async ({ h }) => {
    await ok(modelCalls(h, 'open_screen', { at: SOLIDIFIER, side: 'west', sneak: true }), /^Screen "Basic Item Holder"/)
    await modelCalls(h, 'open_screen', { at: SOLIDIFIER, side: 'up', hit: { x: 0.5, y: 1, z: 0.25 } })
    assert.deepEqual(h.game.callsOf('screen.open'), [
      { bot: 'Alu', ...SOLIDIFIER, side: 'west', sneak: true, walkMs: 4000, waitMs: 4000 },
      { bot: 'Alu', ...SOLIDIFIER, side: 'up', hit: { x: 0.5, y: 1, z: 0.25 }, walkMs: 4000, waitMs: 4000 },
    ])
    assert.equal(await fails(modelCalls(h, 'open_screen', { side: 'west', sneak: true })), '"side" and "hit" say how to click a block: give the block as "at".')
  })

  it('Looking at a machine, at a stretch of containers and at the machines nearby: the covers on each face and what is in them are all listed, with how to reach them; the stock table counts what is in covers', async ({ h }) => {
    assert.deepEqual((await modelCalls(h, 'inspect_block', SOLIDIFIER)).content.split('\n'), [
      '(-525,70,41): gregtech:gt.blockmachines "Basic Fluid Solidifier" [solid, tileEntity, inventory] hardness 2',
      'tank: 144 of 16000 mB Molten Steel [fluid molten.steel]',
      WEST,
      SOUTH,
      COVER_NOTE,
    ])
    assert.deepEqual((await modelCalls(h, 'list_containers', { at: SOLIDIFIER, radius: 4 })).content.split('\n'), [
      'Within 4 blocks of (-525,70,41): 2 container(s).',
      '- (-525,70,41) Basic Fluid Solidifier [gregtech:gt.blockmachines] [machine] 0/2 slots used (tank: 144 of 16000 mB Molten Steel [fluid molten.steel]): empty',
      `  ${WEST}`,
      `  ${SOUTH}`,
      // Chlorine isn't in the recipe book: it has no display name, so the body's is used
      '- (-524,69,48) Super Tank I [gregtech:gt.blockmachines] [machine] 0/2 slots used (tank: 67000 of 4000000 mB Chlorine [fluid chlorine]): empty',
      COVER_NOTE,
    ])
    const machines = (await modelCalls(h, 'find_machines', { radius: 32 })).content.split('\n')
    assert.deepEqual(machines.slice(1, 6), [
      '- (-525,70,41) "Basic Fluid Solidifier": runs "流体固化器" recipes, tier LV, 1 input slot(s), has power (4000 EU stored), idle, 3 blocks away',
      '    tank: 144 of 16000 mB Molten Steel [fluid molten.steel]',
      `    ${WEST}`,
      `    ${SOUTH}`,
      '- (-527,70,41) "Basic Fluid Extractor": runs "流体提取机" recipes, tier LV, 1 input slot(s), has power (4000 EU stored), idle, 5 blocks away',
    ])
    assert.equal(machines[6], '    tank: empty (holds up to 16000 mB)')
    assert.equal(machines.at(-1), COVER_NOTE)
    // The stock table (a library function): a machine's own slots don't count, those in covers do, stating on which
    // side
    const stock = await program(h, `const r = await tool('list_stock', { at: ${JSON.stringify(SOLIDIFIER)}, radius: 4 }); return { text: r.text.split('\\n'), places: r.data.items[0].places }`)
    assert.deepEqual(stock.text, [
      'Looked into 0 chest(s) and drawer(s) and 2 cover(s) that hold items within 4 blocks of (-525,70,41) (the own slots of 2 machine(s) and drawer controller(s) not counted): 1 kind(s) of item. A place marked "cover <side>" is a cover on that face of the block there: withdraw_items with container {x, y, z, side, sneak: true}. 1 item(s), most first:',
      '- 1× Mold (Ring) [gregtech:gt.metaitem.01/32322]: (-525,70,41) cover west 1',
    ])
    assert.deepEqual(stock.places, [{ ...SOLIDIFIER, kind: 'cover', side: 'west', count: 1 }])
  })
})

describe('fluids', () => {
  it("In Chinese, fluids in a machine's status have the Chinese name from the game (石油, 含硫轻燃油), and the data a program gets keeps the English original; tanks and covers are complete in the data", async () => {
    setFallbackLanguage('zho')
    const h = setup()
    const tower = (await modelCalls(h, 'find_machines', { radius: 32 })).content.split('\n').slice(7, 12)
    assert.deepEqual(tower, [
      '- (-518,69,56) "蒸馏塔": multiblock, formed, runs "蒸馏塔" recipes, tier HV (512 V), idle (it says: Not enough output space), 16 blocks away',
      '    input bus (-519,69,56), 0/4 slots used, circuit 9',
      '    input hatch (-517,69,56), 16000/16000 mB 石油 [fluid oil]',
      '    output hatch (-518,70,58), 16000/16000 mB 含硫轻燃油 [fluid liquid_sufluriclight_fuel]',
      // Which recipe it is stuck at: the fluid in the input hatch and the circuit on the bus are above, and this
      // sentence is how to look it up with them
      '    the recipe it is on, with all it takes and gives: find_recipes {query: "oil", uses: true, way: "蒸馏塔", circuit: 9}',
    ])
    const data = await program(h, `const m = (await tool('find_machines', { radius: 32 })).data.machines; return { hatch: m[2].inputHatches[0], tank: m[0].tanks[0], cover: m[0].covers[0].items[0], block: (await tool('inspect_block', ${JSON.stringify(SUPER_TANK)})).data.tanks }`)
    assert.deepEqual(data, {
      hatch: { x: -517, y: 69, z: 56, name: 'Input Hatch (HV)', kind: 'input hatch', capacity: 16000, fluid: 'oil', fluidName: '石油', fluidEn: 'Oil', amount: 16000 },
      tank: { fluid: 'molten.steel', name: '熔融钢', en: 'Molten Steel', amount: 144, capacity: 16000 },
      cover: { id: `${GT}/32322`, count: 1, name: '模具（环）', en: 'Mold (Ring)' },
      // A fluid the local packdata doesn't have: the name is unchanged
      block: [{ fluid: 'chlorine', name: 'Chlorine', amount: 67000, capacity: 4000000 }],
    })
  })

  it('Fluids can be found by Chinese name, English name or internal name; it says that it is a fluid and how to look up recipes with it; NEI\'s "fluid display" item says which fluid it pictures; with one character wrong it gives similar names', async ({ h }) => {
    const HOW = 'A fluid is not an item: find_recipes takes it as "query" all the same, by its name or the internal name in the brackets: how it is made, and with "uses": true what takes it.'
    assert.deepEqual((await modelCalls(h, 'find_item', { query: '含硫轻燃油' })).content.split('\n'), [
      '"含硫轻燃油" matches 1 item(s), most alike first.',
      "- Sulfuric Light Fuel [NotEnoughItems:neiFluidDisplay/137] (含硫轻燃油): not an item you can hold — NEI's picture of the fluid Sulfuric Light Fuel [fluid liquid_sufluriclight_fuel]",
      'Fluids matching "含硫轻燃油" (1):',
      '- Sulfuric Light Fuel [fluid liquid_sufluriclight_fuel] (含硫轻燃油): 3 recipe(s) make it; used in 0',
      HOW,
    ])
    // English name, internal name
    for (const query of ['sulfuric light fuel', 'liquid_sufluriclight_fuel']) {
      assert.match((await modelCalls(h, 'find_item', { query })).content, /\n- Sulfuric Light Fuel \[fluid liquid_sufluriclight_fuel\] \(含硫轻燃油\): 3 recipe\(s\) make it; used in 0\n/)
    }
    // Both fluids of the same name are listed, each with how many recipes it has
    const steel = (await modelCalls(h, 'find_item', { query: '熔融钢' })).content.split('\n')
    assert.deepEqual(steel.slice(2, 5), [
      'Fluids matching "熔融钢" (2):',
      '- Molten Steel [fluid molten.steel] (熔融钢): 1 recipe(s) make it; used in 1',
      '- Molten Steel [fluid steel.molten] (熔融钢): 0 recipe(s) make it; used in 1',
    ])
    // The owner's case: remembered as "含硫轻燃料" (one character off)
    assert.equal(
      (await modelCalls(h, 'find_item', { query: '含硫轻燃料' })).content,
      'No item or fluid matches "含硫轻燃料". Names one or two characters away: Sulfuric Light Fuel [NotEnoughItems:neiFluidDisplay/137], Sulfuric Light Fuel [fluid liquid_sufluriclight_fuel]. Try fewer or other words: part of the Chinese name, of the English name, of the id, or an ore-dictionary name such as plateSteel.',
    )
  })

  it("Looking up recipes by fluid: how molten steel is made: which machine, what it takes, and how much is in the tank of the machine nearby now; of two fluids with the same name it has to choose; asked with NEI's fluid display item, the answer is about that fluid; recipes in which another mod draws the fluid as an item count too", async ({ h }) => {
    const made = (await modelCalls(h, 'find_recipes', { query: 'molten.steel' })).content.split('\n')
    assert.deepEqual(made.slice(0, 3), [
      "Molten Steel [fluid molten.steel] can be made 1 way(s), 1 recipe(s) in all. By way of making:",
      '1. 流体提取机 — 1 recipe(s); on Basic Fluid Extractor at (-527,70,41) LV',
      '   #0: 1× Steel Plate [gregtech:gt.metaitem.01/17305] → 144 mB Molten Steel — LV (30 EU/t), 1.2 s',
    ])
    // The name matches two fluids: both are listed with how many recipes each has, to choose from
    const both = await modelCalls(h, 'find_recipes', { query: '熔融钢' })
    assert.deepEqual([both.isError, both.content], [true, `2 things are named "熔融钢": Molten Steel [fluid molten.steel] (1 recipe(s) make it, 1 use it); Molten Steel [fluid steel.molten] (0 recipe(s) make it, 1 use it). Ask again with one of them as "query": the id/meta, or a fluid's internal name, from the brackets.`])
    // Asked with the id of the fluid display item (which is what searching the English name finds): the answer is
    // about that fluid
    const light = (await modelCalls(h, 'find_recipes', { query: `${NEI}/137` })).content.split('\n')
    assert.equal(light[0], "Sulfuric Light Fuel [fluid liquid_sufluriclight_fuel] can be made 1 way(s), 3 recipe(s) in all. (Sulfuric Light Fuel [NotEnoughItems:neiFluidDisplay/137] is NEI's picture of this fluid, not an item you can hold: this is about the fluid itself.) By way of making:")
    // Oil: GregTech's pages have no recipe that makes it, and another mod's page draws it as an item; it is found all
    // the same
    const oil = (await modelCalls(h, 'find_recipes', { query: '石油' })).content.split('\n')
    assert.match(oil[0]!, /^Oil \[fluid oil\] can be made 1 way\(s\), 1 recipe\(s\) in all\./)
    assert.equal(oil[1], '1. 抽油机 — 1 recipe(s)')
    // A fluid that doesn't exist
    assert.equal((await modelCalls(h, 'find_recipes', { query: '岩浆' })).content, `Nothing is named "岩浆". "query" takes an item id (id/meta), a Chinese or English name, a fluid's internal name, or a recipe # number; find_item searches by words and tooltip.`)
  })

  it('The fluid a recipe needs is no longer "can\'t be seen": how much molten steel is in the solidifier\'s tank now and how much a round takes is written truthfully; starting work by the recipe says how much is in the tank too; only when the body reported no tank does it say that none was reported', async ({ h }) => {
    const ring = (await modelCalls(h, 'find_recipes', { query: `${GT}/28305` })).content.split('\n')
    assert.deepEqual(ring.slice(1, 3), [
      '1. 流体固化器 — 1 recipe(s); on Basic Fluid Solidifier at (-525,70,41) LV',
      '   #1: 36 mB Molten Steel; needs Mold (Ring) [gregtech:gt.metaitem.01/32322] (stays in the machine, not used up) → 1× Steel Ring — LV (30 EU/t), 5 s [the tanks of the Basic Fluid Solidifier at (-525,70,41) now hold 144 mB Molten Steel (one round takes 36)]',
    ])
    // Starting: two rounds need 72 mB, and the tank has 144 now
    const started = await modelCalls(h, 'process_items', { machine: SOLIDIFIER, recipe: 1, rounds: 2, moldInside: true })
    assert.match(started.content, / This recipe also takes 72 mB Molten Steel in all, from inside the machine \(its tank, or a multiblock's input hatch\)\. Its tanks now hold 144 mB Molten Steel\.$/)
  })

  it('The body didn\'t report a machine\'s tanks: it says truthfully that they can\'t be read and points to how to see all its data, instead of saying "none"', async ({ h }) => {
    // The same solidifier, only this time the body gave no tanks
    const solidifier: Record<string, unknown> = { ...MACHINES[0]! }
    delete solidifier.tanks
    h.game.handlers['world.machines'] = () => ({ machines: [solidifier], total: 1 })
    h.game.handlers['world.block'] = () => ({ ...BLOCK, id: 'gregtech:gt.blockmachines', meta: 0, name: 'Basic Fluid Solidifier' })
    const blind = (await modelCalls(h, 'find_recipes', { query: `${GT}/28305` })).content.split('\n')[2]!
    assert.match(blind, / \[what the tanks of the Basic Fluid Solidifier at \(-525,70,41\) hold cannot be read; inspect_block with "detail" shows everything the machine keeps\]$/)
    assert.match((await modelCalls(h, 'process_items', { machine: SOLIDIFIER, recipe: 1, moldInside: true })).content, / What its tanks hold is not reported; inspect_block with "detail" shows everything the machine keeps\.$/)
  })

  it('Which recipe a machine is on now: filtering by way of making + the fluid that goes in + the circuit number leaves exactly that one, with all products and amounts; filtering by product and by ingredient works too', async ({ h }) => {
    // The query find_machines gives below the distillation tower, copied as it is
    const running = await program(h, `const r = await tool('find_recipes', { query: "oil", uses: true, way: "蒸馏塔", circuit: 9 }); return { text: r.text.split('\\n'), data: r.data }`)
    assert.deepEqual(running.text, [
      // Only the distillation tower uses oil, so the beginning needn't say "by" which way
      'Recipes that use Oil [fluid oil] with programmed circuit 9: 1 recipe(s).',
      '#3: 1000 mB Oil; needs programmed circuit 9 → 1000 mB Sulfuric Light Fuel, 1200 mB Refinery Gas — HV (480 EU/t), 3.2 s',
    ])
    assert.deepEqual(running.data, {
      fluid: { fluid: 'oil', name: 'Oil', en: 'Oil' },
      total: 1,
      page: 1,
      pages: 1,
      recipes: [{
        recipe: 3,
        way: '蒸馏塔',
        in: [{ id: 'gregtech:gt.integrated_circuit/9', name: 'Programmed Circuit', count: 0 }],
        out: [],
        fluidsIn: [{ fluid: 'oil', name: 'Oil', mb: 1000 }],
        fluidsOut: [{ fluid: LIGHT, name: 'Sulfuric Light Fuel', mb: 1000 }, { fluid: 'gas_gas', name: 'Refinery Gas', mb: 1200 }],
        eut: 480,
        ticks: 64,
      }],
    })
    // Without a circuit: oil has two in the distillation tower; the summary lists by way
    const uses = await program(h, `const r = await tool('find_recipes', { query: "石油", uses: true }); return [r.text.split('\\n')[0], r.text.split('\\n')[1], r.data.ways]`)
    assert.deepEqual(uses, ['Oil [fluid oil] is an ingredient of 2 recipe(s), in 1 way(s) (the same recipe can be listed more than once in the book):', '- 蒸馏塔: 2 recipe(s), e.g. makes Sulfuric Light Fuel', [{ way: '蒸馏塔', name: '蒸馏塔', recipes: 2 }]])
    // Looking from the product's side (find_recipes is in the tool list): two in the distillation tower with circuit
    // 9 give sulfuric light fuel, and filtering for ingredients containing "石油" (oil) leaves exactly that one
    const byProduct = (await modelCalls(h, 'find_recipes', { query: LIGHT, way: '蒸馏塔', circuit: 9 })).content.split('\n')
    // The tower nearby does this way: it is named, and each recipe says what its input hatches hold of the fluid it takes
    assert.deepEqual(byProduct.slice(0, 4), [
      'Sulfuric Light Fuel [fluid liquid_sufluriclight_fuel] with programmed circuit 9: 2 recipe(s) (3 recipe(s) in 1 way(s) without the filters).',
      '蒸馏塔: on Distillation Tower at (-518,69,56) HV',
      '#3: 1000 mB Oil; needs programmed circuit 9 → 1000 mB Sulfuric Light Fuel, 1200 mB Refinery Gas — HV (480 EU/t), 3.2 s [the input hatches of the Distillation Tower at (-518,69,56) now hold 16000 mB Oil (one round takes 1000)]',
      '#4: 1000 mB Heavy Oil; needs programmed circuit 9 → 450 mB Sulfuric Light Fuel — HV (480 EU/t), 3.2 s [the input hatches of the Distillation Tower at (-518,69,56) now hold 0 mB Heavy Oil (one round takes 1000)]',
    ])
    const narrowed = (await modelCalls(h, 'find_recipes', { query: LIGHT, circuit: 9, input: '石油' })).content.split('\n')
    assert.equal(narrowed[0], 'Sulfuric Light Fuel [fluid liquid_sufluriclight_fuel] with an ingredient containing "石油" with programmed circuit 9: 1 recipe(s) (3 recipe(s) in 1 way(s) without the filters).')
    assert.deepEqual(narrowed.filter((l) => l.startsWith('#')).map((l) => l.split(':')[0]), ['#3'])
    // A circuit number that doesn't match: none, stating how many there were before filtering
    assert.equal((await modelCalls(h, 'find_recipes', { query: LIGHT, circuit: 5 })).content.split('\n')[0], 'No recipe for Sulfuric Light Fuel [fluid liquid_sufluriclight_fuel] with programmed circuit 5: 3 recipe(s) in 1 way(s) without the filters ("蒸馏塔" (3)).')
  })

  it('Counting total materials with a fluid step: 5 steel rings need 180 mB of molten steel, and with the recipe that gives it named, it is multiplied down by mB: a round of the extractor gives 144, so 2 steel plates are melted (108 mB more than needed); a fluid without a named recipe is recorded as to be supplied, with which tank holds how much now; fluids with the same name can be told apart by the registry name', async ({ h }) => {
    // Computed from zero (without looking at stock): the solidifier's recipe is named for the steel ring and the
    // extractor's for the molten steel
    const sum = await program(h, `const r = await tool('total_materials', { query: '${GT}/28305', count: 5, stock: false, recipes: [1, 0] }); return { text: r.text.split('\\n'), data: r.data }`)
    assert.deepEqual(sum.text, [
      "For 5× Steel Ring [gregtech:gt.metaitem.01/28305]: 3 thing(s) to make in 3 wave(s) (2 named by you, 1 with only one recipe); 0 thing(s) NOT DECIDED.",
      'Storage was not looked into (stock: false): everything is counted from nothing.',
      'No raw material is needed.',
      'Missing capability:',
      // Steel plates have only one recipe: cast from the other fluid called "Molten Steel" (Tinkers'), which isn't
      // the one the extractor makes, so it has to be supplied
      "- fluids to supply (a fluid is made only by a recipe you name or one the base methods record for it): 288 mB Molten Steel [fluid steel.molten] (no machine tank here holds any that can be read)",
      '- needed at hand but not used up, one of each: Mold (Ring) [gregtech:gt.metaitem.01/32322]',
      'Jobs, 3, by when they can start and by way:',
      'Wave 1 — these take only raw materials and what is in storage:',
      '- 流体固化器 (1 job(s)) — on Basic Fluid Solidifier at (-525,70,41) LV',
      '  - #6 × 2 → 2× Steel Plate [gregtech:gt.metaitem.01/17305] [only recipe]',
      'Wave 2 — these take things made in wave 1 (or earlier):',
      '- 流体提取机 (1 job(s)) — on Basic Fluid Extractor at (-527,70,41) LV',
      '  - #0 × 2 → 288 mB Molten Steel [fluid molten.steel]; 108 left over [named by you]',
      'Wave 3 — these take things made in wave 2 (or earlier):',
      '- 流体固化器 (1 job(s)) — on Basic Fluid Solidifier at (-525,70,41) LV',
      // The ring's id is in the first line; the two fluids share a name and each keeps its own
      '  - #1 × 5 → 5× Steel Ring [named by you]',
    ])
    assert.deepEqual(sum.data.steps, [
      { recipe: 6, way: '流体固化器', rounds: 2, makes: { id: `${GT}/17305`, name: 'Steel Plate', count: 2 }, needed: 2, rule: 'only', wave: 1, level: 2 },
      { recipe: 0, way: '流体提取机', rounds: 2, makes: { fluid: 'molten.steel', name: 'Molten Steel', count: 288 }, needed: 180, rule: 'named', wave: 2, level: 1 },
      { recipe: 1, way: '流体固化器', rounds: 5, makes: { id: `${GT}/28305`, name: 'Steel Ring', count: 5 }, needed: 5, rule: 'named', wave: 3, level: 0 },
    ])
    assert.deepEqual([sum.data.raw, sum.data.fluids], [[], [{ fluid: 'steel.molten', name: 'Molten Steel', mb: 288 }]])
    // Only the solidifier's recipe is named: nobody said where the molten steel comes from, so it is a fluid to
    // supply; the solidifier's tank has 144 mB now, which is stated
    const only = await program(h, `const r = await tool('total_materials', { query: '${GT}/28305', count: 5, stock: false, recipes: [1] }); return [r.text.split('\\n').find((line) => line.startsWith('- fluids')), r.data.fluids]`)
    assert.deepEqual(only, [
      "- fluids to supply (a fluid is made only by a recipe you name or one the base methods record for it): 180 mB Molten Steel [fluid molten.steel] (tanks here hold 144 mB in Basic Fluid Solidifier at (-525,70,41) LV)",
      [{ fluid: 'molten.steel', name: 'Molten Steel', mb: 180 }],
    ])
    // The target itself is a fluid: the amount is in mB
    const liquid = await program(h, `const r = await tool('total_materials', { query: 'molten.steel', count: 1000, stock: false, recipes: [0] }); return [r.text.split('\\n')[0], r.text.split('\\n').at(-1), r.data.target]`)
    assert.deepEqual(liquid, [
      "For 1000 mB Molten Steel [fluid molten.steel]: 2 thing(s) to make in 2 wave(s) (1 named by you, 1 with only one recipe); 0 thing(s) NOT DECIDED.",
      '  - #0 × 7 → 1008 mB Molten Steel [fluid molten.steel]; 8 left over [named by you]',
      { fluid: 'molten.steel', name: 'Molten Steel', count: 1000 },
    ])
  })
})

describe("all of a block's data (inspect_block's detail)", () => {
  it('Looking into why an output hatch is empty and still says "not enough output space": what it says itself and all the data in its save are given as they are (the locked fluid is in there), with the display names of internal names; path looks at only a part', async ({ h }) => {
    assert.equal(await ok(modelCalls(h, 'inspect_block', HATCH)), '(-518,70,58): gregtech:gt.blockmachines "Output Hatch (HV)" [solid, tileEntity, inventory] hardness 2\ntank: empty (holds up to 16000 mB)')
    const detail = await modelCalls(h, 'inspect_block', { ...HATCH, detail: true })
    assert.deepEqual(detail.content.split('\n'), [
      '(-518,70,58): gregtech:gt.blockmachines "Output Hatch (HV)" [solid, tileEntity, inventory] hardness 2',
      'tank: empty (holds up to 16000 mB)',
      'What it says of itself (as to a scanner):',
      '  Output Hatch',
      '  Stored Fluid: No Fluid',
      '  0 L 16,000 L',
      '  Locked to fluid.gas_gas',
      'GregTech fluid units: 1 L = 1 mB (millibucket, not millilitre); 1 bucket = 1000 mB = 1000 GT L. Thus 200 L/s means 200 mB/s, not 200,000 mB/s. L/sec and L/s are the same; /t uses a nominal 20 ticks/s. A pipe rating is not measured flow.',
      'Its own saved data, whole (class gregtech.api.metatileentity.BaseMetaTileEntity); the keys are its internal names, the values raw:',
      '  Inventory: []',
      '  lockedFluidName: "gas_gas"',
      '  mFacing: 5',
      '  mMode: 9',
      '  mDisplayed: {"id":"gregtech:gt.metaitem.01","meta":32380,"name":"Basic Item Holder"}',
      '  gt.covers: [{"side":4,"item":{"item":"gregtech:gt.metaitem.01","meta":32380,"count":1,"name":"Basic Item Holder"}}]',
      // The original text isn't changed by a character; internal names whose display names can be found are listed at
      // the end
      'Names in the above, as the game shows them: fluid.gas_gas = Refinery Gas; gas_gas = Refinery Gas',
    ])
    assert.deepEqual(h.game.callsOf('world.block').at(-1), { bot: 'Alu', ...HATCH, detail: true })
    // Looking at just a part
    const part = await modelCalls(h, 'inspect_block', { ...HATCH, path: 'gt.covers' })
    const partLines = part.content.split('\n')
    assert.deepEqual(partLines.slice(partLines.findIndex((line) => line.startsWith('Its saved data under'))), [
      'Its saved data under "gt.covers":',
      '  [0]: {"side":4,"item":{"item":"gregtech:gt.metaitem.01","meta":32380,"count":1,"name":"Basic Item Holder"}}',
      'Names in the above, as the game shows them: fluid.gas_gas = Refinery Gas',
    ])
    assert.deepEqual(h.game.callsOf('world.block').at(-1), { bot: 'Alu', ...HATCH, detail: true, path: 'gt.covers' })
    // The path doesn't exist: say so and give the top level
    const wrong = (await modelCalls(h, 'inspect_block', { ...HATCH, path: 'nope' })).content.split('\n')
    const wrongStart = wrong.findIndex((line) => line.startsWith('There is nothing at'))
    assert.deepEqual(wrong.slice(wrongStart, wrongStart + 3), ['There is nothing at "nope" in its saved data. Its top level:', '  Inventory: []', '  lockedFluidName: "gas_gas"'])
    // A block without data of its own
    assert.equal((await modelCalls(h, 'inspect_block', { x: 0, y: 60, z: 0, detail: true })).content, '(0,60,0): minecraft:stone "Stone" [solid] hardness 1.5\nIt keeps no data of its own (this block keeps no data of its own: its id and meta are all there is).')
  })

  it('A program gets the same data with no key missing and nothing changed: a loop can scan one setting over a stretch of machines', async ({ h }) => {
    const got = await program(h, `const r = await tool('inspect_block', { x: ${HATCH.x}, y: ${HATCH.y}, z: ${HATCH.z}, detail: true }); return { locked: r.data.saved.lockedFluidName, keys: Object.keys(r.data.saved), says: r.data.says, cover: r.data.saved['gt.covers'][0].item, shown: r.data.saved.mDisplayed, name: r.data.name }`)
    assert.deepEqual(got, {
      locked: 'gas_gas',
      keys: ['Inventory', 'lockedFluidName', 'mFacing', 'mMode', 'mDisplayed', 'gt.covers'],
      says: HATCH_SAYS,
      // What is in the saved data stays as it is: names are still the body's, neither replaced by the local ones nor
      // given an extra en
      cover: { item: GT, meta: 32380, count: 1, name: 'Basic Item Holder' },
      shown: { id: GT, meta: 32380, name: 'Basic Item Holder' },
      name: 'Output Hatch (HV)',
    })
  })

  it('The saved data is more than a result can hold: as many entries as fit, saying how long it is in all and how long each entry is, so one can be picked to look into with path; the data a program gets is complete all the same', async () => {
    const h = setup({ toolResultMaxChars: 900 })
    const big = { mMode: 9, Inventory: Array.from({ length: 30 }, (_, n) => ({ item: 'minecraft:cobblestone', meta: 0, count: 64, name: 'Cobblestone', Slot: n })), lockedFluidName: 'gas_gas' }
    h.game.handlers['world.block'] = (p) => ({ ...BLOCK, id: 'gregtech:gt.blockmachines', meta: 0, name: 'Output Hatch (HV)', ...(p.detail === true ? { class: 'X', saved: big, savedCut: true } : {}) })
    const res = await modelCalls(h, 'inspect_block', { ...HATCH, detail: true })
    const lines = res.content.split('\n')
    assert.ok(res.content.length <= 900, `the result is ${res.content.length} characters`)
    const whole = JSON.stringify(big.Inventory).length + '  Inventory: '.length
    assert.equal(lines[1], 'Its own saved data, whole (class X); the keys are its internal names, the values raw:')
    assert.equal(lines[2], `It is ${whole + 28 + 10 + 3} characters, more than fits here. One part of it whole: give one of these as "path" (path: characters) — Inventory: ${whole}, lockedFluidName: 28, mMode: 10.`)
    // The item that fits is given; the one that doesn't gets its beginning with its length stated
    assert.equal(lines[3], '  mMode: 9')
    assert.match(lines[4]!, new RegExp(`^  Inventory: \\[\\{"item":"minecraft:cobblestone".*… \\(cut: ${whole} characters\\)$`))
    assert.deepEqual(lines.slice(5), ['… 1 more key(s) not shown.', 'Where an entry says "ask for this path" or "more entr(ies)", that part was left out: give it as "path" (written like gt.covers or Inventory[3].tag).', 'Names in the above, as the game shows them: gas_gas = Refinery Gas'])
    assert.equal(await program(h, `return (await tool('inspect_block', { x: 1, y: 2, z: 3, detail: true })).data.saved.Inventory.length`), 30)
  })
})

describe('ordering by query: order_items, list_offers', () => {
  const terminal = { x: 5, y: 64, z: 9, side: 'north' }
  /** What an order task has beside the call's parameters: the query is read here and the body gets the thing. */
  const ORDER = { type: 'order', dig: false, query: undefined }
  const calls = (h: AgentHarness) => ({ game: h.game, run: (tool: string, input: unknown) => modelCalls(h, tool, input) })
  /** The order is refused with this answer, and no task starts. */
  async function refused(h: AgentHarness, query: string, answer: string | RegExp): Promise<void> {
    const res = await modelCalls(h, 'order_items', { at: terminal, query, count: 2 })
    assert.equal(res.isError, true, res.content)
    if (typeof answer === 'string') assert.equal(res.content, answer)
    else assert.match(res.content, answer)
    assert.equal(h.game.callsOf('task.start').length, 0)
  }

  it('order_items by an item id: "mod:name/meta" is that item, "mod:name/*" any meta of the id, and an id alone is meta 0, taken when the item table has it under meta 0 only', async ({ h }) => {
    await sends(
      calls(h),
      ['order_items', { at: terminal, query: `${GT}/28305`, count: 2 }, { ...ORDER, item: { id: GT, meta: 28305 } }],
      ['order_items', { at: terminal, query: `${GT}/*`, count: 2, quoteOnly: true }, { ...ORDER, item: { id: GT } }],
      ['order_items', { at: terminal, query: 'minecraft:stick', count: 1 }, { ...ORDER, item: { id: 'minecraft:stick', meta: 0 } }],
    )
  })

  it('order_items by an id alone that has items under other metas: it is refused with some of the metas, before any task starts', async ({ h }) => {
    await refused(
      h,
      GT,
      `"query": "${GT}" needs its meta: that id has 4 item(s), under meta 17305, 28305, 32322, 32380. Write "${GT}/<meta>" (find_item gives the meta), or "${GT}/*" where any of them will do.`,
    )
  })

  it("order_items by an item's name: a name only one item has, in either language, is that item with its meta", async ({ h }) => {
    await sends(
      calls(h),
      ['order_items', { at: terminal, query: 'Steel Ring', count: 2 }, { ...ORDER, item: { id: GT, meta: 28305 } }],
      ['order_items', { at: terminal, query: ' 钢环 ', count: 3 }, { ...ORDER, item: { id: GT, meta: 28305 } }],
    )
  })

  it("order_items by a fluid's internal name: the body gets the fluid, and count is its mB", async ({ h }) => {
    await sends(
      calls(h),
      ['order_items', { at: terminal, query: 'molten.steel', count: 1440 }, { ...ORDER, fluid: 'molten.steel' }],
      ['order_items', { at: terminal, query: ' gas_gas ', count: 1000 }, { ...ORDER, fluid: 'gas_gas' }],
    )
  })

  it("order_items by the id of NEI's picture of a fluid: the fluid is what is ordered", async ({ h }) => {
    await sends(calls(h), ['order_items', { at: terminal, query: `${NEI}/137`, count: 1000 }, { ...ORDER, fluid: LIGHT }])
  })

  it("order_items by a fluid's name: a name only one fluid has is that fluid, by its internal name", async ({ h }) => {
    await sends(
      calls(h),
      ['order_items', { at: terminal, query: 'Refinery Gas', count: 1000 }, { ...ORDER, fluid: 'gas_gas' }],
      ['order_items', { at: terminal, query: '炼油气', count: 1000 }, { ...ORDER, fluid: 'gas_gas' }],
    )
  })

  it('order_items by a name that fits several things: it is refused with the list of them and how to write each, and no task starts', async ({ h }) => {
    // Two fluids are called "Molten Steel"
    await refused(h, 'Molten Steel', /^2 things are named "Molten Steel": Molten Steel \[fluid molten\.steel\] \(1 recipe\(s\) make it, 1 use it\); Molten Steel \[fluid steel\.molten\] \(0 recipe\(s\) make it, 1 use it\)\. Ask again with one of them as "query": the id\/meta, or a fluid's internal name, from the brackets\.$/)
    // Part of a name several things have; NEI's picture of a fluid is not listed beside the fluid
    await refused(h, 'steel', /^4 things match "steel": Steel Plate \[gregtech:gt\.metaitem\.01\/17305\]; Steel Ring \[gregtech:gt\.metaitem\.01\/28305\]; Molten Steel \[fluid molten\.steel\] [^;]*; Molten Steel \[fluid steel\.molten\] [^;]*\. Ask again with one of them as "query": /)
  })

  it('order_items by a name nothing has, or by a recipe number: it is refused and no task starts', async ({ h }) => {
    await refused(h, 'no such thing', /^Nothing is named "no such thing"\./)
    await refused(h, '#1', '"#1" is a number, not a thing: "query" takes an item id (id/meta), a Chinese or English name, or a fluid\'s internal name.')
  })

  it('list_offers: "query" reaches the body as its match; "limit" is the page size and "page" counts in pages of that size, 40 by default', async ({ h }) => {
    h.game.handlers['order.offers'] = () => ({ kind: 'me_terminal', total: 0, arrives: { where: 'network' }, offers: [] })
    const asked = async (input: object): Promise<unknown> => {
      await ok(modelCalls(h, 'list_offers', { at: terminal, ...input }))
      return h.game.callsOf('order.offers').at(-1)
    }
    assert.deepEqual(await asked({}), { bot: 'Alu', ...terminal, offset: 0, limit: 40 })
    assert.deepEqual(await asked({ page: 3 }), { bot: 'Alu', ...terminal, offset: 80, limit: 40 })
    assert.deepEqual(await asked({ query: ' plate ', page: 2 }), { bot: 'Alu', ...terminal, match: 'plate', offset: 40, limit: 40 })
    assert.deepEqual(await asked({ query: 'plate', limit: 15, page: 3 }), { bot: 'Alu', ...terminal, match: 'plate', offset: 30, limit: 15 })
    // A page larger than the most one request gives is not asked of the body
    await fails(modelCalls(h, 'list_offers', { at: terminal, limit: 101 }), /^Invalid arguments for list_offers: limit /)
    assert.equal(h.game.callsOf('order.offers').length, 4)
  })
})
