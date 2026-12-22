// Map waypoints: what a bot shares through the Share Where I am mod, and how it hears what players share.

import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'vitest'
import { describeEvent, fromBridgeEvent } from '../src/agent/events.ts'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { TALK_TOOLS, WORK_TOOLS, runTool } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/index.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { tmpDir } from './helpers.ts'

const NOW = 1_800_000_000_000

function setup(t: { onTestFinished(fn: () => void): void }) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  const game = new FakeGame()
  const spoke: { kind: string; text: string }[] = []
  const ctx: ToolContext = {
    botName: 'Alu',
    bridge: new BridgeApi(game),
    memory: new MemoryStore(tmp.dir, () => 300),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals')),
    defaultPlayer: () => undefined,
    reminders: { add: (dueAt) => ({ id: 'r1', dueAt }) },
    hooks: { spoke: (info) => spoke.push(info) },
    now: () => NOW,
  }
  return { game, spoke, run: (input: unknown) => runTool(TALK_TOOLS, ctx, 'share_waypoint', input) }
}

const heard = (data: Record<string, unknown>) => fromBridgeEvent({ event: 'waypoint', seq: 1, time: NOW, data }, 'Alu', NOW)

describe('share_waypoint', () => {
  it('is the talk line\'s, like the other ways of speaking to players', () => {
    assert.ok(TALK_TOOLS.some((tool) => tool.name === 'share_waypoint'))
    assert.ok(!WORK_TOOLS.some((tool) => tool.name === 'share_waypoint'))
  })

  it('sends the place to the body, says what was shared, and logs it as something the bot said', async (t) => {
    const s = setup(t)
    s.game.handlers['waypoint.share'] = (p) => ({ name: p.name, x: p.x, y: p.y, z: p.z, dim: 0, note: p.note })
    const res = await s.run({ name: 'Oil field 3', x: 1204, y: 62, z: -880, note: 'Rich oil' })
    assert.deepEqual(s.game.callsOf('waypoint.share'), [{ bot: 'Alu', name: 'Oil field 3', x: 1204, y: 62, z: -880, note: 'Rich oil' }])
    assert.equal(res.isError, undefined)
    assert.equal(res.content, 'Shared "Oil field 3" at (1204,62,-880) in overworld (dim 0) with everyone online: players who have JourneyMap see it in chat with a [Save] button. Nothing shows whether anyone saved it.')
    assert.deepEqual(s.spoke, [{ kind: 'say', text: '[shared a map waypoint: "Oil field 3" at (1204,62,-880) in overworld (dim 0); note: Rich oil]' }])
  })

  it('passes a named dimension on as dim', async (t) => {
    const s = setup(t)
    s.game.handlers['waypoint.share'] = (p) => ({ name: p.name, x: p.x, y: p.y, z: p.z, dim: p.dim })
    await s.run({ name: 'Portal', x: 10, y: 70, z: 20, dimension: -1 })
    assert.equal(s.game.callsOf('waypoint.share')[0]!.dim, -1)
  })

  it('says to give the coordinates in chat when the server lacks the mod or the body is older', async (t) => {
    const s = setup(t)
    s.game.handlers['waypoint.share'] = () => {
      throw new BridgeError('not_found', 'this server has no Share Where I am mod, so a waypoint cannot be shared; say the coordinates in chat')
    }
    const missing = await s.run({ name: 'Base', x: 0, y: 64, z: 0 })
    assert.equal(missing.isError, true)
    assert.equal(missing.content, 'This server has no Share Where I am mod, so waypoints cannot be shared: say the coordinates in chat instead.')
    s.game.handlers['waypoint.share'] = () => {
      throw new BridgeError('unknown_method', 'unknown method waypoint.share')
    }
    const old = await s.run({ name: 'Base', x: 0, y: 64, z: 0 })
    assert.equal(old.content, 'The body on the game server is older than waypoint sharing: say the coordinates in chat instead.')
    assert.deepEqual(s.spoke, [])
  })
})

describe('a waypoint someone shares', () => {
  it('is heard as a line of public chat from the one who shared it, with where they stood', () => {
    const ev = heard({ kind: 'share', player: 'Steve', uuid: 'u', isBot: false, name: 'Oil 3', x: 1204, y: 62, z: -880, dim: 0, speaker: { block: { x: 1, y: 64, z: 2 }, facing: 'north' } })!
    assert.equal(ev.type, 'chat')
    assert.equal(describeEvent(ev).split('\n')[0], 'Steve says: [shared a map waypoint: "Oil 3" at (1204,62,-880) in overworld (dim 0)]')
    assert.ok(ev.type === 'chat' && ev.speaker !== undefined)
  })

  it('names every dimension it shows in when there are several, and carries the note', () => {
    const ev = heard({ kind: 'share', player: 'Steve', uuid: 'u', isBot: false, name: 'Portal', x: 10, y: 70, z: 20, dim: -1, dims: [-1, 0], note: 'the near one' })!
    assert.equal(describeEvent(ev), 'Steve says: [shared a map waypoint: "Portal" at (10,70,20) in nether (dim -1); it shows in dimensions -1, 0; note: the near one]')
  })

  it('a place pointed out with the beacon key has no name of its own', () => {
    const ev = heard({ kind: 'mark', player: 'Steve', uuid: 'u', isBot: false, name: 'Steve', x: 5, y: 64, z: 6, dim: 0 })!
    assert.equal(describeEvent(ev), 'Steve says: [pointed out a place with a beacon: (5,64,6) in overworld (dim 0)]')
  })

  it("is marked when another bot shared it; the bot's own and ones that are not a place are not heard", () => {
    const other = heard({ kind: 'share', player: 'Beta', uuid: 'u', isBot: true, name: 'Tin', x: 1, y: 2, z: 3, dim: 0 })!
    assert.equal(describeEvent(other), 'Beta (another bot) says: [shared a map waypoint: "Tin" at (1,2,3) in overworld (dim 0)]')
    assert.equal(heard({ kind: 'share', player: 'alu', uuid: 'u', isBot: true, name: 'Tin', x: 1, y: 2, z: 3, dim: 0 }), undefined)
    assert.equal(heard({ kind: 'share', player: 'Steve', uuid: 'u', isBot: false, name: 'Tin', x: 1, y: 2, dim: 0 }), undefined)
    assert.equal(heard({ kind: 'share', player: 'Steve', uuid: 'u', isBot: false, name: 'Tin', x: 1, y: 2, z: 3 }), undefined)
    assert.equal(heard({ kind: 'other', player: 'Steve', uuid: 'u', isBot: false, name: 'Tin', x: 1, y: 2, z: 3, dim: 0 }), undefined)
  })
})
