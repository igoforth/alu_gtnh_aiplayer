// Brain-facing regressions for f26/f27/f29. The bridge is the only mocked boundary;
// live-fluid-machine.ts verifies native container transfer, process state and GT calculation on the real body.
import assert from 'node:assert/strict'
import { it as base } from 'vitest'
import { processResultLines } from '../src/tools/format.ts'
import { ALL_TOOLS, runTool } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/index.ts'
import { FakeGame } from './agent-harness.ts'
import { openPackData, tmpDir } from './helpers.ts'
import { fails, ok, toolContext, writePackdata } from './tool-harness.ts'

const it = base.extend('s', () => setup())

const GT = 'gregtech:gt.metaitem.01'
const machine = { x: -525, y: 70, z: 41 }
function setup() {
  const tmp = tmpDir()
  writePackdata(tmp.dir, {
    items: [{ id: GT, meta: 32301, name: 'Mold (Plate)' }, { id: GT, meta: 17880, name: 'Rubber Plate' }],
    handlers: [
      { key: 'gt.recipe.fluidsolidifier', name: 'Fluid Solidifier', read: 'gregtech', mod: 'GregTech', machines: [] },
      { key: 'gt.recipe.fluidextractor', name: 'Fluid Extractor', read: 'gregtech', mod: 'GregTech', machines: [] },
    ],
    recipes: [
      { h: 'gt.recipe.fluidsolidifier', in: [{ id: GT, meta: 32301, n: 0 }], fin: [{ f: 'molten.rubber', name: 'Molten Rubber', mb: 144 }], out: [{ id: GT, meta: 17880, n: 1 }], eut: 8, ticks: 32 },
      { h: 'gt.recipe.fluidextractor', in: [{ id: GT, meta: 17880, n: 1 }], out: [], fout: [{ f: 'molten.rubber', name: 'Molten Rubber', mb: 144 }], eut: 8, ticks: 32 },
    ],
  })
  const packdata = openPackData(tmp.dir)
  const game = new FakeGame()
  game.handlers['world.machines'] = () => ({ machines: [{ ...machine, tanks: [{ fluid: 'molten.rubber', amount: 9072, capacity: 32000 }] }] })
  const ctx: ToolContext = toolContext(game, tmp.dir, { packdata, reminders: { add: () => ({ id: 'r1', dueAt: 0 }) }, now: () => 0 })
  return { game, run: (name: string, input = {}) => runTool(ALL_TOOLS, ctx, name, input, { maxResultChars: 16000 }) }
}

it('the same large cell name no longer hides another fluid on the cursor or in inventory', async ({ s }) => {
  const cell = { id: GT, meta: 32408, count: 1, name: 'Large Stainless Steel Fluid Cell' }
  s.game.handlers['screen.look'] = () => ({ open: true, cursor: { ...cell, fluidContainer: { fluid: 'water', amount: 120, capacity: 64000 } }, slots: [{ slot: 9, own: true, item: { ...cell, fluidContainer: { amount: 0, capacity: 64000 } } }], controls: [{ key: 'tank', kind: 'fluid', fluid: 'molten.rubber', amount: 10368, capacity: 32000, drains: true, cursorFillableMb: 0 }] })
  await ok(s.run('open_screen'), /container: empty \(holds up to 64000 mB\)/, /container: 120 of 64000 mB water \[fluid water\]/, /one cursor container can accept 0 mB/)
  s.game.handlers['bot.status'] = () => ({ name: 'Alu', online: true, inventory: [{ ...cell, slot: 0, fluidContainer: { amount: 0, capacity: 64000 } }, { ...cell, slot: 1, fluidContainer: { fluid: 'water', amount: 120, capacity: 64000 } }] })
  await ok(s.run('get_status'), /container: empty/, /container: 120 of 64000 mB water/)
})

it('get_status shows real damage of returned forms even when rounded durability still says 100%', async ({ s }) => {
  s.game.handlers['bot.status'] = () => ({ name: 'Alu', online: true, inventory: [
    { id: 'dreamcraft:WoodenBrickForm', meta: 0, slot: 0, count: 1, durability: 1, rawDamage: 0, maxDamage: 300 },
    { id: 'dreamcraft:WoodenBrickForm', meta: 0, slot: 1, count: 1, durability: 1, rawDamage: 1, maxDamage: 300 },
  ] })
  await ok(s.run('get_status'), /2× dreamcraft:WoodenBrickForm.*100% durability.*raw damage 0–1\/300/)
})

