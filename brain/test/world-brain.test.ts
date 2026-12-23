// Worlds, with a whole brain process against the mock body: the body says which world is loaded in its hello result,
// the brain opens that world's folder, and when the server comes back with another world it ends to be started again.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import type { ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { it } from 'vitest'
import { tmpDir, waitFor } from './helpers.ts'
import { MockBridge } from './mock-bridge.ts'

const BRAIN_ROOT = path.resolve(import.meta.dirname, '..')
const A = '0b0e6c8e-6a2b-4b53-9d5c-3f2a8b1c7d10'
const B = '7f3d2a10-1c4e-4f6a-8b9d-5e2c1a0b9f33'

function startBrain(dataDir: string, bridge: MockBridge): { child: ChildProcess; output: () => string; exited: Promise<number | null> } {
  const env = { ...process.env }
  delete env.NODE_USE_ENV_PROXY
  const child = spawn(process.execPath, ['src/main.ts'], {
    cwd: BRAIN_ROOT,
    env: { ...env, AIPLAYER_DATA_DIR: dataDir, AIPLAYER_PANEL_HOST: '127.0.0.1', AIPLAYER_PANEL_PORT: '0', AIPLAYER_BRIDGE_HOST: '127.0.0.1', AIPLAYER_BRIDGE_PORT: String(bridge.port), AIPLAYER_BRIDGE_TOKEN: bridge.token, AIPLAYER_LANGUAGE: 'eng', AIPLAYER_PACKDATA: path.join(dataDir, 'no-packdata') },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  child.stdout!.on('data', (d: Buffer) => (out += d.toString()))
  child.stderr!.on('data', (d: Buffer) => (out += d.toString()))
  return { child, output: () => out, exited: new Promise((resolve) => child.on('exit', (code) => resolve(code))) }
}

it('end to end: a brain with data from before worlds meets a body that names the world → its files go to that world; the server comes back with another world → the brain ends to be started again, opens an empty world with both lines still to be told; back in the first world its memory is there again', async (t) => {
  const tmp = tmpDir('aiplayer-world-')
  const bridge = new MockBridge()
  await bridge.start()
  let brain: ReturnType<typeof startBrain> | undefined
  t.onTestFinished(async () => {
    if (brain && brain.child.exitCode === null) brain.child.kill('SIGKILL')
    await bridge.stop()
    tmp.cleanup()
  })
  const diag = (): string => `\n--- brain output ---\n${brain?.output() ?? ''}`
  const connected = async (hellos: number): Promise<void> => {
    await waitFor('the brain connected', () => bridge.hellos.length === hellos && bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  }
  const stop = async (): Promise<void> => {
    brain!.child.kill('SIGTERM')
    await brain!.exited
  }
  const inWorld = (id: string, name: string): string => path.join(tmp.dir, 'worlds', id, name)
  const read = (file: string): any => JSON.parse(fs.readFileSync(file, 'utf8'))

  // What the server has from before the update
  fs.writeFileSync(path.join(tmp.dir, 'memory.json'), JSON.stringify({ notes: { job: { text: 'smelt steel', updatedAt: 1 } } }))
  fs.writeFileSync(path.join(tmp.dir, 'methods.json'), JSON.stringify({ version: 1, entries: [{ kind: 'machine', key: 'machine:1,64,2', x: 1, y: 64, z: 2, does: 'only makes wires', by: 'owner', at: 1, why: '' }] }))

  // 1. The body names the world: the old files are this world's
  bridge.helloExtra = { worldId: A, worldName: 'World' }
  brain = startBrain(tmp.dir, bridge)
  await connected(1)
  // It asked once before opening anything, without a resume position
  assert.equal(bridge.probes.length, 1)
  assert.equal(read(inWorld(A, 'memory.json')).notes.job.text, 'smelt steel')
  assert.equal(read(inWorld(A, 'methods.json')).entries.length, 1)
  assert.equal(fs.existsSync(path.join(tmp.dir, 'memory.json')), false)
  assert.equal(read(path.join(tmp.dir, 'worlds', 'adoption-backup', 'memory.json')).notes.job.text, 'smelt steel')
  assert.ok(fs.existsSync(path.join(tmp.dir, 'config.json')))
  assert.equal(read(path.join(tmp.dir, 'world.json')).current, A)
  assert.equal(brain.output().includes('different world'), false)

  // 2. The server restarts with another save while this brain keeps running: it ends, asking to be started again
  bridge.helloExtra = { worldId: B, worldName: 'Skyblock' }
  bridge.restart()
  assert.equal(await brain.exited, 75, diag())
  assert.match(brain.output(), /the game server has loaded Skyblock/)

  // 3. Started again: an empty world, and both lines have the notice in their queues
  brain = startBrain(tmp.dir, bridge)
  await waitFor('the brain connected again', () => bridge.connectedClients === 1 && fs.existsSync(inWorld(B, 'talk-state.json')), 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.equal(fs.existsSync(inWorld(B, 'memory.json')), false)
  assert.equal(fs.existsSync(inWorld(B, 'methods.json')), false)
  // Neither line has had a turn yet (there is no model): both are still to be told, and a restart would not lose that
  assert.deepEqual(read(path.join(tmp.dir, 'world.json')).untold, { from: A, beenHere: false, lines: ['talk', 'work'] })
  const logs = fs.readdirSync(path.join(tmp.dir, 'logs')).filter((f) => f.startsWith('activity-')).map((f) => fs.readFileSync(path.join(tmp.dir, 'logs', f), 'utf8')).join('')
  assert.match(logs, /has loaded a different world: \\"Skyblock\\" \(the last session was in \\"World\\"\)/)
  await stop()

  // 4. Back in the first world: what it kept there is there
  bridge.helloExtra = { worldId: A, worldName: 'World' }
  brain = startBrain(tmp.dir, bridge)
  await waitFor('the brain connected in the first world', () => bridge.connectedClients === 1 && read(path.join(tmp.dir, 'world.json')).current === A, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
  assert.equal(read(inWorld(A, 'memory.json')).notes.job.text, 'smelt steel')
  // Neither line had a turn in the other world, so to them nothing happened in between: there is nothing to tell
  assert.equal(read(path.join(tmp.dir, 'world.json')).untold, undefined)
  await stop()
}, 90_000)
