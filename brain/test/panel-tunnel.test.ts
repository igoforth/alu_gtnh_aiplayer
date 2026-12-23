// Requests the game server's mod relays for a player it let in: the key stands in for a session, and "owners only"
// is decided here, where the owner list is.
import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { TUNNEL_KEY_HEADER, TUNNEL_OWNER_HEADER, TUNNEL_PLAYER_HEADER, tunnelKey } from '../src/panel/auth.ts'
import { PanelServer } from '../src/panel/server.ts'
import { ActivityLog } from '../src/store/activity-log.ts'
import { ConfigStore } from '../src/store/config.ts'
import { FeedbackStore } from '../src/store/feedback.ts'
import { HistoryStore } from '../src/store/history.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { UsageStore } from '../src/store/usage.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { tmpDir } from './helpers.ts'

type Finish = { onTestFinished(fn: () => void | Promise<void>): void }

const KEY = tunnelKey('a-bridge-token')

async function panel(t: Finish, key: string | undefined, owners: string[] = []) {
  const tmp = tmpDir()
  const config = new ConfigStore(tmp.dir)
  config.update((c) => {
    c.bot.owners = owners
  })
  const server = new PanelServer({
    config,
    ...(key !== undefined ? { tunnelKey: key } : {}),
    memory: new MemoryStore(tmp.dir, () => config.get().bot.limits.memoryMaxChars),
    usage: new UsageStore(tmp.dir),
    log: new ActivityLog(),
    history: new HistoryStore(tmp.dir),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals')),
    design: new DesignWorkspace({ dataDir: tmp.dir }),
    feedback: new FeedbackStore(tmp.dir),
    icons: false,
    bridge: new BridgeApi(new FakeGame()),
    bridgeStatus: () => ({ state: 'waiting', address: '127.0.0.1:1' }),
    agent: {
      handleEvent: () => {},
      status: () => ({ busy: false, pending: 0, background: 0, botOnline: false, trackedTasks: [] }),
      ownCancel: (fn) => fn(),
      stopRoutine: () => true,
    },
    reminders: { list: () => [], remove: () => false },
    testConnection: async () => ({ ok: true, durationMs: 1, model: 'm', reply: 'pong' }),
    listModels: async () => ({ ok: true, models: [] }),
  })
  const { port } = await server.listen('127.0.0.1', 0)
  t.onTestFinished(async () => {
    await server.close()
    tmp.cleanup()
  })
  return async (route: string, headers: Record<string, string>) => {
    const res = await fetch(`http://127.0.0.1:${port}${route}`, { headers })
    return { status: res.status, json: (await res.json()) as any }
  }
}

describe('the panel relayed by the mod', () => {
  it('works out the key the mod works out', () => {
    // The same token gives this in the mod's TunnelTest.
    assert.equal(KEY, 'Yq9XZp8wwoa-3OG1sPB5SM_6GVoYCtFPNsTPXMtNyFU')
  })

  it('takes the key in place of a session', async (t) => {
    const call = await panel(t, KEY)
    assert.equal((await call('/api/status', {})).status, 401)
    assert.equal((await call('/api/status', { [TUNNEL_KEY_HEADER]: 'wrong' })).status, 401)
    const relayed = { [TUNNEL_KEY_HEADER]: KEY, [TUNNEL_PLAYER_HEADER]: 'Steve' }
    assert.equal((await call('/api/status', relayed)).status, 200)
    assert.equal((await call('/api/session', relayed)).json.authenticated, true)
  })

  it('takes no key when the mod did not start this brain', async (t) => {
    const call = await panel(t, undefined)
    assert.equal((await call('/api/status', { [TUNNEL_KEY_HEADER]: KEY })).status, 401)
  })

  it('lets only owners in when the mod asks for owners', async (t) => {
    const call = await panel(t, KEY, ['Alex'])
    const as = (player: string) => ({ [TUNNEL_KEY_HEADER]: KEY, [TUNNEL_PLAYER_HEADER]: player, [TUNNEL_OWNER_HEADER]: '1' })
    assert.equal((await call('/api/status', as('alex'))).status, 200)
    const refused = await call('/api/session', as('Steve'))
    assert.equal(refused.status, 403)
    assert.equal(refused.json.error.code, 'not_owner')
    // Without the mark the mod has let the player in by another rule
    assert.equal((await call('/api/status', { [TUNNEL_KEY_HEADER]: KEY, [TUNNEL_PLAYER_HEADER]: 'Steve' })).status, 200)
  })

  it('counts nobody as an owner while the owner list is empty', async (t) => {
    const call = await panel(t, KEY, [])
    const res = await call('/api/status', { [TUNNEL_KEY_HEADER]: KEY, [TUNNEL_PLAYER_HEADER]: 'Steve', [TUNNEL_OWNER_HEADER]: '1' })
    assert.equal(res.status, 403)
  })
})
