import { test } from 'vitest'
import assert from 'node:assert/strict'
import { decodePlan, encodePlan, PlanShareError, sharePlan, sharedPlanName } from '../src/planner/share.ts'
import type { PlanGraph } from '../src/planner/share.ts'
import { CRAFTING } from '../src/planner/catalog.ts'

type Slot = { kind: 'item'; id: string; meta: number; n: number; g?: number } | { kind: 'ore'; ore: string; n: number; any: [string, number][]; more: number }
interface Made { in?: Slot[]; out?: { id: string; meta: number; n: number; chance?: number }[]; fin?: { f: string; mb: number }[]; fout?: { f: string; mb: number }[]; eut?: number; width?: number; gregtech?: boolean }

const resource = (id: string, meta: number) => (meta === 0 ? id : `${id}@${meta}`)

/** A native recipe as describe returns one: the planner's own inputs and outputs, and the local snapshot they came from. */
function recipe(id: string, handler: string, made: Made) {
  const slots = made.in ?? [], out = made.out ?? [], fin = made.fin ?? [], fout = made.fout ?? []
  return {
    id, name: id, kind: 'gregtech_machine', machineType: handler, minimumTier: 'ULV', durationTicks: 100, eut: made.eut ?? 2,
    inputs: [
      ...slots.map(slot => slot.kind === 'item'
        ? { kind: 'item', id: resource(slot.id, slot.meta), amount: Math.max(1, slot.n), consumed: slot.n !== 0 }
        : { kind: 'item', id: `oredict:${slot.ore}`, amount: slot.n, consumed: true, alternatives: slot.any.map(([item, meta]) => ({ kind: 'item', id: resource(item, meta) })) }),
      ...fin.map(fluid => ({ kind: 'fluid', id: fluid.f, amount: fluid.mb })),
    ],
    outputs: [...out.map(stack => ({ kind: 'item', id: resource(stack.id, stack.meta), amount: stack.n })), ...fout.map(fluid => ({ kind: 'fluid', id: fluid.f, amount: fluid.mb }))],
    metadata: { localBinding: { snapshot: {
      handler: { key: handler, name: handler, mod: 'gregtech', machines: [], grid: handler === CRAFTING, gregtech: made.gregtech ?? handler.startsWith('gt.') },
      in: slots, out, fin, fout, ...(made.width !== undefined ? { width: made.width, height: made.width } : {}),
    } } },
  }
}
const node = (id: string, recipeId: string, more: Record<string, unknown> = {}) => ({ id, recipeId, machineCount: 1, parallel: 1, overclockTier: 'LV', enabled: true, position: { x: 0, y: 0 }, ...more })
const edge = (id: string, source: string, target: string, kind: string, resourceId: string, handles: { sourceHandle?: string; targetHandle?: string } = {}) => ({ id, source, target, resourceKind: kind, resourceId, ...handles })
const project = (more: Record<string, unknown>) => ({ schemaVersion: 1, id: 'p', name: 'Plan', solveMode: true, planMode: true, recipes: [], nodes: [], storages: [], edges: [], fuelProfiles: [], ...more })

const GT = 'gregtech:gt.metaitem.01'
const cobble = recipe('cobble', 'gt.recipe.macerator', { in: [{ kind: 'item', id: 'minecraft:cobblestone', meta: 32767, n: 1 }], out: [{ id: GT, meta: 2299, n: 1 }] })