it('fluid recipe with resident mould sends zero added inputs and exactly the requested collection count', async ({ s }) => {
  await ok(s.run('process_items', { machine, recipe: 0, rounds: 63, moldInside: true }))
  const task = s.game.tasks.at(-1) as Record<string, unknown>
  assert.deepEqual(task.inputs, [])
  assert.deepEqual(task.expect, [{ id: GT, meta: 17880, count: 63 }])
  const observed = processResultLines({ put: 0, outputs: [{ id: GT, meta: 17880, count: 63 }], observedExisting: true, alreadyWorking: true, existingOutputs: [{ id: GT, meta: 17880, count: 5 }], observedRounds: 58, observedMade: [{ id: GT, meta: 17880, count: 58 }], requestedOutputsCollected: true })
  assert.match(observed.join('\n'), /not a batch started by this task/)
  assert.match(observed.join('\n'), /outputs already present:.*"count":5/)
  assert.match(observed.join('\n'), /completions observed \(not proof of ownership or requested rounds\): 58/)
  assert.match(observed.join('\n'), /actually collected:.*"count":63/)
  assert.doesNotMatch(observed.join('\n'), /finished 63 round/)
})

it('an observation shortfall retains collected items and says how many are missing and why it stopped', () => {
  const text = processResultLines({ observedExisting: true, alreadyWorking: false, existingOutputs: [{ id: GT, meta: 17880, count: 1 }], outputs: [{ id: GT, meta: 17880, count: 1 }], observedRounds: 0, observedMade: [], requestedOutputsCollected: false, missingOutputs: [{ id: GT, meta: 17880, count: 1 }], stopReason: 'machine_idle' }).join('\n')
  assert.match(text, /actually collected:.*"count":1/)
  assert.match(text, /requested counts collected: false/)
  assert.match(text, /still missing:.*"count":1.*observation stopped: machine_idle/)
})

it('querying MV adds the game-calculated NEI prediction without rewriting the base recipe', async ({ s }) => {
  s.game.handlers['recipe.overclock'] = () => ({ ticks: 16, eut: 32, scope: 'standard electric 1 A', source: 'installed GregTech calculator' })
  await ok(s.run('find_recipes', { query: `${GT}/17880`, tier: 'MV' }), /8 EU\/t.*1.6 s/, /NEI prediction: 16 ticks \(0.8 s\), 32 EU\/t/)
  assert.deepEqual(s.game.callsOf('recipe.overclock')[0], { bot: 'Alu', recipeKey: 'gt.recipe.fluidsolidifier', eut: 8, ticks: 32, tier: 'MV' })
  s.game.handlers['recipe.overclock'] = () => ({ unavailable: 'parallel, heat and machine-specific modifiers unknown' })
  const custom = await s.run('find_recipes', { query: `${GT}/17880`, machine })
  assert.match(custom.content, /overclock unavailable: parallel, heat and machine-specific modifiers unknown/)
  assert.doesNotMatch(custom.content, /NEI prediction:/)
})

