// task.list entries captured by live-process-receipt.ts on GTNH. Replay through the same event and routine
// boundaries as a connected body; no task formatter fields or recipe results invented by the harness.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { it } from 'vitest'
import { DesignWorkspace } from '../src/design/index.ts'
import type { TaskInfo } from '../src/bridge/protocol.ts'
import { makeAgent, reply, told } from './agent-harness.ts'
import { tmpDir, waitFor } from './helpers.ts'
import { hears } from './tool-harness.ts'

function captured(file: string): Record<string, TaskInfo> {
  return JSON.parse(fs.readFileSync(new URL(`./fixtures/process-receipts-${file}.json`, import.meta.url), 'utf8'))
}

it("An old body's notice of finished processing: two more casings in the west chest, the PE is leftover fluid; the two returned pieces are reported only once", async () => {
  const h = makeAgent(); 
  const tasks = captured('legacy')
  for (const task of [tasks.beforeCasings!, tasks.beforeReturn!]) {
    const before = h.llm.requests.length
    await hears(h, { type: 'task_ended', time: Date.now(), task })
    const text = h.llm.lastUserText(before)
    if (task.state === 'done') {
      assert.match(text, /2× gregtech:gt.blockmachines\/11.*west face/)
      assert.match(text, /tank stock at end: 15516 of 64000 mB/)
      assert.doesNotMatch(text, /what it made is a fluid|fluid products of/)
    } else {
      assert.match(text, /inputs actually returned: 2× minecraft:bedrock/)
      assert.equal(text.match(/2× minecraft:bedrock/g)?.length, 1)
    }
  }
})

it('A routine waits for the assembler: the same kind of capacity cell is both a product and returned material, so what was received is listed separately and the old outputs stay the net gain of the inventory', async () => {
  const tmp = tmpDir(), h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir }) })
  const task = captured('current').flasks!
  h.game.handlers['task.start'] = () => ({ task: { ...task, state: 'queued', result: undefined } })
  h.llm.enqueue(reply('', [{ name: 'start_routine', input: { code: `const r = await tool('process_items',{machine:{x:10,y:190,z:7},inputs:[{id:'gregtech:gt.Volumetric_Flask',count:32}],circuit:1,collect:true,wait:5}); const d=r.data.result; return [d.outputsBasis,d.outputs[0].count,d.collected[0].count,d.returnedInputs[0].count,r.text]` } }]), reply(''))
  h.agent.handleEvent(told('Process the capacity cells and check the receipt'))
  await waitFor('process requested', () => h.game.callsOf('task.start').length >= 1)
  assert.equal(h.game.callsOf('task.start').length, 1)
  h.agent.handleEvent({ type: 'task_ended', time: Date.now(), task })
  await waitFor('routine result', () => h.agent.status().routine?.status === 'done')
  const [basis, net, collected, returned, text] = JSON.parse(h.agent.status().routine!.value!)
  assert.equal(basis, 'positiveInventoryDeltaSinceLoad')
  // Independent bag inspection: the configured and blank flasks are visibly different capacities, same id/meta.
  assert.equal(collected, 11); assert.equal(returned, 19); assert.equal(net, 30)
  assert.match(text, /collected from output: 11× gregtech:gt.Volumetric_Flask/)
  assert.match(text, /inputs actually returned: 19× gregtech:gt.Volumetric_Flask/)
  assert.doesNotMatch(text, /30× gregtech:gt.Volumetric_Flask/)
})

it('Mid-batch powerfail fails process_items with partial outputs and returned inputs, and aborts subsequent chained actions in the same step', async () => {
  const h = makeAgent()
  const powerfailed: TaskInfo = {
    id: 'tpf1',
    type: 'process',
    state: 'failed',
    params: {
      type: 'process',
      collect: true,
      machine: { x: -5, y: 64, z: 9 },
      inputs: [{ id: 'minecraft:iron_ingot', meta: 0, count: 4 }],
    },
    error: {
      code: 'invalid',
      message: 'the machine shut itself down before the batch finished: Shut down due to power loss. Completed outputs and remaining inputs were collected.',
      detail: {
        x: -5,
        y: 64,
        z: 9,
        name: 'Electric Blast Furnace',
        kind: 'multiblock',
        formed: true,
        recipes: 'Blast Furnace',
        tier: 'HV',
        inputVoltage: 512,
        active: false,
        switchedOff: true,
        powerfail: true,
        shutdownReason: 'Shut down due to power loss.',
        idleReason: 'Shut down due to power loss.',
      },
    },
    result: {
      put: 4,
      outputs: [
        { id: 'gregtech:gt.metaitem.01', meta: 11305, count: 1, name: 'Steel Ingot' },
        { id: 'minecraft:iron_ingot', meta: 0, count: 2, name: 'Iron Ingot' },
      ],
      outputsBasis: 'positiveInventoryDeltaSinceLoad',
      collected: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 1, name: 'Steel Ingot' }],
      returnedInputs: [{ id: 'minecraft:iron_ingot', meta: 0, count: 2, name: 'Iron Ingot' }],
      inputsNotReturned: [{ id: 'minecraft:iron_ingot', meta: 0, count: 2, name: 'Iron Ingot' }],
      rounds: 1,
      made: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 1, name: 'Steel Ingot' }],
      freeSlots: 33,
    },
  }
  h.game.handlers['task.start'] = () => {
    setTimeout(() => h.agent.handleEvent({ type: 'task_ended', time: Date.now(), task: powerfailed }), 10)
    return { task: { ...powerfailed, state: 'running', error: undefined, result: undefined } }
  }
  h.llm.enqueue(
    reply('', [
      { name: 'process_items', input: { machine: { x: -5, y: 64, z: 9 }, inputs: [{ id: 'minecraft:iron_ingot', count: 4 }], collect: true } },
      { name: 'deposit_items', input: { container: { x: 0, y: 64, z: 2 }, items: [{ id: 'gregtech:gt.metaitem.01/11305', count: 4 }] } },
    ]),
    reply('The EBF lost power after 1 steel ingot; 2 iron ingots were recovered and deposit was skipped.'),
  )
  h.agent.handleEvent(told('Smelt 4 steel ingots and store them'))
  await waitFor('follow-up LLM turn after powerfail', () => h.llm.requests.length >= 2)
  // Chained deposit_items must be skipped when process_items fails mid-batch
  assert.equal(h.game.callsOf('task.start').length, 1)
  const blocks = h.llm.requests[1]!.messages.at(-1)!.content
  assert.ok(Array.isArray(blocks))
  const firstResult = String((blocks[0] as { content?: unknown }).content ?? '')
  const secondResult = String((blocks[1] as { content?: unknown }).content ?? '')
  assert.match(firstResult, /shut itself down before the batch finished: Shut down due to power loss\./)
  assert.match(firstResult, /POWERFAIL \(lost power or steam mid-run\), SWITCHED OFF \(Shut down due to power loss\.\)/)
  assert.match(firstResult, /collected from output: 1× gregtech:gt\.metaitem\.01\/11305 "Steel Ingot"/)
  assert.match(firstResult, /inputs actually returned: 2× minecraft:iron_ingot/)
  assert.match(secondResult, /Not executed: skipped because earlier call process_items \(tpf1\) failed\./)
})
