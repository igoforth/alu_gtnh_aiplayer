// Worlds, with a whole brain process against the mock body: the body says which world is loaded in its hello result,
// the brain opens that world's folder, and when the server comes back with another world it ends to be started again.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { it } from 'vitest'
import { Scene } from './brain-process.ts'

const A = '0b0e6c8e-6a2b-4b53-9d5c-3f2a8b1c7d10'
const B = '7f3d2a10-1c4e-4f6a-8b9d-5e2c1a0b9f33'

it('end to end: a brain with data from before worlds meets a body that names the world → its files go to that world; the server comes back with another world → the brain ends to be started again, opens an empty world with both lines still to be told; back in the first world its memory is there again', async () => {
  const s = new Scene()
  const inWorld = (id: string, name: string): string => path.join('worlds', id, name)
  const exists = (file: string): boolean => fs.existsSync(path.join(s.dir, file))

  // What the server has from before the update
  s.write('memory.json', { notes: { job: { text: 'smelt steel', updatedAt: 1 } } })
  s.write('methods.json', { version: 1, entries: [{ kind: 'machine', key: 'machine:1,64,2', x: 1, y: 64, z: 2, does: 'only makes wires', by: 'owner', at: 1, why: '' }] })

  // 1. The body names the world: the old files are this world's
  s.bridge.helloExtra = { worldId: A, worldName: 'World' }
  await s.start({ configured: false })
  assert.equal(s.bridge.hellos.length, 1)
  // It asked once before opening anything, without a resume position
  assert.equal(s.bridge.probes.length, 1)
  assert.equal(s.read(inWorld(A, 'memory.json')).notes.job.text, 'smelt steel')
  assert.equal(s.read(inWorld(A, 'methods.json')).entries.length, 1)
  assert.equal(exists('memory.json'), false)
  assert.equal(s.read('worlds/adoption-backup/memory.json').notes.job.text, 'smelt steel')
  assert.ok(exists('config.json'))
  assert.equal(s.read('world.json').current, A)
  assert.equal(s.brain.output().includes('different world'), false)

  // 2. The server restarts with another save while this brain keeps running: it ends, asking to be started again
  s.bridge.helloExtra = { worldId: B, worldName: 'Skyblock' }
  s.bridge.restart()
  assert.equal(await s.brain.exited, 75, s.diag())
  assert.match(s.brain.output(), /the game server has loaded Skyblock/)

  // 3. Started again: an empty world, and both lines have the notice in their queues
  await s.launchAgain()
  await s.until('the brain connected again', () => exists(inWorld(B, 'talk-state.json')), 15_000)
  assert.equal(exists(inWorld(B, 'memory.json')), false)
  assert.equal(exists(inWorld(B, 'methods.json')), false)
  // Neither line has had a turn yet (there is no model): both are still to be told, and a restart would not lose that
  assert.deepEqual(s.read('world.json').untold, { from: A, beenHere: false, lines: ['talk', 'work'] })
  const logs = fs.readdirSync(path.join(s.dir, 'logs')).filter((f) => f.startsWith('activity-')).map((f) => fs.readFileSync(path.join(s.dir, 'logs', f), 'utf8')).join('')
  assert.match(logs, /has loaded a different world: \\"Skyblock\\" \(the last session was in \\"World\\"\)/)
  await s.stop()

  // 4. Back in the first world: what it kept there is there
  s.bridge.helloExtra = { worldId: A, worldName: 'World' }
  await s.launchAgain()
  await s.until('the brain connected in the first world', () => s.read('world.json').current === A, 15_000)
  assert.equal(s.read(inWorld(A, 'memory.json')).notes.job.text, 'smelt steel')
  // Neither line had a turn in the other world, so to them nothing happened in between: there is nothing to tell
  assert.equal(s.read('world.json').untold, undefined)
  await s.stop()
}, 90_000)