test('one macerator comes out as the planner itself saves that card', () => {
  const shared = sharePlan('pp_1', project({ name: 'Alpha "proof"', solveMode: false, planMode: false, recipes: [cobble],
    nodes: [node('mac', 'cobble', { machineHandlerId: 'macerator', position: { x: 70.4, y: 80 } })] }),
  { places: { mac: [{ x: 189, y: 58, z: -614, facing: 3 }] } })
  const [card] = shared.graph.nodes
  assert.match(String(card!.id), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.deepEqual({ ...card, id: 'id' }, {
    id: 'id', x: 70, y: 80, machine: 'item:gregtech:gt.blockmachines:301',
    // The planner's own card for this recipe names the page "gt.recipe.category.macerator_recycling"; the local data
    // knows only the recipe map, which the notes say.
    recipeId: {
      handlerName: 'gt.recipe.macerator',
      ingredients: [{ Count: 1, Damage: 0, strId: 'minecraft:cobblestone' }],
      result: { Count: 0, Damage: 2299, strId: GT },
    },
    handlerRecipeIndex: 0, machineCount: 1, machineCountFixed: true,
    machineConfig: { profile: 'gregtech:unified', settings: { voltage: 'LV' } },
    worldLinks: [[0, 189, 58, -614, 3]],
  })
  assert.deepEqual({ ...shared.graph, nodes: [] }, { balanceMode: 'AUTO', zoom: 1, panX: 0, panY: 0, name: 'Alpha \'proof\'', nodes: [], edges: [], notes: [], groups: [], drawers: [] })
  assert.equal(shared.cards, 1)
  assert.equal(shared.ghosts, 1)
  assert.match(shared.notes.join('\n'), /Card\(s\) mac: GregTech files some recipes of this machine.*opens empty/)
  assert.deepEqual(decodePlan(shared.data), shared.graph)
  assert.equal(sharePlan('pp_1', project({ recipes: [cobble], nodes: [node('mac', 'cobble', { machineHandlerId: 'macerator' })] })).graph.nodes[0]!.id, card!.id, 'the same plan and node give the same id')
})

test('a plan that solves its counts leaves them to the planner unless one is pinned', () => {
  const plan = (more: Record<string, unknown>) => sharePlan('pp_1', project({ recipes: [cobble], nodes: [node('mac', 'cobble', { machineHandlerId: 'macerator', machineCount: 7, ...more })] })).graph.nodes[0]!
  assert.equal(plan({}).machineCount, 1)
  assert.equal(plan({}).machineCountFixed, undefined)
  const pinned = plan({ solvePin: 3.6, solvePinExact: true, overclockTier: 'HV' })
  assert.deepEqual([pinned.machineCount, pinned.machineCountFixed, pinned.machineCountExact], [4, true, true])
  assert.deepEqual(pinned.machineConfig, { profile: 'gregtech:unified', settings: { voltage: 'HV', machines: 4 } })
  assert.equal(pinned.machine, 'item:gregtech:gt.blockmachines:303', 'the third block of the family in number order')
})

/** An ore line: a steam grinder that shares its time between two recipes, a purifier that takes water, a separator. */
function oreLine() {
  const crush = recipe('crush', 'gt.recipe.macerator', { in: [{ kind: 'item', id: 'gregtech:gt.metaitem.03', meta: 5830, n: 1 }], out: [{ id: GT, meta: 5830, n: 2 }, { id: GT, meta: 2299, n: 1, chance: 0.5 }] })
  const grind = recipe('grind', 'gt.recipe.macerator', { in: [{ kind: 'item', id: GT, meta: 6830, n: 1 }], out: [{ id: GT, meta: 4830, n: 1 }] })
  const wash = recipe('wash', 'gt.recipe.simplewasher', { in: [{ kind: 'item', id: 'gregtech:gt.integrated_circuit', meta: 1, n: 0 }, { kind: 'item', id: GT, meta: 5830, n: 1 }], fin: [{ f: 'water', mb: 100 }], out: [{ id: GT, meta: 6830, n: 1 }] })
  const spin = recipe('spin', 'gt.recipe.centrifuge', { in: [{ kind: 'item', id: GT, meta: 4830, n: 1 }], out: [{ id: GT, meta: 2054, n: 1, chance: 0.1111 }, { id: GT, meta: 2830, n: 1 }] })
  const steam = { machineConfigTiers: { machineParallel: 'fixed-8', steamPressure: 'high' }, overclockTier: 'ULV' }
  return project({
    name: 'ore line', recipes: [crush, grind, wash, spin],
    nodes: [
      node('grinder', 'crush', { machineHandlerId: 'steam-grinder', extraRecipes: [{ recipeId: 'grind' }], ...steam }),
      node('washer', 'wash', { machineHandlerId: 'steam-purifier', position: { x: 200, y: 0 }, ...steam }),
      node('sep', 'spin', { machineHandlerId: 'steam-separator', position: { x: 400, y: 0 }, ...steam }),
    ],
    storages: [
      { id: 'ore', kind: 'item', resourceId: 'gregtech:gt.metaitem.03@5830', targetMode: 'ignore', position: { x: -200, y: 0 } },
      { id: 'water', kind: 'fluid', resourceId: 'water', targetMode: 'ignore', position: { x: 100, y: 200 } },
      { id: 'dust', kind: 'item', resourceId: `${GT}@2830`, drainMode: 'product', targetPerSecond: 1, targetMode: 'exact', position: { x: 600, y: 0 } },
      { id: 'spare', kind: 'item', resourceId: 'minecraft:stone', position: { x: 0, y: 400 } },
    ],
    edges: [
      edge('e0', 'ore', 'grinder', 'item', 'gregtech:gt.metaitem.03@5830'),
      edge('e1', 'grinder', 'washer', 'item', `${GT}@5830`),
      edge('e2', 'washer', 'grinder', 'item', `${GT}@6830`, { targetHandle: `r1:input:item:${GT}%406830` }),
      edge('e3', 'grinder', 'sep', 'item', `${GT}@4830`, { sourceHandle: `r1:output:item:${GT}%404830` }),
      edge('e4', 'water', 'washer', 'fluid', 'water'),
      edge('e5', 'sep', 'dust', 'item', `${GT}@2830`),
    ],
  })
}

test('a line with a fluid, a shared machine, drawers and spots', () => {
  const shared = sharePlan('pp_2', oreLine(), {
    machines: { grinder: 1, 'grinder#r1': 2, washer: 0.05, sep: 4.76 },
    places: { grinder: [{ x: 10, y: 64, z: 0 }, { x: 20, y: 64, z: 0, facing: 2 }, { x: 30, y: 64, z: 0 }], sep: [{ x: 0, y: 70, z: 9, dim: -1 }] },
  })
  const graph = shared.graph
  const [crush, grind, wash, spin] = graph.nodes as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]
  assert.deepEqual([shared.cards, shared.wires, shared.drawers, shared.ghosts], [4, 3, 3, 4])
  assert.deepEqual(graph.nodes.map(card => card.machine), [31041, 31041, 31082, 31080].map(meta => `item:gregtech:gt.blockmachines:${meta}`))
  assert.deepEqual(crush.machineConfig, { profile: 'gregtech:unified', settings: { gt_multiblock: true, 'machine:machineParallel': 'fixed-8', 'machine:steamPressure': 'high' } })
  // Every slot NEI shows is an ingredient, the circuit that is not used up too; only what is used up is a port.
  assert.deepEqual((wash.recipeId as { ingredients: unknown[] }).ingredients, [
    { Count: 1, Damage: 1, strId: 'gregtech:gt.integrated_circuit' }, { Count: 1, Damage: 5830, strId: GT }, { Count: '100L', gtFluidName: 'water' }])
  assert.deepEqual(graph.edges.map(wire => [wire.src, wire.dst, wire.srcOut, wire.dstIn]), [
    [crush.id, wash.id, 0, 0], [wash.id, grind.id, 0, 0], [grind.id, spin.id, 0, 0]])
  assert.deepEqual(crush.worldLinks, [[0, 10, 64, 0, 0], [0, 20, 64, 0, 2], [0, 30, 64, 0, 0]])
  assert.equal(grind.worldLinks, undefined)
  assert.deepEqual(spin.worldLinks, [[-1, 0, 70, 9, 0]])
  assert.deepEqual(graph.groups.map(({ id: _id, ...group }) => group), [{
    type: 'machine_group', x: 0, y: 0, header: 'Shared machine', machineCapacity: 0, pinned: false,
    sections: [crush.id, grind.id], nodeIds: [crush.id, grind.id],
    width: 300, height: 200, color: 0x7f7f7f7f, collapsed: false, clampNodes: false, coverChildren: false, children: {},
  }])
  assert.deepEqual(graph.drawers.map(({ id: _id, ...drawer }) => drawer), [
    { x: -200, y: 0, kind: 'SOURCE', rule: 'ANY', rate: 0, resourceKey: 'item:gregtech:gt.metaitem.03:5830', label: 'gregtech:gt.metaitem.03', links: [{ nodeId: crush.id, portIndex: 0 }], takers: [] },
    { x: 100, y: 200, kind: 'SOURCE', rule: 'ANY', rate: 0, resourceKey: 'fluid:water', label: 'water', links: [{ nodeId: wash.id, portIndex: 1 }], takers: [] },
    // By the resource, not by where the plan lists it: the second output of the local data's centrifuge recipe.
    { x: 600, y: 0, kind: 'PRODUCT', rule: 'EXACTLY', rate: 1, resourceKey: `item:${GT}:2830`, label: GT, links: [{ nodeId: spin.id, portIndex: 1 }], takers: [] },
  ])
  const notes = shared.notes.join('\n')
  assert.match(notes, /Card\(s\) grinder, grinder#r1: GregTech files some recipes/)
  assert.match(notes, /Card sep \(gt\.recipe\.centrifuge\) has several outputs.*may sit on another output/)
  assert.deepEqual(decodePlan(encodePlan(graph)), graph)
  assert.deepEqual(decodePlan(shared.data) as PlanGraph, graph)
})

test('the NEI page and the game\'s output order are used where the local data records them', () => {
  const line = oreLine()
  for (const made of line.recipes as ReturnType<typeof recipe>[]) Object.assign(made.metadata.localBinding.snapshot, { key: made.id })
  const pages: Record<string, { category?: string | null; out?: (number | null)[]; fout?: (number | null)[] }> = {
    crush: { category: 'gt.recipe.macerator', out: [0, 1], fout: [] },
    grind: { category: 'gt.recipe.category.macerator_recycling', out: [0], fout: [] },
    wash: { category: null, out: [0], fout: [] },
    // The local data lists the galena dust second; the game lists it first.
    spin: { category: 'gt.recipe.centrifuge', out: [1, 0], fout: [] },
  }
  const shared = sharePlan('pp_2', line, { gamePage: key => pages[key] })
  const [crush, grind, wash, spin] = shared.graph.nodes as [Record<string, { handlerName: string; result: unknown }>, Record<string, { handlerName: string }>, Record<string, { handlerName: string }>, Record<string, { handlerName: string; result: unknown }>]
  assert.deepEqual([crush, grind, wash, spin].map(card => card.recipeId!.handlerName), ['gt.recipe.macerator', 'gt.recipe.category.macerator_recycling', 'gt.recipe.simplewasher', 'gt.recipe.centrifuge'])
  assert.deepEqual(spin.recipeId!.result, { Count: 0, Damage: 2830, strId: GT }, 'the product NEI names the recipe by is the game\'s first')
  assert.deepEqual((shared.graph.drawers[2] as { links: unknown }).links, [{ nodeId: spin.id, portIndex: 0 }])
  const notes = shared.notes.join('\n')
  assert.doesNotMatch(notes, /GregTech files some recipes|has several outputs/)
  assert.match(notes, /Card\(s\) grinder#r1: NEI lists the recipe on a page of its own/)

  pages.spin = { category: 'gt.recipe.centrifuge', out: [null, null], fout: [] }
  const unstable = sharePlan('pp_2', line, { gamePage: key => pages[key] })
  assert.deepEqual((unstable.graph.drawers[2] as { links: unknown }).links, [{ nodeId: (unstable.graph.nodes[3] as { id: string }).id, portIndex: 1 }])
  assert.match(unstable.notes.join('\n'), /Card sep \(gt\.recipe\.centrifuge\) has several outputs.*may sit on another output/)
})

test('what cannot be written is left out and named, never guessed', () => {
  const bee = recipe('bee', 'bees', { out: [{ id: 'Forestry:beeCombs', meta: 0, n: 1 }], gregtech: false })
  ;(bee.metadata.localBinding.snapshot as Record<string, unknown>).natural = 'forestry.speciesForest'
  Object.assign(bee, { kind: 'bee_produce' })
  const foreign = recipe('altar', 'thaumcraft.infusion', { in: [{ kind: 'item', id: 'minecraft:stick', meta: 0, n: 1 }], out: [{ id: 'minecraft:blaze_rod', meta: 0, n: 1 }], gregtech: false })
  const power = { id: 'power', name: 'Diesel', machineType: 'Generator', minimumTier: 'LV', durationTicks: 20, eut: 0, inputs: [], outputs: [], power: { sourceId: 'diesel', euPerTick: 32, stats: [] } }
  const shared = sharePlan('pp_3', project({
    recipes: [cobble, bee, foreign, power],
    nodes: [node('mac', 'cobble', { machineHandlerId: 'macerator' }), node('hive', 'bee'), node('altar', 'altar'), node('gen', 'power'), node('dial', 'cobble', { customRate: { perSecond: 1, mode: 'exact' } })],
    storages: [{ id: 'sticks', kind: 'item', resourceId: 'minecraft:stick', position: { x: 0, y: 0 } }],
    edges: [edge('a', 'sticks', 'altar', 'item', 'minecraft:stick'), edge('b', 'mac', 'altar', 'item', `${GT}@2299`), edge('c', 'sticks', 'mac', 'item', 'minecraft:diamond')],
  }))
  assert.equal(shared.cards, 1)
  assert.equal(shared.drawers, 0)
  const notes = shared.notes.join('\n')
  assert.match(notes, /Left out, with their wires: hive \(a bee card\); altar \(a thaumcraft\.infusion recipe, which only the game can name for the planner\); gen \(a power card\); dial \(a custom rate card\)\./)
  assert.match(notes, /3 wire\(s\) are left out/)
  assert.throws(() => sharePlan('pp_3', project({ recipes: [bee], nodes: [node('hive', 'bee')] })), (e: unknown) => e instanceof PlanShareError && e.code === 'nothing_to_share')
  assert.throws(() => sharePlan('pp_3', {}), (e: unknown) => e instanceof PlanShareError && e.code === 'no_project')
})

test('a hand-crafted recipe is a card of its page, slot by slot for a shaped grid', () => {
  const planks = { kind: 'ore' as const, ore: 'plankWood', n: 1, any: [['minecraft:planks', 32767] as [string, number]], more: 0 }
  const pick = recipe('pick', CRAFTING, { width: 3, gregtech: false,
    in: [{ kind: 'item', id: 'minecraft:stick', meta: 0, n: 1, g: 7 }, { ...planks, g: 0 }, { ...planks, g: 1 }, { kind: 'item', id: 'minecraft:stick', meta: 0, n: 1, g: 4 }, { ...planks, g: 2 }] as Slot[],
    out: [{ id: 'minecraft:wooden_pickaxe', meta: 0, n: 1 }] })
  const shared = sharePlan('pp_4', project({
    recipes: [pick], nodes: [node('craft', 'pick', { machineHandlerId: 'shaped-crafting' })],
    storages: [{ id: 'wood', kind: 'item', resourceId: 'oredict:plankWood', position: { x: 0, y: 0 } }],
    edges: [edge('w', 'wood', 'craft', 'item', 'minecraft:planks@32767')],
  }))
  const [card] = shared.graph.nodes
  assert.equal(card!.machine, 'Shaped Crafting')
  assert.equal(card!.machineConfig, undefined)
  assert.deepEqual(card!.recipeId, {
    handlerName: 'codechicken.nei.recipe.ShapedRecipeHandler',
    ingredients: [0, 0, 0].map(() => ({ Count: 1, Damage: 0, strId: 'minecraft:planks' })).concat([{ Count: 1, Damage: 0, strId: 'minecraft:stick' }, { Count: 1, Damage: 0, strId: 'minecraft:stick' }]),
    result: { Count: 0, Damage: 0, strId: 'minecraft:wooden_pickaxe' },
  })
  // Sticks come first in the local slots, so they are the first port; the three plank slots are one port after it.
  assert.deepEqual(shared.graph.drawers[0]!.links, [{ nodeId: card!.id, portIndex: 1 }])
  assert.equal(shared.graph.drawers[0]!.resourceKey, 'item:minecraft:planks:0')
  assert.match(shared.notes.join('\n'), /Card craft: a slot that takes any of several items is named by the first one listed/)
  assert.throws(() => sharePlan('pp_4', project({ recipes: [pick], nodes: [node('craft', 'pick', { machineHandlerId: 'auto-workbench' })] })), /no block is known for machine auto-workbench/)
})

test('spots are checked before anything is shared', () => {
  const plan = project({ recipes: [cobble], nodes: [node('mac', 'cobble', { machineHandlerId: 'macerator', solvePin: 2 }), node('other', 'cobble', { machineHandlerId: 'macerator' })] })
  const bad = (places: unknown, message: RegExp) => assert.throws(() => sharePlan('pp_5', plan, { places: places as never }), (e: unknown) => e instanceof PlanShareError && e.code === 'bad_places' && message.test(e.message))
  bad({ nope: [{ x: 0, y: 64, z: 0 }] }, /"nope", which is not a node of this plan\. Its nodes: mac, other/)
  bad({ mac: [{ x: 0.5, y: 64, z: 0 }] }, /x must be a whole number/)
  bad({ mac: [{ x: 0, y: 256, z: 0 }] }, /y must be 0 to 255/)
  bad({ mac: [{ x: 0, y: 64, z: 0, facing: 4 }] }, /facing is 0 south, 1 west, 2 north or 3 east/)
  bad({ mac: [{ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }, { x: 2, y: 64, z: 0 }] }, /has 3 spots and the plan has 2 of that machine/)
  bad({ mac: [{ x: 0, y: 64, z: 0 }], other: [{ x: 0, y: 64, z: 0 }] }, /puts both mac and other at 0,64,0/)
  assert.equal(sharePlan('pp_5', plan, { places: { mac: [{ x: 0, y: 64, z: 0 }, { x: 1, y: 64, z: 0 }] } }).ghosts, 2)
})

test('a plan name fits a chat link', () => {
  assert.equal(sharedPlanName('  a "b"\\c\n\u00a7d '), 'a \'b\'/c d')
  assert.equal(sharedPlanName(''), 'Shared plan')
  assert.equal(sharedPlanName('x'.repeat(80)).length, 64)
})