it('process_items without collect tells the body nothing about collecting; with it the body is told to wait and take; the fluids to fill into carried containers are the body\'s to see from the machine, unless "expect" is given, which then names exactly the ones to take, by a fluid\'s name', async ({ s }) => {
  const plate = { id: GT, meta: 17880, count: 2 }
  const sent = async (input: Record<string, unknown>): Promise<Record<string, unknown>> => {
    await ok(s.run('process_items', { machine, recipe: 1, rounds: 2, ...input }))
    const { type: _type, machine: _machine, dig: _dig, circuit: _circuit, ...rest } = s.game.tasks.at(-1) as Record<string, unknown>
    return rest
  }
  // The fast path: inputs in, the machine starts, the task ends; which batch it is goes along for the time it takes
  assert.deepEqual(await sent({}), { inputs: [plate], recipe: { ref: 1, rounds: 2, ticks: 32 } })
  assert.deepEqual(await sent({ collect: true }), { inputs: [plate], collect: true })
  assert.deepEqual(await sent({ collect: true, wait: 30 }), { inputs: [plate], collect: true, wait: 30 })
  // A fluid in expect is one string, its name or internal name; an item there keeps its count
  assert.deepEqual(await sent({ collect: true, expect: [{ id: 'Molten Rubber' }] }), { inputs: [plate], collect: true, expectFluids: ['molten.rubber'] })
  assert.deepEqual(await sent({ collect: true, expect: [{ id: `${GT}/32301`, count: 1 }, { id: 'molten.rubber' }] }), { inputs: [plate], expect: [{ id: GT, meta: 32301, count: 1 }], collect: true, expectFluids: ['molten.rubber'] })
  // Items only: no fluid is taken
  assert.deepEqual(await sent({ collect: true, expect: [{ id: `${GT}/32301`, count: 1 }] }), { inputs: [plate], expect: [{ id: GT, meta: 32301, count: 1 }], collect: true, expectFluids: [] })
  const started = s.game.callsOf('task.start').length
  assert.equal(await fails(s.run('process_items', { machine, recipe: 1, collect: true, expect: [{ id: `${GT}/32301` }] })), 'expect[0]: an item needs its "count".')
  assert.equal(await fails(s.run('process_items', { machine, recipe: 1, collect: true, expect: [{ id: 'molten cheese' }] })), 'Nothing is named "molten cheese". "expect[0].id" takes a fluid\'s name or its internal name; find_item searches by words and tooltip.')
  assert.equal(s.game.callsOf('task.start').length, started)
})

it('a collecting batch says, route by route, what was taken and what stayed where: the output slots, the containers the machine pushed into, what lay on the ground, and fluid into carried containers', () => {
  const plate = { id: GT, meta: 17880, name: 'Rubber Plate' }
  const text = processResultLines({
    put: 4,
    outputs: [{ ...plate, count: 7 }],
    collected: [{ ...plate, count: 2 }],
    rounds: 4,
    made: [{ ...plate, count: 8 }],
    madeFluids: [{ fluid: 'molten.rubber', amount: 576 }],
    takenNearby: [{ x: 1, y: 64, z: 2, name: 'Chest', items: [{ ...plate, count: 3 }] }, { x: 1, y: 64, z: 3, name: 'Chest', items: [], failure: 'denied: the container cannot be used from here' }],
    pickedUp: [{ ...plate, count: 2 }],
    dropsLeft: [{ entityId: 9, ...plate, count: 1, x: 2.5, y: 64, z: 2.5, capacity: 0, reason: 'no room in inventory' }],
    fluidsTaken: [{ x: -525, y: 70, z: 41, fluid: 'molten.rubber', amount: 432 }],
    fluidsLeft: [{ x: -525, y: 70, z: 41, fluid: 'molten.rubber', amount: 144, reason: 'no container carried takes the rest' }],
    fluids: [{ fluid: 'molten.rubber', amount: 144, capacity: 16000 }],
    fluidChanges: [{ fluid: 'molten.rubber', before: 0, after: 144, delta: 144 }],
    freeSlots: 20,
  }).join('\n')
  assert.match(text, /collected from output: 2× gregtech:gt\.metaitem\.01\/17880 "Rubber Plate"/)
  assert.match(text, /; taken out of where the machine pushed them: 3× gregtech:gt\.metaitem\.01\/17880 "Rubber Plate" from "Chest" at \(1,64,2\); nothing from "Chest" at \(1,64,3\) \(stopped: denied: the container cannot be used from here\)/)
  assert.match(text, /; picked up off the ground around it: 2× gregtech:gt\.metaitem\.01\/17880 "Rubber Plate"; still lying on the ground around it: 1× gregtech:gt\.metaitem\.01\/17880 "Rubber Plate" at \(2,64,2\) \(no room in inventory\)/)
  assert.match(text, /; filled into the containers you carry: 432 mB molten\.rubber \[fluid molten\.rubber\] from the tank at \(-525,70,41\); fluid NOT taken: 144 mB molten\.rubber \[fluid molten\.rubber\] still in the tank at \(-525,70,41\) \(no container carried takes the rest\)/)
  // 576 mB made, 144 more in the tank and 432 taken: all of it is accounted for
  assert.doesNotMatch(text, /destination unobserved/)
  // None of it is left as raw JSON behind the laid-out sentences
  assert.doesNotMatch(text, /takenNearby|fluidsTaken|dropsLeft/)
})
