// One panel for the whole squad (panel/gateway.ts): the leader's panel passes what is asked about a member on to that
// member's own panel. Two real PanelServers that meet only in the squad's shared file, as two brains would.

import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import type { BridgeErrorCode } from '../src/bridge/protocol.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { doorUrl } from '../src/panel/gateway.ts'
import { PanelServer } from '../src/panel/server.ts'
import { SkinPictures } from '../src/panel/skin.ts'
import type { PanelDeps } from '../src/panel/server.ts'
import { ActivityLog } from '../src/store/activity-log.ts'
import { ConfigStore, overridesFromEnv } from '../src/store/config.ts'
import { FeedbackStore } from '../src/store/feedback.ts'
import { HistoryStore } from '../src/store/history.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { SQUAD_GONE_MS, SquadStore } from '../src/store/squad.ts'
import { UsageStore } from '../src/store/usage.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { encodePng, tmpDir, waitFor } from './helpers.ts'
import { MockSquad } from './mock-squad.ts'

type T = { onTestFinished(fn: () => void | Promise<void>): void }

const SKIN_PNG = encodePng({ width: 64, height: 64, rgba: Buffer.alloc(64 * 64 * 4, 0x80) })

async function brain(t: T, shared: string, name: string, role: 'leader' | 'member', more: { identity?: string; managed?: boolean } = {}) {
  const tmp = tmpDir()
  const config = new ConfigStore(tmp.dir, overridesFromEnv({}))
  config.update((c) => {
    c.bot.name = name
  })
  const squad = new SquadStore(shared, { id: `id-${name}`, name, role, ...(more.identity ? { identity: more.identity } : {}) })
  const game = new FakeGame()
  squad.join(Date.now())
  const log = new ActivityLog()
  const said: string[] = []
  const clock = { ahead: 0 }
  const deps: PanelDeps = {
    config,
    memory: new MemoryStore(tmp.dir, () => 4000),
    usage: new UsageStore(tmp.dir),
    log,
    history: new HistoryStore(tmp.dir),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals')),
    design: new DesignWorkspace({ dataDir: tmp.dir }),
    feedback: new FeedbackStore(tmp.dir),
    icons: false,
    squad,
    ...(more.managed ? { managed: true } : {}),
    bridge: new BridgeApi(game),
    bridgeStatus: () => ({ state: 'connected', address: '127.0.0.1:1' }),
    agent: {
      handleEvent: (ev) => void (ev.type === 'panel_command' && said.push(ev.text)),
      status: () => ({ busy: false, pending: 0, background: 0, botOnline: true, trackedTasks: [] }),
      ownCancel: async (fn) => fn(),
    },
    reminders: { list: () => [], remove: () => false },
    skinPictures: new SkinPictures({ fetch: (async () => new Response(SKIN_PNG, { headers: { 'content-type': 'image/png' } })) as typeof globalThis.fetch }),
    testConnection: async (p) => ({ ok: true, durationMs: 1, model: p.model, reply: 'pong' }),
    listModels: async () => ({ ok: true, models: [] }),
    now: () => Date.now() + clock.ahead,
  }
  const start = async () => {
    const panel = new PanelServer(deps)
    const { port } = await panel.listen('127.0.0.1', 0)
    return { panel, port }
  }
  const running = await start()
  const state = { ...running }
  t.onTestFinished(async () => {
    await state.panel.close()
    squad.close()
    tmp.cleanup()
  })
  const restart = async () => {
    await state.panel.close()
    Object.assign(state, await start())
  }
  return { config, squad, game, log, said, clock, state, restart, origin: () => `http://127.0.0.1:${state.port}` }
}

