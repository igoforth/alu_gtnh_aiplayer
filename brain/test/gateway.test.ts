// One panel for the whole squad (panel/gateway.ts): the leader's panel passes what is asked about a member on to that
// member's own panel. Two real PanelServers that meet only in the squad's shared file, as two brains would.

import assert from 'node:assert/strict'
import http from 'node:http'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { doorUrl } from '../src/panel/gateway.ts'
import { PanelServer } from '../src/panel/server.ts'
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
import { tmpDir, waitFor } from './helpers.ts'

type T = { onTestFinished(fn: () => void | Promise<void>): void }

async function brain(t: T, shared: string, name: string, role: 'leader' | 'member') {
  const tmp = tmpDir()
  const config = new ConfigStore(tmp.dir, overridesFromEnv({}))
  config.update((c) => {
    c.bot.name = name
  })
  const squad = new SquadStore(shared, { id: `id-${name}`, name, role })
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
    bridge: new BridgeApi(new FakeGame()),
    bridgeStatus: () => ({ state: 'connected', address: '127.0.0.1:1' }),
    agent: {
      handleEvent: (ev) => void (ev.type === 'panel_command' && said.push(ev.text)),
      status: () => ({ busy: false, pending: 0, background: 0, botOnline: true, trackedTasks: [] }),
      ownCancel: async (fn) => fn(),
    },
    reminders: { list: () => [], remove: () => false },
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
  return { config, squad, log, said, clock, state, restart, origin: () => `http://127.0.0.1:${state.port}` }
}

async function pair(t: T) {
  const shared = tmpDir()
  const alpha = await brain(t, shared.dir, 'Alpha', 'leader')
  const beta = await brain(t, shared.dir, 'Beta', 'member')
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

  it('GET /api/squad: everyone, their jobs and claims; a member and a bot on its own have none to show', async (t) => {
    const { alpha, beta, ask } = await pair(t)
    const job = alpha.squad.assign('Beta', 'Nightfall', 'Make 64 plates', 'talk', Date.now())
    beta.squad.report(job.id, 'question', 'Which furnace?', Date.now())
    beta.squad.claim('furnace 2', { job: job.id }, Date.now())
    const { squad } = (await ask('GET', '/api/squad')).json
    assert.deepEqual(squad.members.map((m: { id: string; role: string; running: boolean }) => [m.id, m.role, m.running]), [['id-Alpha', 'leader', true], ['id-Beta', 'member', true]])
    assert.equal(squad.jobs[0].codename, 'Nightfall')
    assert.equal(squad.jobs[0].waiting, true)
    assert.equal(squad.claims[0].what, 'furnace 2')
    assert.deepEqual((await ask('GET', '/bots/id-Beta/api/squad')).json, { squad: null })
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
