// Placing and digging blocks: feedback entry f16 (the orientation of stairs couldn't be chosen; right-clicking a wall
// with a ladder, the result only said "the clicked block is still concrete", and it believed it had placed nothing),
// the
// tool that was missing while filming (a Steel Pipe Casing "can't be dug" with an iron or vanadium steel pickaxe,
// probe only gave harvest:false, and after looking everywhere it still didn't know that a wrench was needed) and
// feedback entry f24
// (empty buckets and cells did nothing when right-clicking a water source).
// This is the part the mock body (used by npm run mock-bridge and panel development) answers by the protocol: probe
// has needs and each tool's level, use on a side with a block in hand
// reports the cell the block went into and why it didn't, and at water it looks at the surface, right-clicks and
// fills. What the real body does is tested on the test server (test/live-place.ts), and how the brain tells the model
// in tools.test.ts.

import assert from 'node:assert/strict'
import { describe, it, onTestFinished } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeClient } from '../src/bridge/client.ts'
import { waitFor } from './helpers.ts'
import { MockBridge } from './mock-bridge.ts'

const WRENCH = 'gregtech:gt.metatool.01'

describe('the simulated body: the cell a block is placed in, and which tool digging needs', () => {
  it("probing a GregTech machine casing: it states that a wrench of level 2 is needed, that the wrench can dig it and that a Tinkers' pickaxe isn't a wrench; clicking the top of the ground with a stair puts it into the cell above; when that cell is taken it states why it didn't go in", async () => {
    const bridge = new MockBridge({ bots: ['Alu'] })
    await bridge.start()
    const client = new BridgeClient({ address: () => ({ host: '127.0.0.1', port: bridge.port }), token: () => bridge.token, clientName: 'brain/test', requestTimeoutMs: 2000, reconnectMinMs: 20, reconnectMaxMs: 100, resume: { load: () => undefined, save: () => {} } })
    client.start()
    onTestFinished(async () => {
      client.stop()
      await bridge.stop()
    })
    await waitFor('connected', () => client.isConnected())
    const api = new BridgeApi(client)
    const bot = bridge.bots.get('Alu')!
    bot.inventory = [
      { slot: 0, id: 'TConstruct:pickaxe', meta: 0, count: 1, name: 'Iron Pickaxe' },
      { slot: 1, id: WRENCH, meta: 16, count: 1, name: 'Wrench' },
      { slot: 2, id: 'minecraft:spruce_stairs', meta: 0, count: 4, name: 'Spruce Wood Stairs' },
    ]
    bridge.changedBlocks.set('3,65,3', { id: 'gregtech:gt.blockcasings2', meta: 13, name: 'Steel Pipe Casing' })
    const probe = await api.botProbe('Alu', { x: 3, y: 65, z: 3 })
    assert.deepEqual(probe.needs, { tool: 'wrench', level: 2, toolRequired: true })
    assert.deepEqual(
      probe.candidates?.map((c) => [c.item, c.harvest, c.level]),
      [['hand', false, undefined], ['TConstruct:pickaxe:0', false, -1], [`${WRENCH}:16`, true, 3]],
    )
    assert.equal(probe.toolSlot, 1)

    const use = async () => {
      const started = await api.taskStart('Alu', { type: 'use', item: { id: 'minecraft:spruce_stairs' }, on: { x: 0, y: 64, z: 0 }, side: 'up' })
      const list = await api.taskList('Alu')
      return list.recent?.find((r) => r.id === started.task.id)?.result as Record<string, unknown>
    }
    const first = await use()
    assert.deepEqual([first.placeCell, first.notPlaced, first.lost], [{ x: 0, y: 65, z: 0, before: 'minecraft:air/0', now: 'minecraft:spruce_stairs/0' }, undefined, [{ id: 'minecraft:spruce_stairs', meta: 0, name: 'Spruce Wood Stairs', count: 1 }]])
    const second = await use()
    assert.deepEqual([second.placeCell, second.lost], [{ x: 0, y: 65, z: 0, before: 'minecraft:spruce_stairs/0', now: 'minecraft:spruce_stairs/0' }, []])
    assert.equal(second.notPlaced, 'the cell the block would go into, (0,65,0), is taken by minecraft:spruce_stairs/0 "Spruce Wood Stairs"')
  })

  it("An empty bucket on water (feedback book f24): right-clicking the top of the water fills the bucket and that water is gone; flowing water can't be scooped, and it says truthfully that it isn't a source block", async () => {
    const bridge = new MockBridge({ bots: ['Alu'] })
    await bridge.start()
    const client = new BridgeClient({ address: () => ({ host: '127.0.0.1', port: bridge.port }), token: () => bridge.token, clientName: 'brain/test', requestTimeoutMs: 2000, reconnectMinMs: 20, reconnectMaxMs: 100, resume: { load: () => undefined, save: () => {} } })
    client.start()
    onTestFinished(async () => {
      client.stop()
      await bridge.stop()
    })
    await waitFor('connected', () => client.isConnected())
    const api = new BridgeApi(client)
    bridge.bots.get('Alu')!.inventory = [{ slot: 0, id: 'minecraft:bucket', meta: 0, count: 2, name: 'Bucket' }]
    bridge.liquids.set('2,64,2', { id: 'minecraft:water', meta: 0, name: 'Water', fluid: 'water' })
    bridge.liquids.set('3,64,2', { id: 'minecraft:water', meta: 1, name: 'Water', fluid: 'water' })
    const use = async (x: number) => {
      const started = await api.taskStart('Alu', { type: 'use', item: { id: 'minecraft:bucket' }, on: { x, y: 64, z: 2 } })
      return (await api.taskList('Alu')).recent?.find((r) => r.id === started.task.id)?.result as Record<string, unknown>
    }
    const source = await use(2)
    assert.deepEqual([source.lookedAt, source.liquid, source.blockNow, source.gained], ['up', { fluid: 'water', name: 'Water', source: true }, 'minecraft:grass/0', [{ id: 'minecraft:water_bucket', meta: 0, name: 'Water Bucket', count: 1 }]])
    const flowing = await use(3)
    assert.deepEqual([(flowing.liquid as { source: boolean }).source, flowing.gained], [false, []])
    assert.equal((await api.worldBlock({ x: 2, y: 64, z: 2 })).liquid, false)
  })
})