async function pair(t: T, more: { managed?: boolean } = {}) {
  const shared = tmpDir()
  const alpha = await brain(t, shared.dir, 'Alpha', 'leader', more)
  const beta = await brain(t, shared.dir, 'Beta', 'member', more.managed ? { identity: 'beta', managed: true } : {})
  t.onTestFinished(() => shared.cleanup())
  const login = await fetch(`${alpha.origin()}/api/login`, {
    method: 'POST',
    headers: { origin: alpha.origin(), 'content-type': 'application/json' },
    body: JSON.stringify({ password: alpha.config.get().panel.password }),
  })
  const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!
  /** A request to the leader's panel, as its pages send it. */
  const ask = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${alpha.origin()}${route}`, {
      method,
      headers: { cookie, ...(method === 'GET' ? {} : { origin: alpha.origin(), 'content-type': 'application/json' }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await res.text()
    return { status: res.status, headers: res.headers, text, json: text.startsWith('{') ? JSON.parse(text) : undefined }
  }
  return { shared: shared.dir, alpha, beta, cookie, ask }
}

/** The game server keeps the squad's members and runs them: its three methods on a fake game. */
function keptBy(game: FakeGame): MockSquad {
  const kept = new MockSquad({ fail: (code, message) => new BridgeError(code as BridgeErrorCode, message), emit: () => {} })
  Object.assign(game.handlers, kept.handlers())
  return kept
}

const keyOf = (shared: string): string => {
  const db = new DatabaseSync(path.join(shared, 'squad.db'))
  const row = db.prepare("SELECT panel_key FROM member WHERE name = 'Beta'").get()
  db.close()
  return String(row?.panel_key)
}

describe("the leader's panel for the whole squad", () => {
  it("reads and writes go to the member's brain with the leader's login alone", async (t) => {
    const { alpha, beta, ask } = await pair(t)
    assert.equal((await ask('GET', '/api/overview')).json.bot.name, 'Alpha')
    assert.equal((await ask('GET', '/bots/id-Beta/api/overview')).json.bot.name, 'Beta')
    const sent = await ask('POST', '/bots/id-Beta/api/command', { text: 'Beta, come home' })
    assert.equal(sent.status, 200)
    assert.deepEqual(beta.said, ['Beta, come home'])
    assert.deepEqual(alpha.said, [])
    // The query, the language and the member's own error answers come through
    const wrong = await ask('GET', '/bots/id-Beta/api/feedback/view?id=f99', undefined, { 'x-panel-lang': 'zho' })
    assert.equal(wrong.status, 404)
    assert.match(wrong.json.error.message, /[一-鿿]/)
  })

  it("a member's face is sent once: a browser that says which picture it has is told it still has it", async (t) => {
    const { beta, ask } = await pair(t)
    const value = Buffer.from(JSON.stringify({ textures: { SKIN: { url: 'http://textures.minecraft.net/texture/b7' } } })).toString('base64')
    beta.config.update((c) => {
      c.bot.skin = { account: 'Notch', value, signature: 'c2ln' }
    })
    const first = await ask('GET', '/bots/id-Beta/api/bot/skin.png')
    assert.deepEqual([first.status, first.headers.get('etag'), first.headers.get('cache-control')], [200, 'W/"b7"', 'private, no-cache'])
    const again = await ask('GET', '/bots/id-Beta/api/bot/skin.png', undefined, { 'if-none-match': 'W/"b7"' })
    assert.deepEqual([again.status, again.headers.get('etag'), again.text], [304, 'W/"b7"', ''])
  })

  it('without a login, or with a write from another site, nothing reaches the member', async (t) => {
    const { beta, ask } = await pair(t)
    assert.equal((await ask('GET', '/bots/id-Beta/api/overview', undefined, { cookie: '' })).status, 401)
    assert.equal((await ask('POST', '/bots/id-Beta/api/command', { text: 'x' }, { origin: 'http://elsewhere.example' })).status, 403)
    assert.deepEqual(beta.said, [])
  })

  it("a member's panel lets in only who shows its key, and only itself knows its login", async (t) => {
    const { shared, alpha, beta, ask } = await pair(t)
    const direct = (headers: Record<string, string>) => fetch(`${beta.origin()}/api/overview`, { headers }).then((r) => r.status)
    assert.equal(await direct({}), 401)
    assert.equal(await direct({ 'x-aiplayer-squad-key': 'guess' }), 401)
    assert.equal(await direct({ 'x-aiplayer-squad-key': keyOf(shared) }), 200)
    // The leader's own panel has no such key: a member's does not open it
    assert.equal((await fetch(`${alpha.origin()}/api/overview`, { headers: { 'x-aiplayer-squad-key': keyOf(shared) } })).status, 401)
    for (const route of ['/session', '/login', '/logout', '/settings/password']) assert.equal((await ask('POST', `/bots/id-Beta/api${route}`, {})).status, 404, route)
    // What the browser gets has no trace of the key
    assert.ok(!(await ask('GET', '/api/squad')).text.includes(keyOf(shared)))
  })

  it("the member's live log streams through, and the member stops streaming when the browser leaves", async (t) => {
    const { alpha, beta, cookie } = await pair(t)
    let got = ''
    const req = http.get(`${alpha.origin()}/bots/id-Beta/api/events`, { headers: { cookie } }, (res) => {
      assert.match(String(res.headers['content-type']), /event-stream/)
      res.on('data', (c) => (got += c))
      res.on('error', () => {})
    })
    req.on('error', () => {})
    await waitFor('the stream opens', () => got.includes('retry'))
    beta.log.add({ kind: 'info', text: 'a line of Beta' })
    alpha.log.add({ kind: 'info', text: 'a line of Alpha' })
    await waitFor('the line arrives', () => got.includes('a line of Beta'))
    assert.ok(!got.includes('a line of Alpha'))
    const streams = (beta.state.panel as unknown as { streams: Set<unknown> }).streams
    assert.equal(streams.size, 1)
    req.destroy()
    await waitFor('the member lets go', () => streams.size === 0)
  })

  it("a member that restarts gets a new key and is reached again; one that is down is said to be, without logging the browser out", async (t) => {
    const { shared, alpha, beta, ask } = await pair(t)
    const before = keyOf(shared)
    await beta.restart()
    assert.notEqual(keyOf(shared), before)
    assert.equal((await ask('GET', '/bots/id-Beta/api/overview')).status, 200)
    // A key the member does not take is the member's trouble, not a lost session
    const db = new DatabaseSync(path.join(shared, 'squad.db'))
    db.exec("UPDATE member SET panel_key = 'old' WHERE name = 'Beta'")
    db.close()
    assert.equal((await ask('GET', '/bots/id-Beta/api/overview')).status, 503)
    await beta.state.panel.close()
    const down = await ask('GET', '/bots/id-Beta/api/overview')
    assert.equal(down.status, 503)
    assert.match(down.json.error.message, /Beta's brain does not answer/)
    alpha.clock.ahead = SQUAD_GONE_MS
    assert.match((await ask('GET', '/bots/id-Beta/api/overview')).json.error.message, /Beta's brain is not running/)
    assert.equal((await ask('GET', '/bots/id-Nobody/api/overview')).json.error.code, 'no_such_bot')
    assert.equal((await ask('GET', '/bots/id-Alpha/api/overview')).status, 404)
  })

  it('GET /api/squad: everyone and what each is doing; a member and a bot on its own have none to show', async (t) => {
    const { ask } = await pair(t)
    const { squad } = (await ask('GET', '/api/squad')).json
    assert.deepEqual(Object.keys(squad), ['members'])
    assert.deepEqual(squad.members.map((m: { id: string; role: string; running: boolean }) => [m.id, m.role, m.running]), [['id-Alpha', 'leader', true], ['id-Beta', 'member', true]])
    assert.deepEqual((await ask('GET', '/bots/id-Beta/api/squad')).json, { squad: null })
  })

  it('GET /api/squad on a game server that runs the squad: every member it keeps, running or not, without the speaking styles', async (t) => {
    const { alpha, ask } = await pair(t, { managed: true })
    const kept = keptBy(alpha.game)
    kept.add('Beta', { state: 'running', botOnline: true, job: 'Mines ores.', style: 'Gruff. '.repeat(200) })
    kept.add('Gamma', { skin: 'Notch' })
    const { squad } = (await ask('GET', '/api/squad')).json
    assert.deepEqual(squad.members.map((m: { name: string; identity?: string }) => [m.name, m.identity]), [['Alpha', undefined], ['Beta', 'beta']])
    assert.deepEqual([squad.managed.max, squad.managed.running], [6, 1])
    assert.deepEqual(squad.managed.identities.map(({ createdAt: _at, ...m }: { createdAt: number }) => m), [
      { id: 'beta', name: 'Beta', state: 'running', botOnline: true, job: 'Mines ores.' },
      { id: 'gamma', name: 'Gamma', state: 'stopped', skin: 'Notch' },
    ])
    // Asked of the game once for several looks in a row
    await ask('GET', '/api/squad')
    assert.equal(alpha.game.callsOf('squad.list').length, 1)
  })

  it('POST /api/squad/start and /stop: the leader starts a member that exists, makes a new one and sends one out; what the game server refuses comes back with its reason', async (t) => {
    const { alpha, beta, ask } = await pair(t, { managed: true })
    const kept = keptBy(alpha.game)
    kept.add('Beta')
    const started = await ask('POST', '/api/squad/start', { id: 'beta', job: 'Smelts.' })
    assert.deepEqual([started.status, started.json], [200, { id: 'beta', name: 'Beta', state: 'starting' }])
    // The form's empty fields are fields not filled in
    const made = await ask('POST', '/api/squad/start', { create: { name: ' Delta ', job: 'Mines ores.', style: '', skin: '' } })
    assert.deepEqual([made.status, made.json], [200, { id: 'delta', name: 'Delta', state: 'starting' }])
    assert.deepEqual(alpha.game.callsOf('squad.start'), [{ id: 'beta', set: { job: 'Smelts.' } }, { create: { name: 'Delta', job: 'Mines ores.' } }])
    // The change shows at once, not when the last answer has aged
    assert.deepEqual((await ask('GET', '/api/squad')).json.squad.managed.running, 2)
    const stopped = await ask('POST', '/api/squad/stop', { id: 'delta' })
    assert.deepEqual([stopped.status, stopped.json], [200, { id: 'delta', state: 'stopping' }])
    assert.deepEqual(alpha.log.recent(0, 10).map((e) => e.text).slice(-3), ["Beta's brain was started from the panel.", 'Delta was created as a new member of the squad and started from the panel.', 'Delta was sent out from the panel: its body leaves the game and its brain ends.'])

    const errorOf = async (route: string, body: unknown, headers: Record<string, string> = {}) => {
      const res = await ask('POST', route, body, headers)
      return [res.status, res.json?.error?.code]
    }
    assert.deepEqual(await errorOf('/api/squad/start', { id: 'nobody' }), [404, 'no_such_bot'])
    assert.deepEqual(await errorOf('/api/squad/stop', { id: 'nobody' }), [404, 'no_such_bot'])
    assert.deepEqual(await errorOf('/api/squad/start', { create: { name: 'two words' } }), [400, 'bad_request'])
    assert.deepEqual(await errorOf('/api/squad/start', { create: { name: 'Eta', job: 'x'.repeat(601) } }), [400, 'bad_request'])
    assert.deepEqual(await errorOf('/api/squad/start', { id: 'beta', skin: 'not a name' }), [400, 'bad_request'])
    assert.deepEqual(await errorOf('/api/squad/start', {}), [400, 'bad_request'])
    kept.humans.add('steve')
    const person = await ask('POST', '/api/squad/start', { create: { name: 'Steve' } })
    assert.deepEqual([person.status, person.json.error.code, person.json.error.message], [409, 'refused', 'The game server refused it: Steve is the name of a player who has played here'])
    kept.max = 1
    assert.deepEqual(await errorOf('/api/squad/start', { create: { name: 'Eta' } }), [409, 'refused'])
    kept.max = 6
    kept.preparing = true
    assert.deepEqual(await errorOf('/api/squad/start', { create: { name: 'Eta' } }), [503, 'preparing'])
    // Only the leader's panel, only logged in, only from its own pages
    assert.deepEqual(await errorOf('/bots/id-Beta/api/squad/start', { id: 'beta' }), [404, 'not_found'])
    assert.deepEqual(await errorOf('/api/squad/stop', { id: 'beta' }, { cookie: '' }), [401, 'unauthorized'])
    assert.deepEqual(await errorOf('/api/squad/stop', { id: 'beta' }, { origin: 'http://elsewhere.example' }), [403, 'bad_origin'])
    assert.equal(beta.game.callsOf('squad.start').length, 0)
    assert.equal(alpha.game.callsOf('squad.stop').length, 2)
  })

  it('a game server from before it ran squads: the squad shows as it did, and starting or sending out says what is missing', async (t) => {
    const { alpha, ask } = await pair(t)
    assert.deepEqual(Object.keys((await ask('GET', '/api/squad')).json.squad), ['members'])
    const old = await ask('POST', '/api/squad/start', { id: 'beta' })
    assert.deepEqual([old.status, old.json.error.code], [501, 'old_body'])
    assert.equal((await ask('POST', '/api/squad/stop', { id: 'beta' })).status, 501)
    // Not asked again with every look
    await ask('GET', '/api/squad')
    assert.equal(alpha.game.callsOf('squad.list').length, 1)
  })

  it("a managed brain's game connection is shown and not set; a member's job is set on its own settings", async (t) => {
    const { ask } = await pair(t, { managed: true })
    assert.equal((await ask('GET', '/api/settings')).json.managed, true)
    const refused = await ask('PUT', '/api/settings/bridge', { port: 25591, tokenFile: '/tmp/token.txt' })
    assert.deepEqual([refused.status, refused.json.error.code], [409, 'managed'])
    assert.equal((await ask('GET', '/api/bot')).json.squadRole, 'leader')
    assert.deepEqual([(await ask('GET', '/bots/id-Beta/api/bot')).json.squadRole, (await ask('GET', '/bots/id-Beta/api/bot')).json.bot.job], ['member', ''])
    const saved = await ask('PUT', '/bots/id-Beta/api/bot', { job: ' Mines ores. ' })
    assert.deepEqual([saved.status, saved.json.bot.job], [200, 'Mines ores.'])
    assert.equal((await ask('PUT', '/bots/id-Beta/api/bot', { job: 'x'.repeat(601) })).status, 400)
    const plain = await pair(t)
    assert.equal((await plain.ask('GET', '/api/settings')).json.managed, false)
  })

  it('a shared file from before the panels were joined gets what is missing', (t) => {
    const shared = tmpDir()
    const old = new DatabaseSync(path.join(shared.dir, 'squad.db'))
    old.exec("CREATE TABLE member (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, role TEXT NOT NULL, seen_at INTEGER NOT NULL, doing TEXT NOT NULL, call INTEGER); INSERT INTO member VALUES ('b', 'Beta', 'member', 1, '{}', NULL)")
    old.close()
    const store = new SquadStore(shared.dir, { id: 'b', name: 'Beta', role: 'member' })
    t.onTestFinished(() => {
      store.close()
      shared.cleanup()
    })
    store.join(1000)
    store.openDoor('http://127.0.0.1:1', 'k')
    assert.deepEqual(store.memberDoor('b', 1000), { name: 'Beta', door: { url: 'http://127.0.0.1:1', key: 'k' } })
  })

  it('a panel that listens on every interface is asked over the loopback', () => {
    assert.equal(doorUrl('0.0.0.0', 1), 'http://127.0.0.1:1')
    assert.equal(doorUrl('::', 1), 'http://[::1]:1')
    assert.equal(doorUrl('192.168.1.5', 1), 'http://192.168.1.5:1')
  })
})
