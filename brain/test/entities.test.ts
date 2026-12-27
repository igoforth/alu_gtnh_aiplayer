import assert from 'node:assert/strict'
import { it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { ALL_TOOLS, runTool } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/types.ts'
import { FakeGame, makeAgent, modelCalls } from './agent-harness.ts'
import { tmpDir } from './helpers.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { fails, ok, sends } from './tool-harness.ts'

const sheep = { uuid: 'da6c52a9-2c12-4db4-b04f-11db07b1dc20', dim: 0, type: 'animal', kind: 'Sheep', name: 'Sheep', pos: { x: -621.125, y: 69, z: 26.3125 }, state: { woolColor: 'red', woolMeta: 14, sheared: false, child: false, health: 8 } }
function setup() {
  const game = new FakeGame()
  const ctx = { botName: 'Alu', bridge: new BridgeApi(game), hooks: {}, now: () => 1800000000000 } as ToolContext
  const run = (name: string, input: unknown = {}) => runTool(ALL_TOOLS, ctx, name, input)
  return { game, run }
}

it('f30: a program looks up entities with exact positions, stable identities and the state of the wool, then right-clicks this entity to shear it or left-clicks to attack', async () => {
  const tmp = tmpDir()
  const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir }) })
  const game = h.game
  const run = (name: string, input: unknown) => modelCalls(h, name, input)
  game.handlers['world.entities'] = () => ({ entities: [sheep], total: 21, offset: 20, more: 0 })
  const observed = await run('run_program', { code: 'const r = await tool("list_entities", {radius:64,page:2}); return JSON.stringify(r.data);' })
  assert.notEqual(observed.isError, true, observed.content)
  assert.match(observed.content, /da6c52a9-2c12-4db4-b04f-11db07b1dc20/)
  assert.match(observed.content, /-621\.125/)
  assert.match(observed.content, /"sheared":false/)
  assert.deepEqual(game.callsOf('world.entities'), [{ bot: 'Alu', radius: 64, offset: 20, limit: 20 }])
  const entity = { uuid: sheep.uuid, dim: 0 }
  await sends({ game, run },
    ['use_item', { id: 'minecraft:shears', entity }, { type: 'use', id: undefined, item: { id: 'minecraft:shears', meta: 0 }, dig: false }],
    ['use_item', { entity, left: true, times: 2, every: 20 }, { type: 'use', dig: false }])
})

it("Paging the list of entities doesn't hide the rest, and looking up a single one keeps its state and truthfully reports when it is gone", async () => {
  const { game, run } = setup()
  game.handlers['world.entities'] = () => ({ entities: [sheep], total: 81, offset: 0, more: 80 })
  await ok(run('list_entities', { radius: 64 }), /80 more \(page 2 next\)/, /"woolColor":"red"/)
  game.handlers['world.entity'] = () => ({ ...sheep, saved: { Sheared: 0, Color: 14 } })
  await ok(run('list_entities', { entity: { uuid: sheep.uuid, dim: 0 }, detail: true, path: 'Color' }), /"Color":14/)
  assert.deepEqual(game.callsOf('world.entity'), [{ uuid: sheep.uuid, dim: 0, detail: true, path: 'Color' }])
  game.refuse('world.entity', 'not_found', 'target no longer loaded/alive')
  await fails(run('list_entities', { entity: { uuid: sheep.uuid, dim: 0 } }), /no longer loaded\/alive/)
})

it("The result of acting on an entity shows the full state of the wool, the drops and the damage; after a failure the number of tries is kept, and sending the packet isn't called a successful shearing", async () => {
  const { game, run } = setup()
  const entity = { uuid: sheep.uuid, dim: 0 }
  game.handlers['task.list'] = () => ({ recent: [{
    id: 't1', type: 'use', state: 'failed', params: { entity, left: true },
    error: { code: 'not_found', message: 'target disappeared before next click' },
    result: {
      clicks: 1, entityEvents: 1, left: true, used: 'an empty hand',
      entityBefore: sheep, entityNow: { ...sheep, state: { ...sheep.state, health: 7, sheared: true } },
      newNearbyDrops: [{ type: 'item', pos: sheep.pos, item: { id: 'minecraft:wool', meta: 14, count: 3 } }],
    },
  }] })
  const result = await run('task_status')
  assert.match(result.content, /failed.*not_found/s)
  assert.match(result.content, /1 attempt\(s\), 1 normal game event\(s\)/)
  assert.match(result.content, /"health":7/)
  assert.match(result.content, /"sheared":true/)
  assert.match(result.content, /"id":"minecraft:wool","meta":14,"count":3/)
  assert.match(result.content, /not proof of its intended effect/)
})

it('limit: 20 entities a page without it; with limit 5 the body is asked for 5 from where the page starts, and the next page is the one after it', async () => {
  const { game, run } = setup()
  const herd = Array.from({ length: 12 }, (_, n) => ({ ...sheep, uuid: `da6c52a9-2c12-4db4-b04f-0000000000${String(n).padStart(2, '0')}` }))
  game.handlers['world.entities'] = (p) => {
    const offset = Number(p.offset)
    const entities = herd.slice(offset, offset + Number(p.limit))
    return { entities, total: herd.length, offset, more: herd.length - offset - entities.length }
  }
  const usual = await ok(run('list_entities', { radius: 64 }), /^Entities 1–12 of 12; 0 more\.\n/)
  assert.deepEqual(game.callsOf('world.entities').at(-1), { bot: 'Alu', radius: 64, offset: 0, limit: 20 })
  assert.equal(usual.split('\n').length, 13)
  const second = await ok(run('list_entities', { radius: 64, limit: 5, page: 2 }), /^Entities 6–10 of 12; 2 more \(page 3 next\)\.\n/)
  assert.deepEqual(game.callsOf('world.entities').at(-1), { bot: 'Alu', radius: 64, offset: 5, limit: 5 })
  assert.deepEqual(second.split('\n').slice(1).map((line) => JSON.parse(line).uuid), herd.slice(5, 10).map((e) => e.uuid))
  await ok(run('list_entities', { radius: 64, limit: 5, page: 3 }), /^Entities 11–12 of 12; 0 more\.\n/)
  assert.equal(await fails(run('list_entities', { radius: 64, limit: 101 })), 'Invalid arguments for list_entities: limit must be <= 100')
  assert.equal(await fails(run('list_entities', { entity: { uuid: sheep.uuid, dim: 0 }, limit: 5 })), 'Use entity for one target, or radius/at/page/limit for a list, not both.')
})
