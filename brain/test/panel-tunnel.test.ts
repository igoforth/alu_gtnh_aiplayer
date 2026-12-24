// Requests the game server's mod relays for a player it let in: the key stands in for a session, and "owners only"
// is decided here, where the owner list is.
import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { TUNNEL_KEY_HEADER, TUNNEL_OWNER_HEADER, TUNNEL_PLAYER_HEADER, tunnelKey } from '../src/panel/auth.ts'
import { ConfigStore } from '../src/store/config.ts'
import { tmpDir } from './helpers.ts'
import { panelClient, panelDeps, startPanel } from './panel-harness.ts'

const KEY = tunnelKey('a-bridge-token')

async function panel(key: string | undefined, owners: string[] = []) {
  const { dir } = tmpDir()
  const config = new ConfigStore(dir)
  config.update((c) => {
    c.bot.owners = owners
  })
  const { origin } = await startPanel(panelDeps(dir, { config, ...(key !== undefined ? { tunnelKey: key } : {}), bridgeStatus: () => ({ state: 'waiting', address: '127.0.0.1:1' }) }))
  const { call } = panelClient(() => origin, () => '')
  return (route: string, headers: Record<string, string>) => call('GET', route, undefined, headers)
}

describe('the panel relayed by the mod', () => {
  it('works out the key the mod works out', () => {
    // The same token gives this in the mod's TunnelTest.
    assert.equal(KEY, 'Yq9XZp8wwoa-3OG1sPB5SM_6GVoYCtFPNsTPXMtNyFU')
  })

  it('takes the key in place of a session', async () => {
    const call = await panel(KEY)
    assert.equal((await call('/api/status', {})).status, 401)
    assert.equal((await call('/api/status', { [TUNNEL_KEY_HEADER]: 'wrong' })).status, 401)
    const relayed = { [TUNNEL_KEY_HEADER]: KEY, [TUNNEL_PLAYER_HEADER]: 'Steve' }
    assert.equal((await call('/api/status', relayed)).status, 200)
    assert.equal((await call('/api/session', relayed)).json.authenticated, true)
  })

  it('takes no key when the mod did not start this brain', async () => {
    const call = await panel(undefined)
    assert.equal((await call('/api/status', { [TUNNEL_KEY_HEADER]: KEY })).status, 401)
  })

  it('lets only owners in when the mod asks for owners', async () => {
    const call = await panel(KEY, ['Alex'])
    const as = (player: string) => ({ [TUNNEL_KEY_HEADER]: KEY, [TUNNEL_PLAYER_HEADER]: player, [TUNNEL_OWNER_HEADER]: '1' })
    assert.equal((await call('/api/status', as('alex'))).status, 200)
    const refused = await call('/api/session', as('Steve'))
    assert.equal(refused.status, 403)
    assert.equal(refused.json.error.code, 'not_owner')
    // Without the mark the mod has let the player in by another rule
    assert.equal((await call('/api/status', { [TUNNEL_KEY_HEADER]: KEY, [TUNNEL_PLAYER_HEADER]: 'Steve' })).status, 200)
  })

  it('counts nobody as an owner while the owner list is empty', async () => {
    const call = await panel(KEY, [])
    const res = await call('/api/status', { [TUNNEL_KEY_HEADER]: KEY, [TUNNEL_PLAYER_HEADER]: 'Steve', [TUNNEL_OWNER_HEADER]: '1' })
    assert.equal(res.status, 403)
  })
})
