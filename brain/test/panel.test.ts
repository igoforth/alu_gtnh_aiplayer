import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import type { AgentEvent } from '../src/agent/events.ts'
import { defaultPersona } from '../src/agent/prompt.ts'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import { setFallbackLanguage } from '../src/i18n/index.ts'
import type { ProviderConfig, RemoteModelsResult, TestConnectionResult } from '../src/llm/index.ts'
import { ChatGptAccount, LlmError } from '../src/llm/index.ts'
import { TOKEN_URL } from '../src/llm/chatgpt-auth.ts'
import { DesignWorkspace, decodePng } from '../src/design/index.ts'
import { itemLines, parseItemIcons } from '../src/packdata/icons.ts'
import type { ItemIcons } from '../src/packdata/icons.ts'
import { ItemTable, StructureBook, TooltipTable, loadPackData } from '../src/packdata/index.ts'
import type { GuideBook, PackData, TextureAtlas } from '../src/packdata/index.ts'
import { PanelLive } from '../src/panel/live.ts'
import { PanelServer } from '../src/panel/server.ts'
import { SkinPictures } from '../src/panel/skin.ts'
import type { SkinLookup } from '../src/panel/skin.ts'
import { PlannerEngine } from '../src/planner/engine.ts'
import { NATIVE_PROJECT_EXAMPLE } from '../src/planner/model.ts'
import { PlannerWorkspace } from '../src/planner/workspace.ts'
import { ActivityLog } from '../src/store/activity-log.ts'
import { ConfigStore, overridesFromEnv } from '../src/store/config.ts'
import { ServerSettingsStore } from '../src/store/server-settings.ts'
import { FeedbackStore } from '../src/store/feedback.ts'
import { HistoryStore } from '../src/store/history.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { MethodStore } from '../src/store/methods.ts'
import { TodoStore } from '../src/store/todo.ts'
import { PictureStore } from '../src/store/pictures.ts'
import { UsageStore } from '../src/store/usage.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { DEFAULT_MANUALS_DIR, FakeGame, chat, makeAgent, relays, reply, told } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { FakeOpenAi, ISSUED_CLIENT, credentials } from './fixture-chatgpt.ts'
import { buildGuidePackdata, pythonMissing } from './fixture-guide.ts'
import { P, R, writePlanFixture } from './fixture-plan.ts'
import { S, writeStructureFixture } from './fixture-structures.ts'
import { blueprintReadAnswer, encodePng, mockBlueprint, tmpDir, waitFor } from './helpers.ts'
import { readBlueprintAnswer, readSchematic } from './mock-bridge.ts'

const FULL_KEY = 'sk-live-ABCDEFGHIJKLMNOP-9876'

/** A `textures` value as Mojang signs it: which skin picture (by its hash) and when it was given out. */
const skinValue = (hash: string, timestamp = 1) =>
  Buffer.from(JSON.stringify({ timestamp, profileName: 'Notch', textures: { SKIN: { url: `http://textures.minecraft.net/texture/${hash}` } } })).toString('base64')

/**
 * lines: with it the two real lines are connected (made by agent-harness's makeAgent: real Lines, two histories, a
 * fake game and fake models);
 * without it there is a stub that only notes what it received.
 */
const PANEL_FIXTURE = path.join(import.meta.dirname, 'fixtures', 'panel-export')

async function setup(t: { onTestFinished(fn: () => void | Promise<void>): void }, env: NodeJS.ProcessEnv = {}, opts: { textures?: TextureAtlas; structures?: StructureBook; guide?: GuideBook; tooltips?: TooltipTable; log?: ActivityLog; dir?: { dir: string; cleanup(): void }; lines?: AgentHarness; icons?: ItemIcons; packdata?: PackData; planner?: PlannerWorkspace; skinPictures?: SkinPictures; chatgpt?: ChatGptAccount } = {}) {
  /**
   * What Mojang pretends to answer when a skin is looked up (by account name in lower case); accounts not listed are
   * no_account.
   */
  const skins: Record<string, SkinLookup> = {}
  const looked: string[] = []
  /** Whether the bridge is connected (this is what the panel looks at, not the fake game's connected). */
  const link = { state: 'connected' }
  const tmp = opts.dir ?? (opts.lines ? { dir: opts.lines.dir, cleanup: opts.lines.cleanup } : tmpDir())
  const config = new ConfigStore(tmp.dir, overridesFromEnv(env))
  const game = opts.lines?.game ?? new FakeGame()
  const log = opts.lines?.log ?? opts.log ?? new ActivityLog()
  const memory = new MemoryStore(tmp.dir, () => config.get().bot.limits.memoryMaxChars)
  const manuals = new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals'))
  const design = new DesignWorkspace({ dataDir: tmp.dir })
  const clock = { now: Date.now() }
  const feedback = new FeedbackStore(tmp.dir, { now: () => clock.now })
  const pictures = new PictureStore(tmp.dir)
  const events: AgentEvent[] = []
  const tested: ProviderConfig[] = []
  /** Which provider was asked when fetching the model list; remote.result is what its API pretends to answer. */
  const asked: ProviderConfig[] = []
  const remote: { result: RemoteModelsResult } = { result: { ok: true, models: [] } }
  let expectedCancels = 0
  const panel = new PanelServer({
    // The pages: a stand-in for the static export (brain/panel/out), so these tests need no build
    panelDir: PANEL_FIXTURE,
    config,
    serverSettings: new ServerSettingsStore(tmp.dir),
    memory,
    usage: new UsageStore(tmp.dir),
    log,
    history: opts.lines?.history ?? new HistoryStore(tmp.dir),
    ...(opts.lines ? { talkHistory: opts.lines.talkHistory } : {}),
    manuals,
    design,
    ...(opts.planner ? { planner: opts.planner } : {}),
    feedback,
    pictures,
    ...(opts.textures ? { textures: opts.textures } : {}),
    ...(opts.structures ? { structures: opts.structures } : {}),
    ...(opts.guide ? { guide: opts.guide } : {}),
    ...(opts.tooltips ? { tooltips: opts.tooltips } : {}),
    // Base methods: stored in the same data directory; the recipe book for checking entries is there only when given
    methods: new MethodStore(tmp.dir),
    // To-do list: with the two real lines connected, use theirs (so that what is changed on the panel is seen by the
    // work line)
    todo: opts.lines?.todo ?? new TodoStore(tmp.dir),
    methodsEnv: () => ({ book: opts.packdata?.recipes, items: opts.packdata?.items, fluids: opts.packdata?.fluids }),
    // Item icons: tests don't look for this machine's packdata, so they are there only when given
    icons: opts.icons ?? false,
    bridge: new BridgeApi(game),
    bridgeStatus: () => ({ state: link.state as 'connected', address: '127.0.0.1:1' }),
    lookUpSkin: async (account) => {
      looked.push(account)
      return skins[account.toLowerCase()] ?? { ok: false, reason: 'no_account' }
    },
    ...(opts.skinPictures ? { skinPictures: opts.skinPictures } : {}),
    ...(opts.chatgpt ? { chatgpt: opts.chatgpt } : {}),
    agent: opts.lines?.agent ?? {
      handleEvent: (ev) => events.push(ev),
      status: () => ({ busy: false, pending: 0, background: 0, botOnline: true, trackedTasks: [] }),
      ownCancel: async (fn) => {
        expectedCancels++
        return fn()
      },
    },
    reminders: { list: () => [], remove: () => false },
    testConnection: async (p): Promise<TestConnectionResult> => {
      tested.push(p)
      return { ok: true, durationMs: 12, model: p.model, reply: 'pong' }
    },
    listModels: async (p) => {
      asked.push(p)
      return remote.result
    },
  })
  const { port } = await panel.listen('127.0.0.1', 0)
  t.onTestFinished(async () => {
    await panel.close()
    await opts.planner?.close()
    tmp.cleanup()
  })
  const origin = `http://127.0.0.1:${port}`
  let cookie = ''

  /**
   * Sends requests as fetch does in the panel's pages: with the session cookie, and for writes with an Origin of the
   * same site.
   */
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${origin}${route}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const text = await res.text()
    let json: any
    try {
      json = JSON.parse(text)
    } catch {
      json = undefined
    }
    return { status: res.status, json, text, headers: res.headers }
  }
  const login = async () => {
    const res = await call('POST', '/api/login', { password: config.get().panel.password })
    assert.equal(res.status, 200)
    cookie = res.headers.getSetCookie()[0]!.split(';')[0]!
    return res
  }
  return { tmp, config, game, log, memory, manuals, design, feedback, pictures, clock, events, tested, asked, remote, skins, looked, link, call, login, origin, port, cookie: () => cookie, cancels: () => expectedCancels, setCookie: (c: string) => (cookie = c) }
}

describe('panel: static analysis of production lines', () => {
  it('Reading real calculation records, the full original plan and the report download; paging and errors are clear, and the HTTP entry starts neither calculations nor actions of the body', async (t) => {
    const tmp = tmpDir()
    const engine = new PlannerEngine()
    const planner = new PlannerWorkspace({ directory: path.join(tmp.dir, 'production-plans'), engine })
    const s = await setup(t, {}, { dir: tmp, planner })
    const project = structuredClone(NATIVE_PROJECT_EXAMPLE)
    project.name = '<img src=x onerror="window.injected=true"> native plan'
    project.metadata = { source: 'Do not translate this native data.' }
    const record = await planner.solve(project)
    assert.equal(record.outcome, 'calculated')
    await s.login()
    const list = await s.call('GET', '/api/production?limit=1')
    assert.equal(list.status, 200)
    assert.equal(list.json.items[0].id, record.id)
    assert.equal(list.json.items[0].namePreview, project.name)
    assert.equal(list.json.items[0].explanation, undefined)
    const page = await s.call('GET', `/api/production/record?id=${record.id}&section=machines&limit=1`)
    assert.equal(page.status, 200)
    assert.equal(page.json.items[0].buildMachines, 1)
    assert.equal(page.json.summary.staticAnalysis, true)
    assert.equal(page.json.summary.averageEuT, 2)
    const full = await s.call('GET', `/api/production/export?id=${record.id}`)
    assert.equal(full.status, 200)
    assert.match(full.headers.get('content-disposition') ?? '', /attachment; filename="pp_.*\.json"/)
    assert.deepEqual(full.json, record)
    const original = await s.call('GET', `/api/production/export?id=${record.id}&format=project`)
    assert.deepEqual(original.json, project)
    for (const route of [
      '/api/production?limit=0', '/api/production?offset=-1',
      '/api/production/record?id=../../config.json',
      `/api/production/record?id=${record.id}&section=not-a-section`,
    ]) assert.equal((await s.call('GET', route)).status, 400, route)
    assert.equal((await s.call('GET', `/api/production/record?id=pp_${'0'.repeat(32)}`)).status, 404)
    assert.equal((await s.call('POST', '/api/production', { project })).status, 404)
    assert.equal((await planner.list()).total, 1)
    assert.deepEqual(s.game.calls, [])
  })

  it('When an older assembly has no calculation module it clearly says so, instead of pretending that there are no plans', async (t) => {
    const s = await setup(t)
    await s.login()
    const res = await s.call('GET', '/api/production')
    assert.equal(res.status, 503)
    assert.equal(res.json.error.code, 'unavailable')
  })
})

const PROVIDER = {
  kind: 'openai-chat',
  label: 'Main',
  baseUrl: 'https://api.example.com/v1',
  apiKey: FULL_KEY,
  model: 'gpt-x',
}

describe('panel: authentication', () => {
  it('Without a login the page opens, but every data endpoint returns 401', async (t) => {
    const s = await setup(t)
    const page = await s.call('GET', '/')
    assert.equal(page.status, 200)
    assert.match(page.text, /<title>AI player/)
    assert.equal((await s.call('GET', '/_next/static/chunks/app.js')).status, 200)
    assert.equal((await s.call('GET', '/_next/static/chunks/panel.css')).status, 200)
    for (const route of ['/api/overview', '/api/providers', '/api/bot', '/api/memory', '/api/manuals', '/api/blueprints', '/api/drafts', '/api/drafts/view?name=x', '/api/drafts/picture?name=x', '/api/drafts/model?name=x', '/api/pictures/file?id=x', '/api/pictures/model?id=x', '/api/structures', '/api/structures/model?id=x', '/api/textures/atlas.png', '/api/images', '/api/images/file?name=x', '/api/feedback', '/api/feedback/view?id=f1', '/api/feedback/export', '/api/production', '/api/production/record?id=x', '/api/production/export?id=x', '/api/events', '/api/log', '/api/log?before=5', '/api/status', '/api/runs', '/api/runs/records?id=r1', '/api/blueprints/read?name=x', '/api/blueprints/view?name=x', '/api/blueprints/picture?name=x', '/api/blueprints/model?name=x', '/api/live', '/api/minimap', '/api/icons/sheet?n=0', '/api/items/names?q=minecraft:dirt/0']) {
      assert.equal((await s.call('GET', route)).status, 401, route)
    }
    assert.equal((await s.call('POST', '/api/command', { text: 'Go home' })).status, 401)
    assert.equal((await s.call('POST', '/api/blueprints', { name: 'hut', data: 'AAAA' })).status, 401)
    assert.equal((await s.call('DELETE', '/api/blueprints', { name: 'hut' })).status, 401)
    assert.equal((await s.call('POST', '/api/images', { name: 'cat', data: 'AAAA' })).status, 401)
    assert.equal((await s.call('POST', '/api/drafts/publish', { name: 'hut' })).status, 401)
    assert.equal((await s.call('POST', '/api/feedback/status', { id: 'f1', status: 'handled' })).status, 401)
    assert.equal((await s.call('PUT', '/api/manuals', { name: 'base', summary: 's', body: 'b' })).status, 401)
    assert.equal((await s.call('DELETE', '/api/manuals', { name: 'base' })).status, 401)
    assert.equal(s.manuals.list().some((m) => m.source === 'user'), false)
    assert.deepEqual((await s.call('GET', '/api/session')).json, { authenticated: false })
    assert.equal(s.events.length, 0)
    assert.equal(s.game.calls.length, 0)
  })

  it("A wrong password doesn't log in; the right one gets a session cookie that is HttpOnly and SameSite=Strict, and access works after that", async (t) => {
    const s = await setup(t)
    const bad = await s.call('POST', '/api/login', { password: 'guess' })
    assert.equal(bad.status, 401)
    assert.equal(bad.headers.getSetCookie().length, 0)

    const ok = await s.login()
    const setCookie = ok.headers.getSetCookie()[0]!
    // The name includes the port used: with two panels open on one machine (test server and production), logging in
    // to one doesn't overwrite the other's session
    assert.match(setCookie, /^aiplayer_session_\d+=[^;]+;/)
    assert.match(setCookie, /HttpOnly/)
    assert.match(setCookie, /SameSite=Strict/)
    assert.equal((await s.call('GET', '/api/overview')).status, 200)
    assert.deepEqual((await s.call('GET', '/api/session')).json, { authenticated: true })
  })

  it('The password generated at the first start is random and stored in the configuration file', async (t) => {
    const s = await setup(t)
    const onDisk = JSON.parse(fs.readFileSync(path.join(s.tmp.dir, 'config.json'), 'utf8'))
    assert.equal(onDisk.panel.password, s.config.get().panel.password)
    assert.ok(onDisk.panel.password.length >= 20)
    assert.equal(s.config.passwordGenerated, true)
    // Opening it again doesn't change the password
    const again = new ConfigStore(s.tmp.dir)
    assert.equal(again.passwordGenerated, false)
    assert.equal(again.get().panel.password, onDisk.panel.password)
  })

  it("After 5 wrong passwords in a row it is locked for a while, when even the right password doesn't work", async (t) => {
    const s = await setup(t)
    for (let i = 0; i < 5; i++) assert.equal((await s.call('POST', '/api/login', { password: `wrong${i}` })).status, 401)
    const locked = await s.call('POST', '/api/login', { password: s.config.get().panel.password })
    assert.equal(locked.status, 429)
    assert.ok(Number(locked.headers.get('retry-after')) > 0)
  })

  it('Writes need an Origin of the same site: without one or from another site they are refused, and nothing happens', async (t) => {
    const s = await setup(t)
    await s.login()
    const foreign = await s.call('POST', '/api/command', { text: 'Empty the chests' }, { origin: 'https://evil.example' })
    assert.equal(foreign.status, 403)
    const none = await fetch(`${s.origin}/api/command`, {
      method: 'POST',
      headers: { cookie: (await s.login()).headers.getSetCookie()[0]!.split(';')[0]!, 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'Empty the chests' }),
    })
    assert.equal(none.status, 403)
    assert.equal(s.events.length, 0)
    // Logging in is a write too
    assert.equal((await s.call('POST', '/api/login', { password: s.config.get().panel.password }, { origin: 'https://evil.example' })).status, 403)
  })

  it('After changing the password, old sessions stop working at once', async (t) => {
    const s = await setup(t)
    await s.login()
    assert.equal((await s.call('GET', '/api/overview')).status, 200)
    s.config.update((c) => {
      c.panel.password = 'a-new-password-chosen-by-owner'
    })
    assert.equal((await s.call('GET', '/api/overview')).status, 401)
  })

  it("Files outside the panel directory can't be read through a path", async (t) => {
    const s = await setup(t)
    for (const p of ['/../server.ts', '/..%2f..%2f..%2fdata%2fconfig.json', '/.env', '/public/app.js', '/config.json']) {
      const res = await fetch(`${s.origin}${p}`)
      assert.equal(res.status, 404, p)
    }
  })
})

describe('panel: the page', () => {
  it('Every script and stylesheet the front page refers to can be fetched (with one missing the whole page is blank), and it only refers to its own files', async (t) => {
    const s = await setup(t)
    const page = (await s.call('GET', '/')).text
    const refs = [...page.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]!)
    assert.deepEqual(refs.filter((u) => !u.startsWith('/') && !u.startsWith('data:')), [])
    const assets = refs.filter((u) => u.startsWith('/_next/'))
    assert.ok(assets.length >= 2)
    for (const file of assets) assert.equal((await s.call('GET', file)).status, 200, file)
  })
})

describe('panel: API keys can be written, not read', () => {
  it('After saving, no endpoint gives back the whole key, only a mask and an "is set" flag; the key in the configuration file works', async (t) => {
    const s = await setup(t)
    await s.login()
    const created = await s.call('POST', '/api/providers', PROVIDER)
    assert.equal(created.status, 200)
    const listed = await s.call('GET', '/api/providers')
    const overview = await s.call('GET', '/api/overview')
    for (const res of [created, listed, overview]) {
      assert.equal(res.text.includes(FULL_KEY), false)
      assert.equal(res.text.includes('ABCDEFGH'), false)
    }
    const p = listed.json.providers[0]
    assert.equal(p.apiKey, undefined)
    assert.equal(p.apiKeySet, true)
    assert.equal(p.apiKeyMasked, 'sk-…9876')
    assert.equal(listed.json.activeProviderId, p.id)
    // The one the brain uses itself is complete
    assert.equal(s.config.activeProvider()?.apiKey, FULL_KEY)
    // file permissions 600
    assert.equal(fs.statSync(path.join(s.tmp.dir, 'config.json')).mode & 0o777, 0o600)
  })

  it('An empty key while editing means no change; it is replaced only when a new value is filled in', async (t) => {
    const s = await setup(t)
    await s.login()
    const id = (await s.call('POST', '/api/providers', PROVIDER)).json.provider.id as string

    const renamed = await s.call('PUT', `/api/providers/${id}`, { ...PROVIDER, apiKey: '', label: 'Renamed' })
    assert.equal(renamed.status, 200)
    assert.equal(s.config.activeProvider()?.apiKey, FULL_KEY)
    assert.equal(s.config.activeProvider()?.label, 'Renamed')
    // Changing the provider doesn't touch its models
    assert.equal(s.config.activeProvider()?.model, 'gpt-x')

    await s.call('PUT', `/api/providers/${id}`, { ...PROVIDER, apiKey: 'sk-brand-new-key-0001' })
    assert.equal(s.config.activeProvider()?.apiKey, 'sk-brand-new-key-0001')
  })

  it('Changing the address of the service to another host without filling in the key again is refused (or the key could be stolen that way)', async (t) => {
    const s = await setup(t)
    await s.login()
    const id = (await s.call('POST', '/api/providers', PROVIDER)).json.provider.id as string
    const moved = await s.call('PUT', `/api/providers/${id}`, { ...PROVIDER, apiKey: '', baseUrl: 'https://attacker.example/v1' })
    assert.equal(moved.status, 400)
    assert.equal(s.config.activeProvider()?.baseUrl, 'https://api.example.com/v1')
    const probed = await s.call('POST', '/api/providers/test', { ...PROVIDER, id, apiKey: '', baseUrl: 'https://attacker.example/v1' })
    assert.equal(probed.status, 400)
    assert.equal(s.tested.length, 0)
    // Another path on the same host is allowed
    assert.equal((await s.call('PUT', `/api/providers/${id}`, { ...PROVIDER, apiKey: '', baseUrl: 'https://api.example.com/openai/v1' })).status, 200)
  })

  it('Testing the connection uses the stored key, and the result has no key in it', async (t) => {
    const s = await setup(t)
    await s.login()
    const id = (await s.call('POST', '/api/providers', PROVIDER)).json.provider.id as string
    const res = await s.call('POST', '/api/providers/test', { ...PROVIDER, id, apiKey: '', model: 'gpt-draft' })
    assert.deepEqual(res.json, { ok: true, durationMs: 12, model: 'gpt-draft', reply: 'pong' })
    assert.equal(s.tested[0]!.apiKey, FULL_KEY)
    assert.equal(s.tested[0]!.model, 'gpt-draft')
    // Testing a draft doesn't change the saved configuration
    assert.equal(s.config.activeProvider()?.model, 'gpt-x')
  })

  it("Custom request headers as sensitive as a key show only a mask too, and handing it back unchanged doesn't overwrite them with the mask", async (t) => {
    const s = await setup(t)
    await s.login()
    const headers = { 'x-api-key': 'secret-gateway-token-7777', 'anthropic-beta': 'tools-2024' }
    const created = await s.call('POST', '/api/providers', { ...PROVIDER, extraHeaders: headers })
    const shown = created.json.provider.extraHeaders
    assert.deepEqual(shown, { 'x-api-key': '…7777', 'anthropic-beta': 'tools-2024' })
    await s.call('PUT', `/api/providers/${created.json.provider.id}`, { ...PROVIDER, apiKey: '', extraHeaders: shown })
    assert.deepEqual(s.config.activeProvider()?.extraHeaders, headers)
  })

  it('Several providers can be stored, the one in use switched, and providers deleted', async (t) => {
    const s = await setup(t)
    await s.login()
    const a = (await s.call('POST', '/api/providers', PROVIDER)).json.provider.id as string
    const b = (await s.call('POST', '/api/providers', { ...PROVIDER, kind: 'anthropic-messages', label: 'Spare', baseUrl: 'https://api.anthropic.example', model: 'claude-x' })).json.provider.id as string
    assert.equal(s.config.get().activeProviderId, a)
    assert.equal((await s.call('POST', `/api/providers/${b}/activate`, {})).json.activeProviderId, b)
    assert.equal(s.config.activeProvider()?.kind, 'anthropic-messages')
    const afterDelete = await s.call('DELETE', `/api/providers/${b}`, {})
    assert.equal(afterDelete.json.providers.length, 1)
    assert.equal(s.config.get().activeProviderId, a)
    // The content of the API type drop-down comes from the adapter registry
    assert.deepEqual(afterDelete.json.adapters.map((x: { kind: string }) => x.kind), ['openai-chat', 'anthropic-messages', 'claude-code', 'chatgpt'])
  })

  it('An invalid provider configuration is refused with the reason', async (t) => {
    const s = await setup(t)
    await s.login()
    const badUrl = await s.call('POST', '/api/providers', { ...PROVIDER, baseUrl: 'api.example.com' })
    const badKind = await s.call('POST', '/api/providers', { ...PROVIDER, kind: 'gemini' })
    const noModel = await s.call('POST', '/api/providers', { ...PROVIDER, model: ' ' })
    assert.deepEqual([badUrl.status, badKind.status, noModel.status], [400, 400, 400])
    assert.match(badUrl.json.error.message, /URL/)
    assert.match(badKind.json.error.message, /Unsupported interface kind/)
    assert.equal(s.config.get().providers.length, 0)
  })
})

describe('panel: the ChatGPT plan sign-in', () => {
  /** A panel whose brain has a ChatGPT account in its data directory, with OpenAI's endpoints played by a stand-in. */
  const withAccount = async (t: Parameters<typeof setup>[0], saved?: ReturnType<typeof credentials>) => {
    const dir = tmpDir()
    const fake = new FakeOpenAi()
    const chatgpt = new ChatGptAccount({ dir: path.join(dir.dir, 'chatgpt'), fetch: fake.fetch })
    if (saved) {
      fs.mkdirSync(chatgpt.dir, { recursive: true })
      fs.writeFileSync(path.join(chatgpt.dir, 'credentials.json'), JSON.stringify(saved))
    }
    t.onTestFinished(() => chatgpt.close())
    const s = await setup(t, {}, { dir, chatgpt })
    return { ...s, fake, chatgpt }
  }

  it('Needs a login like everything else, and a brain without the account says so', async (t) => {
    const s = await withAccount(t)
    assert.equal((await s.call('GET', '/api/chatgpt')).status, 401)
    assert.equal((await s.call('POST', '/api/chatgpt/login', {})).status, 401)
    const bare = await setup(t)
    await bare.login()
    assert.equal((await bare.call('GET', '/api/chatgpt')).status, 404)
  })

  it('The owner agrees to the notice first, which is recorded and logged; then the sign-in is finished from the pasted address, and no answer ever holds a token', async (t) => {
    const s = await withAccount(t)
    await s.login()
    s.config.update((c) => {
      c.bot.owners = ['Steve']
    })
    const answers: unknown[] = []
    const call = async (method: string, route: string, body?: unknown) => {
      const res = await s.call(method, route, body)
      answers.push(res.json)
      return res
    }
    const before = await call('GET', '/api/chatgpt')
    assert.deepEqual(before.json, { signedIn: false, planEnabled: false, email: '', consent: null, welcomed: false, registered: null, limit: null, login: null, owners: ['Steve'], usageUrl: 'https://chatgpt.com/settings/usage' })

    const early = await call('POST', '/api/chatgpt/login', {})
    assert.deepEqual({ status: early.status, error: early.json.error }, { status: 409, error: { code: 'consent_required', message: 'Agree to the notice first' } })
    assert.equal((await call('POST', '/api/chatgpt/consent', {})).status, 400)
    const agreed = await call('POST', '/api/chatgpt/consent', { agree: true })
    assert.match(agreed.json.consent.agreedAt, /^\d{4}-\d\d-\d\dT/)
    await call('POST', '/api/chatgpt/consent', { agree: true })
    assert.deepEqual(s.log.recent(0, 50).filter((e) => e.text.includes('ChatGPT')).map((e) => e.text), ['The owner agreed on the panel to use their own ChatGPT plan for this bot, including while they are away.'])

    const started = await call('POST', '/api/chatgpt/login', {})
    const login = started.json.login as { state: string; leg: number; url: string; redirect: string; port: number; listening: boolean }
    assert.deepEqual({ state: login.state, leg: login.leg, listening: login.listening }, { state: 'pending', leg: 1, listening: true })
    const asked = new URL(login.url).searchParams
    assert.deepEqual({ host: new URL(login.url).host, name: asked.get('agent_name_hint'), redirect: asked.get('redirect_uri') }, { host: 'auth.openai.com', name: 'Alu AI Player', redirect: login.redirect })

    const wrong = await call('POST', '/api/chatgpt/login/complete', { url: 'http://localhost/auth/callback?code=x&state=y' })
    assert.deepEqual({ status: wrong.status, code: wrong.json.error.code }, { status: 400, code: 'not_callback' })
    const stale = await call('POST', '/api/chatgpt/login/complete', { url: `${login.redirect}?code=x&state=someone-elses` })
    assert.deepEqual({ status: stale.status, code: stale.json.error.code }, { status: 400, code: 'state_mismatch' })

    s.fake.tokens.push(() => s.fake.tokenResponse(asked.get('nonce') ?? ''))
    const done = await call('POST', '/api/chatgpt/login/complete', { url: `${login.redirect}?code=code-1&state=${asked.get('state')}&client_id=${ISSUED_CLIENT}` })
    assert.deepEqual({ status: done.status, signedIn: done.json.signedIn, plan: done.json.planEnabled, email: done.json.email, login: done.json.login.state, welcomed: done.json.welcomed }, { status: 200, signedIn: true, plan: true, email: 'owner@example.com', login: 'done', welcomed: false })
    assert.equal((await call('POST', '/api/chatgpt/welcomed', {})).json.welcomed, true)
    assert.equal((await call('POST', '/api/chatgpt/login/complete', { url: `${login.redirect}?code=code-1&state=${asked.get('state')}` })).status, 409)

    // The providers list, the settings and everything said on the way: no token, code or verifier anywhere
    await call('POST', '/api/providers', { kind: 'chatgpt', label: 'My plan', model: 'gpt-a' })
    const listed = await call('GET', '/api/providers')
    assert.deepEqual(listed.json.providers.map((p: { kind: string; baseUrl: string; apiKeySet: boolean }) => [p.kind, p.baseUrl, p.apiKeySet]), [['chatgpt', '', false]])
    assert.deepEqual(listed.json.adapters.find((a: { kind: string }) => a.kind === 'chatgpt').account, 'chatgpt')
    await call('GET', '/api/settings')
    const record = JSON.parse(fs.readFileSync(path.join(s.chatgpt.dir, 'credentials.json'), 'utf8')) as Record<string, string>
    const said = JSON.stringify(answers)
    for (const secret of [record.access_token, record.refresh_token, record.id_token, 'code-1', String(s.fake.to(TOKEN_URL)[0]?.body.code_verifier)]) assert.ok(secret && !said.includes(secret))
  })

  it('Signing out says whether OpenAI confirmed it, and is logged; a sign-in under way can be given up', async (t) => {
    const s = await withAccount(t, credentials())
    await s.login()
    s.chatgpt.agree()
    const started = await s.call('POST', '/api/chatgpt/login', {})
    assert.equal(started.json.login.state, 'pending')
    assert.equal((await s.call('POST', '/api/chatgpt/login/cancel', {})).json.login, null)

    s.fake.revoke = () => new Response('', { status: 503 })
    const out = await s.call('POST', '/api/chatgpt/logout', {})
    assert.deepEqual({ signedIn: out.json.signedIn, revoked: out.json.revoked, consent: out.json.consent !== null }, { signedIn: false, revoked: false, consent: true })
    assert.ok(s.log.recent(0, 50).some((e) => e.text.startsWith('Signed out of ChatGPT on the panel')))
    assert.deepEqual((await s.call('POST', '/api/chatgpt/logout', {})).json.revoked, true)
  })
})

describe('panel: several models under one provider', () => {
  /** Creates a provider (with a first model gpt-x) and returns it with that model's id. */
  async function withProvider(s: Awaited<ReturnType<typeof setup>>) {
    const created = await s.call('POST', '/api/providers', PROVIDER)
    assert.equal(created.status, 200, created.text)
    return { providerId: created.json.provider.id as string, firstId: created.json.provider.models[0].id as string }
  }

  it("Adding more models under the same provider: each has its own name and settings (output limit, temperature, timeout, extra parameters, switches), and the provider's address and key are shared", async (t) => {
    const s = await setup(t)
    await s.login()
    const { providerId, firstId } = await withProvider(s)
    const added = await s.call('POST', `/api/providers/${providerId}/models`, {
      name: 'gpt-x-thinking',
      label: 'Thinking',
      maxOutputTokens: 8000,
      temperature: 1,
      timeoutMs: 300_000,
      extraBody: { reasoning_effort: 'high' },
      options: { maxTokensField: 'max_completion_tokens', systemRole: 'developer' },
    })
    assert.equal(added.status, 200, added.text)
    const thinkingId = added.json.model.id as string
    assert.notEqual(thinkingId, firstId)
    const shown = added.json.providers[0]
    assert.deepEqual(shown.models.map((m: { name: string; label: string }) => [m.name, m.label]), [['gpt-x', ''], ['gpt-x-thinking', 'Thinking']])
    // The key can still only be written, not read
    assert.equal(added.text.includes(FULL_KEY), false)
    assert.deepEqual([shown.apiKey, shown.apiKeySet], [undefined, true])
    // Adding a model doesn't change "which one is in use"
    assert.equal(s.config.activeProvider()?.model, 'gpt-x')

    // Testing the connection uses this model's own settings plus the provider's address and key
    await s.call('POST', '/api/providers/test', { id: providerId, modelId: thinkingId })
    assert.deepEqual(s.tested[0], {
      id: providerId,
      label: 'Main',
      kind: 'openai-chat',
      baseUrl: 'https://api.example.com/v1',
      apiKey: FULL_KEY,
      model: 'gpt-x-thinking',
      maxOutputTokens: 8000,
      temperature: 1,
      timeoutMs: 300_000,
      extraBody: { reasoning_effort: 'high' },
      options: { maxTokensField: 'max_completion_tokens', systemRole: 'developer' },
    })
    // A model in the form that isn't saved yet can be tested too: it uses the saved provider
    await s.call('POST', '/api/providers/test', { id: providerId, name: 'gpt-draft', maxOutputTokens: 100 })
    assert.deepEqual([s.tested[1]!.model, s.tested[1]!.maxOutputTokens, s.tested[1]!.apiKey, s.tested[1]!.extraBody], ['gpt-draft', 100, FULL_KEY, undefined])

    const edited = await s.call('PUT', `/api/providers/${providerId}/models/${thinkingId}`, { name: 'gpt-x-thinking', label: 'Thinking', maxOutputTokens: 4000 })
    assert.equal(edited.status, 200, edited.text)
    assert.deepEqual(edited.json.model, { id: thinkingId, name: 'gpt-x-thinking', label: 'Thinking', maxOutputTokens: 4000 })
    assert.equal((await s.call('POST', `/api/providers/${providerId}/models`, { name: '  ' })).status, 400)
    assert.equal((await s.call('PUT', `/api/providers/${providerId}/models/nope`, { name: 'x' })).status, 404)
    assert.equal((await s.call('POST', '/api/providers/p_nope/models', { name: 'x' })).status, 404)
  })

  it('The "can see pictures" switch of a model: off by default; once on it is stored, the configuration passed to the model layer has it, and testing the connection goes by it', async (t) => {
    const s = await setup(t)
    await s.login()
    const { providerId, firstId } = await withProvider(s)
    assert.equal(s.config.activeProvider()?.vision, undefined)
    const seeing = await s.call('POST', `/api/providers/${providerId}/models`, { name: 'gpt-x-vision', vision: true })
    assert.equal(seeing.status, 200, seeing.text)
    assert.deepEqual(seeing.json.model, { id: seeing.json.model.id, name: 'gpt-x-vision', label: '', vision: true })
    await s.call('POST', '/api/models/use', { providerId, modelId: seeing.json.model.id })
    assert.equal(s.config.activeProvider()?.vision, true)
    assert.equal(new ConfigStore(s.tmp.dir).activeProvider()?.vision, true)
    await s.call('POST', '/api/providers/test', { id: providerId, modelId: seeing.json.model.id })
    await s.call('POST', '/api/providers/test', { id: providerId, modelId: firstId })
    // Not saved yet in the form: checked or not, as the form has it
    await s.call('POST', '/api/providers/test', { id: providerId, name: 'gpt-draft', vision: true })
    assert.deepEqual(s.tested.map((p) => [p.model, p.vision]), [['gpt-x-vision', true], ['gpt-x', undefined], ['gpt-draft', true]])
    // switched off
    const off = await s.call('PUT', `/api/providers/${providerId}/models/${seeing.json.model.id}`, { name: 'gpt-x-vision', vision: false })
    assert.deepEqual(off.json.model, { id: seeing.json.model.id, name: 'gpt-x-vision', label: '' })
    assert.equal(s.config.activeProvider()?.vision, undefined)
  })

  it('Switching the model in use: the next call already uses its settings; the log notes it; the switch in the page header gets all that can be chosen', async (t) => {
    const s = await setup(t)
    await s.login()
    const { providerId, firstId } = await withProvider(s)
    const thinkingId = (await s.call('POST', `/api/providers/${providerId}/models`, { name: 'gpt-x-thinking', label: 'Thinking', extraBody: { reasoning_effort: 'high' } })).json.model.id as string
    const other = await s.call('POST', '/api/providers', { ...PROVIDER, kind: 'anthropic-messages', label: 'Spare', baseUrl: 'https://api.anthropic.example', model: 'claude-x', options: { authStyle: 'bearer', promptCaching: false } })
    const otherId = other.json.provider.id as string
    const claudeId = other.json.provider.models[0].id as string
    // The switches of an API type: those that belong to the provider stay with the provider, those of the model with
    // the model
    assert.deepEqual([other.json.provider.options, other.json.provider.models[0].options], [{ authStyle: 'bearer' }, { promptCaching: false }])

    const switched = await s.call('POST', '/api/models/use', { providerId, modelId: thinkingId })
    assert.equal(switched.status, 200, switched.text)
    assert.deepEqual([switched.json.activeProviderId, switched.json.activeModelId], [providerId, thinkingId])
    assert.deepEqual([s.config.activeProvider()?.model, s.config.activeProvider()?.extraBody], ['gpt-x-thinking', { reasoning_effort: 'high' }])
    assert.ok(s.log.recent(0, 50).some((e) => e.kind === 'info' && e.text === "Both lines' models were switched to Main / Thinking on the panel; it takes effect from the next turn."))

    await s.call('POST', '/api/models/use', { providerId: otherId, modelId: claudeId })
    assert.deepEqual([s.config.activeProvider()?.kind, s.config.activeProvider()?.model, s.config.activeProvider()?.options], ['anthropic-messages', 'claude-x', { authStyle: 'bearer', promptCaching: false }])
    const o = (await s.call('GET', '/api/overview')).json
    assert.deepEqual([o.provider.label, o.provider.model, o.provider.modelId], ['Spare', 'claude-x', claudeId])
    assert.deepEqual(o.models.map((m: { providerLabel: string; label: string }) => `${m.providerLabel} / ${m.label}`), ['Main / gpt-x', 'Main / Thinking', 'Spare / claude-x'])

    // A model that doesn't exist or belongs to another provider can't be switched to (a model's id only counts within
    // its own provider)
    assert.equal((await s.call('POST', '/api/models/use', { providerId: otherId, modelId: thinkingId })).status, 404)
    assert.equal((await s.call('POST', '/api/models/use', { providerId: 'p_nope', modelId: firstId })).status, 404)
    assert.equal(s.config.activeProvider()?.model, 'claude-x')
  })

  it("Deleting models: deleting the one in use switches to the first one left under the same provider; when all are deleted there is no model configured, and it doesn't jump to another provider by itself", async (t) => {
    const s = await setup(t)
    await s.login()
    const { providerId, firstId } = await withProvider(s)
    const secondId = (await s.call('POST', `/api/providers/${providerId}/models`, { name: 'gpt-y' })).json.model.id as string
    await s.call('POST', '/api/providers', { ...PROVIDER, label: 'Spare', model: 'other-model' })
    await s.call('POST', '/api/models/use', { providerId, modelId: secondId })

    const removed = await s.call('DELETE', `/api/providers/${providerId}/models/${secondId}`, {})
    assert.deepEqual([removed.json.activeProviderId, removed.json.activeModelId], [providerId, firstId])
    assert.equal(s.config.activeProvider()?.model, 'gpt-x')
    const emptied = await s.call('DELETE', `/api/providers/${providerId}/models/${firstId}`, {})
    assert.deepEqual([emptied.json.activeProviderId, emptied.json.activeModelId], [providerId, ''])
    assert.equal(s.config.activeProvider(), undefined)
    assert.equal((await s.call('GET', '/api/overview')).json.provider, null)
    assert.equal((await s.call('DELETE', `/api/providers/${providerId}/models/${firstId}`, {})).status, 404)
  })

  it('Fetching the list of models from the API: it asks with the stored key and gives the list; when that fails people see the reason (typing it in still works); a draft being filled in can fetch too', async (t) => {
    const s = await setup(t)
    await s.login()
    const { providerId } = await withProvider(s)
    s.remote.result = { ok: true, models: [{ id: 'gpt-x' }, { id: 'gpt-y', label: 'GPT Y' }] }
    const pulled = await s.call('POST', '/api/providers/remote-models', { id: providerId })
    assert.deepEqual(pulled.json, { ok: true, models: [{ id: 'gpt-x' }, { id: 'gpt-y', label: 'GPT Y' }] })
    assert.deepEqual([s.asked[0]!.kind, s.asked[0]!.baseUrl, s.asked[0]!.apiKey], ['openai-chat', 'https://api.example.com/v1', FULL_KEY])
    assert.equal(pulled.text.includes(FULL_KEY), false)

    s.remote.result = { ok: false, error: { kind: 'auth', status: 401, message: 'Incorrect API key provided' } }
    const failed = await s.call('POST', '/api/providers/remote-models', { id: providerId })
    assert.equal(failed.status, 200)
    assert.deepEqual(failed.json, { ok: false, error: { kind: 'auth', status: 401, message: 'Incorrect API key provided' } })

    // A provider that isn't saved yet: asked with the address and key from the form
    await s.call('POST', '/api/providers/remote-models', { kind: 'anthropic-messages', baseUrl: 'https://gateway.example', apiKey: 'sk-draft-key-000001', options: { authStyle: 'bearer' } })
    assert.deepEqual([s.asked[2]!.kind, s.asked[2]!.baseUrl, s.asked[2]!.apiKey, s.asked[2]!.options], ['anthropic-messages', 'https://gateway.example', 'sk-draft-key-000001', { authStyle: 'bearer' }])
    // When a saved provider is being edited and its address points to another host without the key being entered
    // again: the stored key isn't used for asking
    const moved = await s.call('POST', '/api/providers/remote-models', { ...PROVIDER, id: providerId, apiKey: '', baseUrl: 'https://attacker.example/v1' })
    assert.equal(moved.status, 400)
    assert.equal(s.asked.length, 3)
  })
})

describe('panel: conversation, AI player, memory', () => {
  it('What is sent in the chat box goes to the agent as an instruction from the panel', async (t) => {
    const s = await setup(t)
    await s.login()
    assert.equal((await s.call('POST', '/api/command', { text: '  Go home and put the things away  ' })).status, 200)
    assert.equal(s.events.length, 1)
    assert.equal(s.events[0]!.type, 'panel_command')
    assert.equal((s.events[0] as { text: string }).text, 'Go home and put the things away')
    assert.equal((await s.call('POST', '/api/command', { text: '   ' })).status, 400)
  })

  it('Live log: on connecting the existing entries come first, and later ones are pushed as they happen', async (t) => {
    const s = await setup(t)
    const { headers } = await s.login()
    s.log.add({ kind: 'chat', who: 'Steve', text: 'Said before' })
    const res = await fetch(`${s.origin}/api/events`, { headers: { cookie: headers.getSetCookie()[0]!.split(';')[0]! } })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let received = ''
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return
        received += decoder.decode(value, { stream: true })
      }
    })()
    await waitFor('backlog', () => received.includes('Said before'))
    s.log.add({ kind: 'say', who: 'Alu', text: 'Said just now' })
    await waitFor('live entry', () => received.includes('Said just now'))
    const frames = received.split('\n\n').filter((f) => f.includes('data: '))
    const last = JSON.parse(frames.at(-1)!.split('data: ')[1]!)
    assert.deepEqual([last.kind, last.who, last.text], ['say', 'Alu', 'Said just now'])
    assert.match(frames.at(-1)!, /^id: \d+$/m)
    await reader.cancel()
    await pump
  })

  it('Live log: entries that are updated (a model call it is thinking through, the summary of a program run) are pushed again with the same id when they change', async (t) => {
    const s = await setup(t)
    const { headers } = await s.login()
    const res = await fetch(`${s.origin}/api/events`, { headers: { cookie: headers.getSetCookie()[0]!.split(';')[0]! } })
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let received = ''
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read()
        if (done) return
        received += decoder.decode(value, { stream: true })
      }
    })()
    const entry = s.log.add({ kind: 'model_call', turn: 3, step: 1, text: 'Step 1: the model is thinking…', call: { state: 'thinking', purpose: 'turn', step: 1, startedAt: 1000 } })
    await waitFor('the thinking entry', () => received.includes('the model is thinking'))
    s.log.update(entry.id, { text: 'Step 1: 2.0 seconds, 900 in / 12 out tokens, done talking', call: { state: 'done', purpose: 'turn', step: 1, startedAt: 1000, ms: 2000, inputTokens: 900, outputTokens: 12, stop: 'end', toolCalls: 0 } })
    await waitFor('the settled entry', () => received.includes('done talking'))
    const raw = received.split('\n\n').filter((f) => f.includes('data: '))
    // The one for a change has no id line of SSE's own (so that reconnecting doesn't send everything after this old
    // id again); the entry's id is in the data
    assert.deepEqual(raw.map((f) => /^id: \d+$/m.test(f)), [true, false])
    const frames = raw.map((f) => JSON.parse(f.split('data: ')[1]!))
    assert.deepEqual(frames.map((f) => [f.id, f.kind, f.turn, f.step, f.call.state, f.call.ms ?? null]), [
      [entry.id, 'model_call', 3, 1, 'thinking', null],
      [entry.id, 'model_call', 3, 1, 'done', 2000],
    ])
    // Whoever fetches the log afterwards gets the changed entry, and only one
    assert.deepEqual((await s.call('GET', '/api/log')).json.entries.map((e: { id: number; call: { state: string } }) => [e.id, e.call.state]), [[entry.id, 'done']])
    await reader.cancel()
    await pump
  })

  it('Paging back through the conversation log: with before it goes page by page to the beginning (past the 500 entries kept in memory it reads on in the files stored by day), without repeats, gaps or changes of order; updated entries come in their final form; after the brain restarts it still pages back', async (t) => {
    const dir = tmpDir()
    const first = new ActivityLog(dir.dir)
    // Yesterday 300 entries, today 400; one of them (the summary of a program run) was changed later
    const day = 24 * 3600_000
    const start = Date.now() - day
    for (let n = 1; n <= 300; n++) first.add({ kind: 'info', text: `Yesterday ${n}`, time: start + n })
    const summary = first.add({ kind: 'run', text: 'Routine r1: running', time: start + day })
    for (let n = 2; n <= 400; n++) first.add({ kind: 'info', text: `Today ${n}`, time: start + day + n })
    first.update(summary.id, { text: 'Routine r1: finished' }, { persist: true })
    // Restart: only the end of the most recent file is read back into memory
    const s = await setup(t, {}, { dir, log: new ActivityLog(dir.dir) })
    await s.login()
    const latest = (await s.call('GET', '/api/log?limit=100')).json
    assert.deepEqual([latest.entries.length, latest.entries[0].id, latest.entries.at(-1).id, latest.more], [100, 601, 700, true])
    const seen: { id: number; text: string }[] = [...latest.entries]
    let pages = 0
    for (let more = true; more; pages++) {
      const page = (await s.call('GET', `/api/log?before=${seen[0]!.id}&limit=128`)).json
      assert.ok(page.entries.length > 0 && page.entries.length <= 128)
      seen.unshift(...page.entries)
      more = page.more
      assert.ok(pages < 20)
    }
    assert.deepEqual([pages, seen.length], [5, 700])
    assert.deepEqual(seen.map((e) => e.id), Array.from({ length: 700 }, (_, n) => n + 1))
    assert.deepEqual([seen[0]!.text, seen[299]!.text, seen[300]!.text, seen[301]!.text, seen[699]!.text], ['Yesterday 1', 'Yesterday 300', 'Routine r1: finished', 'Today 2', 'Today 400'])
    // Going further after reaching the end: nothing more
    assert.deepEqual((await s.call('GET', '/api/log?before=1')).json, { entries: [], more: false })
  })

  it('What is in a blueprint: its size and list of materials (with the reason for those a person has to place); the cells too when asked for; when there is no such blueprint or draft it says so', async (t) => {
    const s = await setup(t)
    await s.login()
    // 3×2×3: a stone brick floor with a chest on it (which a person has to place)
    const cells = new Uint16Array(18)
    cells.fill(1, 0, 9)
    cells[13] = 2
    const HUT = { name: 'hut', size: { x: 3, y: 2, z: 3 }, kinds: [{ id: 'minecraft:air', meta: 0, name: 'Air' }, { id: 'minecraft:stonebrick', meta: 0, name: 'Stone Bricks' }, { id: 'minecraft:chest', meta: 3, name: 'Chest', byHand: 'it holds contents or settings' }], cells }
    s.game.handlers['blueprint.read'] = (p) => {
      if (p.name !== 'hut') throw new BridgeError('bad_request', `no blueprint named ${String(p.name)}`)
      return readBlueprintAnswer(HUT, p)
    }
    const read = await s.call('GET', '/api/blueprints/read?name=hut')
    assert.equal(read.status, 200)
    assert.deepEqual(read.json, {
      name: 'hut',
      source: 'server',
      size: { x: 3, y: 2, z: 3 },
      blocks: 10,
      materials: [
        { id: 'minecraft:stonebrick', meta: 0, name: 'Stone Bricks', count: 9 },
        { id: 'minecraft:chest', meta: 3, name: 'Chest', count: 1, byHand: 'it holds contents or settings' },
      ],
    })
    assert.deepEqual(s.game.callsOf('blueprint.read'), [{ name: 'hut', cells: false }])
    const whole = (await s.call('GET', '/api/blueprints/read?name=hut&cells=1')).json
    assert.deepEqual([whole.sx, whole.sy, whole.sz, whole.palette.map((k: { id: string }) => k.id), whole.cells], [3, 2, 3, ['minecraft:air', 'minecraft:stonebrick', 'minecraft:chest'], [1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 2, 0, 0, 0, 0]])
    const missing = await s.call('GET', '/api/blueprints/read?name=nope')
    assert.deepEqual([missing.status, missing.json.error.code], [502, 'bad_request'])
    assert.deepEqual([(await s.call('GET', '/api/blueprints/read?name=../x')).status, (await s.call('GET', '/api/blueprints/read?name=nope&draft=1')).status], [400, 404])
  })

  it('AI player settings show in the configuration as soon as they are saved; an invalid name is refused', async (t) => {
    const s = await setup(t)
    await s.login()
    const saved = await s.call('PUT', '/api/bot', {
      name: 'Lulu',
      aliases: 'Aru, Lulu',
      owners: 'Steve Alex',
      systemPrompt: 'You are {{name}} and speak only in verse.',
      wake: { mode: 'all', conversationWindowSec: 120 },
      limits: { maxSteps: 8, dailyTokenLimit: 500000 },
    })
    assert.equal(saved.status, 200)
    const bot = s.config.get().bot
    assert.equal(bot.name, 'Lulu')
    assert.deepEqual(bot.aliases, ['Aru', 'Lulu'])
    assert.deepEqual(bot.owners, ['Steve', 'Alex'])
    assert.equal(bot.systemPrompt, 'You are {{name}} and speak only in verse.')
    assert.deepEqual(bot.wake, { mode: 'all', conversationWindowSec: 120 })
    assert.equal(bot.limits.maxSteps, 8)
    assert.equal(bot.limits.dailyTokenLimit, 500000)
    // Limits that weren't submitted keep their values
    assert.equal(bot.limits.historyTokenThreshold, 240000)

    const bad = await s.call('PUT', '/api/bot', { name: 'has space' })
    assert.equal(bad.status, 400)
    assert.equal(s.config.get().bot.name, 'Lulu')
  })

  it("Renaming and changing the skin: the game changes it first (bot.profile, with its current name), and it is stored only once the game did; the answer says how it went in the game; what is the same as now doesn't bother the game", async (t) => {
    const s = await setup(t)
    await s.login()
    const notch = { account: 'Notch', value: skinValue('a1'), signature: 'c2lnMQ==' }
    s.skins.notch = { ok: true, skin: notch }
    s.game.handlers['bot.profile'] = (p) => ({ name: p.name ?? s.config.get().bot.name, uuid: 'u-1', online: true, ...(p.skin ? { skin: true } : {}) })

    const renamed = await s.call('PUT', '/api/bot', { name: 'Lua', skin: 'notch', aliases: 'Aru' })
    assert.equal(renamed.status, 200)
    assert.deepEqual(s.game.callsOf('bot.profile'), [{ bot: 'Alu', name: 'Lua', skin: { value: notch.value, signature: notch.signature } }])
    assert.deepEqual(renamed.json.game, { state: 'applied', online: true, renamed: { was: 'Alu', name: 'Lua' }, skin: 'Notch' })
    assert.deepEqual([s.config.get().bot.name, s.config.get().bot.skin, s.config.get().bot.aliases], ['Lua', notch, ['Aru']])
    assert.deepEqual(renamed.json.bot.skin, notch)
    const logged = s.log.recent(0, 50).map((e) => e.text)
    assert.ok(logged.includes('Alu was renamed Lua on the panel; it is the same player in the game.'), logged.join('\n'))
    assert.ok(logged.includes('Lua wears the skin of Notch now (set on the panel).'), logged.join('\n'))

    // The same name, the same skin image (another signature from looking it up again counts as the same), and
    // removing a skin when there was none: none of these disturbs the game
    s.skins.notch = { ok: true, skin: { ...notch, value: skinValue('a1', 2), signature: 'c2lnMg==' } }
    const same = await s.call('PUT', '/api/bot', { name: 'Lua', skin: 'Notch' })
    assert.deepEqual([same.status, same.json.game, s.game.callsOf('bot.profile').length, s.config.get().bot.skin], [200, undefined, 1, notch])

    // Removing the skin: skin null
    const cleared = await s.call('PUT', '/api/bot', { skin: '' })
    assert.deepEqual(s.game.callsOf('bot.profile')[1], { bot: 'Lua', skin: null })
    assert.deepEqual([cleared.json.game, s.config.get().bot.skin], [{ state: 'applied', online: true, skin: null }, null])
    await s.call('PUT', '/api/bot', { skin: null })
    assert.equal(s.game.callsOf('bot.profile').length, 2)

    // It is online and was changed but couldn't come online again: saved all the same (the game already has the
    // change), with the reason in the answer
    s.game.handlers['bot.profile'] = (p) => ({ name: p.name, uuid: 'u-1', online: false, rejoinError: 'IllegalStateException: no world' })
    const failed = await s.call('PUT', '/api/bot', { name: 'Alu' })
    assert.deepEqual([failed.json.game, s.config.get().bot.name], [{ state: 'applied', online: false, rejoinError: 'IllegalStateException: no world', renamed: { was: 'Lua', name: 'Alu' } }, 'Alu'])

    // The skin is sent along when coming online
    await s.call('PUT', '/api/bot', { skin: 'notch' })
    s.game.online = false
    s.game.handlers['bot.spawn'] = () => ({ name: 'Alu', online: true })
    await s.call('POST', '/api/bot/spawn', {})
    assert.deepEqual(s.game.callsOf('bot.spawn'), [{ name: 'Alu', skin: { value: skinValue('a1', 2), signature: 'c2lnMg==' } }])
  })

  it("Renaming or changing the skin fails: the game refuses, the skin can't be found, or the game doesn't answer in time, and nothing is stored (nor are the other settings of the same submission)", async (t) => {
    const s = await setup(t)
    await s.login()
    const before = structuredClone(s.config.get().bot)
    s.game.handlers['bot.profile'] = () => {
      throw new BridgeError('denied', 'another bot is named Bob')
    }
    const denied = await s.call('PUT', '/api/bot', { name: 'Bob', aliases: 'Bob' })
    assert.deepEqual([denied.status, denied.json.error.code], [502, 'denied'])
    assert.match(denied.json.error.message, /another bot is named Bob/)

    const lookups: [string, SkinLookup, number, string][] = [
      ['nobody', { ok: false, reason: 'no_account' }, 404, 'no_account'],
      ['plain', { ok: false, reason: 'default_skin' }, 409, 'default_skin'],
      ['far', { ok: false, reason: 'unreachable', detail: 'fetch failed' }, 503, 'unreachable'],
      ['odd', { ok: false, reason: 'bad_answer', detail: 'the profile carried no signed textures' }, 502, 'bad_answer'],
    ]
    for (const [account, answer, status, code] of lookups) {
      s.skins[account] = answer
      const res = await s.call('PUT', '/api/bot', { name: 'Lua', skin: account })
      assert.deepEqual([res.status, res.json.error.code], [status, code], account)
    }
    assert.equal(s.game.callsOf('bot.profile').length, 1, 'a skin that was not found never reaches the game')
    assert.equal((await s.call('PUT', '/api/bot', { skin: 'has space' })).status, 400)

    s.game.handlers['bot.profile'] = () => {
      throw new BridgeError('timeout', 'no answer within 10000 ms')
    }
    const slow = await s.call('PUT', '/api/bot', { name: 'Lua' })
    assert.deepEqual([slow.status, slow.json.error.code], [504, 'timeout'])
    assert.deepEqual(s.config.get().bot, before)
  })

  it("An old body has no bot.profile: renaming only changes the settings on the brain's side, with a note that the old player stays in the game; the skin goes along the next time it goes online", async (t) => {
    const s = await setup(t)
    await s.login()
    const notch = { account: 'Notch', value: skinValue('a1'), signature: 'c2lnMQ==' }
    s.skins.notch = { ok: true, skin: notch }
    // FakeGame answers unknown_method for methods it doesn't know, like an old body
    const res = await s.call('PUT', '/api/bot', { name: 'Lua', skin: 'Notch' })
    assert.equal(res.status, 200)
    assert.deepEqual(res.json.game, { state: 'old_body', renamed: { was: 'Alu', name: 'Lua' }, skin: 'Notch' })
    assert.deepEqual([s.config.get().bot.name, s.config.get().bot.skin], ['Lua', notch])
    assert.ok(s.log.recent(0, 50).some((e) => e.text === "Alu was renamed Lua on the panel, but the game's mod is too old to rename a player: the player named Alu stays in the game, and Lua comes online as a new player."))
    s.game.online = false
    s.game.handlers['bot.spawn'] = () => ({ name: 'Lua', online: true })
    await s.call('POST', '/api/bot/spawn', {})
    assert.deepEqual(s.game.callsOf('bot.spawn'), [{ name: 'Lua', skin: { value: notch.value, signature: notch.signature } }])
  })

  it("The bot isn't in the game yet (not_found) or the game isn't connected: it is stored right away, and the answer says how things are on the game's side", async (t) => {
    const s = await setup(t)
    await s.login()
    s.game.handlers['bot.profile'] = () => {
      throw new BridgeError('not_found', 'no such bot: Alu')
    }
    assert.deepEqual((await s.call('PUT', '/api/bot', { name: 'Lua' })).json.game, { state: 'not_in_game', renamed: { was: 'Alu', name: 'Lua' } })
    assert.equal(s.config.get().bot.name, 'Lua')
    s.link.state = 'connecting'
    const away = await s.call('PUT', '/api/bot', { name: 'Lulu' })
    assert.deepEqual(away.json.game, { state: 'disconnected', renamed: { was: 'Lua', name: 'Lulu' } })
    assert.equal(s.config.get().bot.name, 'Lulu')
    assert.equal(s.game.callsOf('bot.profile').length, 1)
  })

  it('GET /api/bot/skin.png: the picture of the skin it wears, fetched once from textures.minecraft.net and kept; the overview has the hash of the picture, and with it in the address a browser can keep it for good', async (t) => {
    const png = encodePng({ width: 64, height: 64, rgba: Buffer.alloc(64 * 64 * 4, 0x80) })
    const asked: string[] = []
    let answer = (): Response | Error => new Response(png, { headers: { 'content-type': 'image/png' } })
    const fetch = (async (input: string | URL | Request) => {
      asked.push(String(input))
      const a = answer()
      if (a instanceof Error) throw a
      return a
    }) as typeof globalThis.fetch
    const s = await setup(t, {}, { skinPictures: new SkinPictures({ fetch }) })
    const picture = async (route: string) => {
      const res = await globalThis.fetch(`${s.origin}${route}`, { headers: s.cookie() ? { cookie: s.cookie() } : {} })
      return { status: res.status, type: res.headers.get('content-type'), cache: res.headers.get('cache-control'), bytes: Buffer.from(await res.arrayBuffer()) }
    }
    const error = async (route: string) => {
      const res = await s.call('GET', route)
      return [res.status, res.json?.error?.code]
    }

    assert.deepEqual(await error('/api/bot/skin.png'), [401, 'unauthorized'])
    await s.login()
    assert.equal((await s.call('GET', '/api/overview')).json.bot.skinPicture, null)
    assert.deepEqual(await error('/api/bot/skin.png'), [404, 'no_skin'])

    // The owner sets the skin on the panel: the overview says which picture it is now
    s.skins.notch = { ok: true, skin: { account: 'Notch', value: skinValue('a1'), signature: 'c2lnMQ==' } }
    assert.equal((await s.call('PUT', '/api/bot', { skin: 'Notch' })).status, 200)
    assert.equal((await s.call('GET', '/api/overview')).json.bot.skinPicture, 'a1')

    const lasting = await picture('/api/bot/skin.png?v=a1')
    assert.deepEqual(lasting, { status: 200, type: 'image/png', cache: 'private, max-age=604800, immutable', bytes: png })
    // Without the picture's hash (or with another one) the browser asks again; the brain still has it
    assert.deepEqual(await picture('/api/bot/skin.png?v=old'), { ...lasting, cache: 'private, no-cache' })
    assert.deepEqual(asked, ['https://textures.minecraft.net/texture/a1'], 'fetched once, over https')
    // That browser says which picture it has: the same one, so no bytes go out again
    const kept = await globalThis.fetch(`${s.origin}/api/bot/skin.png`, { headers: { cookie: s.cookie(), 'if-none-match': 'W/"a1"' } })
    assert.deepEqual([kept.status, kept.headers.get('etag'), kept.headers.get('cache-control')], [304, 'W/"a1"', 'private, no-cache'])
    assert.equal((await globalThis.fetch(`${s.origin}/api/bot/skin.png`, { headers: { cookie: s.cookie(), 'if-none-match': 'W/"old"' } })).status, 200)

    // Mojang answers something that is not a skin picture, or cannot be reached: a plain error, and nothing is kept
    s.config.update((c) => {
      c.bot.skin = { account: 'Notch', value: skinValue('b2'), signature: 'c2lnMQ==' }
    })
    answer = () => new Response('<html>Bad gateway</html>', { headers: { 'content-type': 'text/html' } })
    assert.deepEqual(await error('/api/bot/skin.png?v=b2'), [502, 'bad_answer'])
    s.config.update((c) => {
      c.bot.skin = { account: 'Notch', value: skinValue('c3'), signature: 'c2lnMQ==' }
    })
    answer = () => new TypeError('fetch failed')
    const away = await s.call('GET', '/api/bot/skin.png?v=c3')
    assert.deepEqual([away.status, away.json.error], [503, { code: 'unreachable', message: 'Could not fetch the skin picture from Mojang: fetch failed' }])

    // A skin whose picture is anywhere but textures.minecraft.net is never fetched, and the overview has no picture for it
    const elsewhere = Buffer.from(JSON.stringify({ timestamp: 1, profileName: 'Steve', textures: { SKIN: { url: 'https://evil.example/texture/d4' } } })).toString('base64')
    s.skins.steve = { ok: true, skin: { account: 'Steve', value: elsewhere, signature: 'c2lnMQ==' } }
    assert.equal((await s.call('PUT', '/api/bot', { skin: 'Steve' })).status, 200)
    assert.equal((await s.call('GET', '/api/overview')).json.bot.skinPicture, null)
    assert.deepEqual(await error('/api/bot/skin.png'), [404, 'not_mojang'])
    assert.equal(asked.length, 3)

    // The default skin again: 404
    assert.equal((await s.call('PUT', '/api/bot', { skin: '' })).status, 200)
    assert.deepEqual(await error('/api/bot/skin.png?v=a1'), [404, 'no_skin'])
  })

  it('The persona prompt can be set back to the default: handing back the default text is stored as "use the default"', async (t) => {
    const s = await setup(t)
    await s.login()
    const info = await s.call('GET', '/api/bot')
    assert.equal(info.json.defaultPersona, defaultPersona())
    await s.call('PUT', '/api/bot', { systemPrompt: 'My own' })
    assert.equal(s.config.get().bot.systemPrompt, 'My own')
    await s.call('PUT', '/api/bot', { systemPrompt: info.json.defaultPersona })
    assert.equal(s.config.get().bot.systemPrompt, '')
  })

  it('Going online and offline, the invulnerability and hunger switches and canceling tasks are all passed through to the game', async (t) => {
    const s = await setup(t)
    await s.login()
    s.game.handlers['bot.spawn'] = () => ({ name: 'Alu', online: true })
    s.game.handlers['bot.despawn'] = () => ({})
    s.game.handlers['bot.configure'] = (p) => ({ settings: p.settings })
    s.game.handlers['task.cancel'] = (p) => ({ canceled: 1, ids: [p.id] })

    s.game.online = false
    assert.equal((await s.call('POST', '/api/bot/spawn', {})).status, 200)
    assert.equal(s.config.get().bot.wantOnline, true)
    // Clicking "Go online" when it is already online: the body would refuse to spawn it again, so the panel sends
    // nothing and only records the choice
    s.game.online = true
    assert.equal((await s.call('POST', '/api/bot/spawn', {})).status, 200)
    assert.equal((await s.call('POST', '/api/bot/configure', { invulnerable: false, hunger: true, fly: true })).status, 200)
    assert.deepEqual((await s.call('POST', '/api/tasks/cancel', { id: 't7' })).json, { canceled: 1 })
    assert.equal((await s.call('POST', '/api/bot/despawn', {})).status, 200)
    assert.equal(s.config.get().bot.wantOnline, false)

    assert.deepEqual(s.game.callsOf('bot.spawn'), [{ name: 'Alu' }])
    // Only the two switches the panel supports are passed on
    assert.deepEqual(s.game.callsOf('bot.configure'), [{ bot: 'Alu', settings: { invulnerable: false, hunger: true } }])
    assert.deepEqual(s.game.callsOf('task.cancel'), [{ bot: 'Alu', id: 't7' }])
    assert.deepEqual(s.game.callsOf('bot.despawn'), [{ bot: 'Alu' }])
    // A task the owner cancels himself goes through the agent, so that the "task cancelled" that follows doesn't wake
    // the model again
    assert.equal(s.cancels(), 1)
  })

  it('The settings for going online and offline automatically are in /api/bot: off and 5 minutes by default; they can be changed, and minutes out of range are pulled back; when the owner clicks online or offline by hand while it is offline automatically, it no longer counts as "offline automatically"', async (t) => {
    const s = await setup(t)
    await s.login()
    s.game.handlers['bot.spawn'] = () => ({ name: 'Alu', online: true })
    s.game.handlers['bot.despawn'] = () => ({})
    const shown = (await s.call('GET', '/api/bot')).json.bot
    assert.deepEqual([shown.presence, shown.awayIdle], [{ idleOffline: false, idleMinutes: 5 }, false])
    assert.deepEqual((await s.call('PUT', '/api/bot', { presence: { idleOffline: true, idleMinutes: 12.5 } })).json.bot.presence, { idleOffline: true, idleMinutes: 12.5 })
    assert.deepEqual((await s.call('PUT', '/api/bot', { presence: { idleMinutes: 0 } })).json.bot.presence, { idleOffline: true, idleMinutes: 0.05 })
    assert.deepEqual((await s.call('PUT', '/api/bot', { presence: { idleMinutes: 99999 } })).json.bot.presence, { idleOffline: true, idleMinutes: 1440 })
    assert.deepEqual((await s.call('PUT', '/api/bot', { presence: { idleOffline: 'yes', idleMinutes: 'soon' } })).json.bot.presence, { idleOffline: false, idleMinutes: 5 })
    // Offline automatically (the owner wants it online, and it went offline by itself)
    const away = () => s.config.update((c) => void Object.assign(c.bot, { wantOnline: true, awayIdle: true }))
    away()
    s.game.online = false
    assert.equal((await s.call('GET', '/api/status')).json.agents[1].body.awayIdle, true)
    await s.call('POST', '/api/bot/despawn', {})
    assert.deepEqual([s.config.get().bot.wantOnline, s.config.get().bot.awayIdle], [false, false])
    assert.equal('awayIdle' in (await s.call('GET', '/api/status')).json.agents[1].body, false)
    away()
    await s.call('POST', '/api/bot/spawn', {})
    assert.deepEqual([s.config.get().bot.wantOnline, s.config.get().bot.awayIdle], [true, false])
  })

  it("To-do list: the owner sees the whole list on the panel and can add, change, mark done and delete (the writer is noted as the owner); a wrong change isn't made at all, with an explanation; when he adds something open, the stopped work line is woken", async (t) => {
    const lines = makeAgent()
    const s = await setup(t, {}, { lines })
    t.onTestFinished(() => lines.agent.stop())
    await s.login()
    assert.deepEqual((await s.call('GET', '/api/todo')).json, { available: true, counts: { open: 0, waiting: 0, done: 0 }, items: [] })
    const added = await s.call('POST', '/api/todo', { add: [{ text: 'Repair blast furnace 2', note: 'no hurry' }, { text: 'Finish the northern mine' }] })
    assert.equal(added.status, 200)
    assert.deepEqual([added.json.added, added.json.counts], [[1, 2], { open: 2, waiting: 0, done: 0 }])
    assert.deepEqual(
      added.json.items.map((i: { id: number; text: string; state: string; by: string; note?: string }) => [i.id, i.text, i.state, i.by, i.note ?? null]),
      [
        [1, 'Repair blast furnace 2', 'open', 'owner', 'no hurry'],
        [2, 'Finish the northern mine', 'open', 'owner', null],
      ],
    )
    // Each has the line the model sees in the list
    assert.match(added.json.items[0].line, /^- #1 not done: Repair blast furnace 2 \(your owner on the panel, \d\d:\d\d\) — note: no hurry$/)
    // The work line is idle: the list has something new to do, so it is woken and sees which items
    await waitFor('the worker was woken by the list', () => lines.llm.requests.length >= 1)
    assert.match(lines.llm.lastUserText(0), /2 items on the todo list are not done and not marked as waiting on someone: #1 Repair blast furnace 2, #2 Finish the northern mine/)
    const changed = await s.call('POST', '/api/todo', { change: [{ id: 1, state: 'done' }, { id: 2, waitingFor: 'Steve to come back' }] })
    assert.deepEqual([changed.status, changed.json.changed, changed.json.counts], [200, [1, 2], { open: 0, waiting: 1, done: 1 }])
    assert.deepEqual(changed.json.items.map((i: { changedBy?: string; waitingFor?: string }) => [i.changedBy, i.waitingFor ?? null]), [['owner', null], ['owner', 'Steve to come back']])
    // Wrong input: nothing at all is done, and it says which places are wrong (with the same English sentence the
    // model sees)
    const bad = await s.call('POST', '/api/todo', { change: [{ id: 2, state: 'open' }, { id: 9, state: 'done' }] })
    assert.deepEqual([bad.status, bad.json.error], [400, { code: 'bad_request', message: '#9 is not on the list.' }])
    assert.equal((await s.call('GET', '/api/todo')).json.items[1].state, 'waiting')
    assert.deepEqual([(await s.call('POST', '/api/todo', { add: 'Repair the blast furnace' })).status, (await s.call('POST', '/api/todo', {})).status], [400, 400])
    // Deletes one
    assert.deepEqual((await s.call('DELETE', '/api/todo', { id: 1 })).json, { removed: true })
    assert.deepEqual((await s.call('DELETE', '/api/todo', { id: 1 })).json, { removed: false })
    assert.deepEqual((await s.call('GET', '/api/todo')).json.items.map((i: { id: number }) => i.id), [2])
    // Stored in the data directory, and it is the one both lines use
    assert.deepEqual(lines.todo.list().map((i) => [i.id, i.state]), [[2, 'waiting']])
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.tmp.dir, 'todo.json'), 'utf8')).items.map((i: { id: number }) => i.id), [2])
  })

  it("Base methods: the owner sees all entries on the panel (each with a line for people) and can record, change and delete one (those written on the panel count as set by the owner); wrong ones aren't recorded, with an explanation, just as with the tool; they are stored in the data directory", async (t) => {
    const dir = tmpDir()
    const book = path.join(dir.dir, 'packdata')
    writePlanFixture(book)
    const packdata = loadPackData(book)
    useLocalNames(packdata.items)
    t.onTestFinished(() => {
      useLocalNames(undefined)
      packdata.recipes?.close()
    })
    const s = await setup(t, {}, { dir, packdata })
    await s.login()
    assert.deepEqual((await s.call('GET', '/api/methods')).json, { available: true, total: 0, counts: { part: 0, ready: 0, same: 0, order: 0, thing: 0, machine: 0, location: 0, setup: 0 }, entries: [] })
    // Record four: a kind of part, the general order, an equally specific thing, a machine
    const plate = await s.call('PUT', '/api/methods', { part: 'plate', way: '卷板机', from: 'ingot', why: 'one ingot per plate' })
    assert.equal(plate.status, 200)
    assert.deepEqual([plate.json.replaced, plate.json.entry.key, plate.json.entry.by, plate.json.entry.kind], [false, 'part:plate', 'owner', 'part'])
    assert.match(plate.json.entry.line, /^plate ← 卷板机, from ingot — your owner, \d{4}-\d\d-\d\d: one ingot per plate \[key part:plate\]$/)
    await s.call('PUT', '/api/methods', { order: ['有序合成', '压模机'] })
    await s.call('PUT', '/api/methods', { ...P.pin, recipe: R.furnacePin, why: 'cheapest' })
    await s.call('PUT', '/api/methods', { machine: { x: 16, y: 64, z: -8 }, does: 'only presses plates', feed: { x: 16, y: 65, z: -8 }, keep: 'leave the circuit alone' })
    // Two more kinds: taken ready-made, and which way to use when the material is the same
    await s.call('PUT', '/api/methods', { ready: 'ingot', why: 'counting from nothing, stop at ingots' })
    const rule = (await s.call('PUT', '/api/methods', { use: '有序合成', over: '压模机', noTools: true })).json.entry
    assert.deepEqual([rule.key, rule.kind, rule.use, rule.over, rule.noTools, rule.stale], ['same:有序合成>压模机', 'same', '有序合成', '压模机', true, false])
    const listed = (await s.call('GET', '/api/methods')).json
    assert.deepEqual([listed.total, listed.counts], [6, { part: 1, ready: 1, same: 1, order: 1, thing: 1, machine: 1, location: 0, setup: 0 }])
    assert.deepEqual(listed.entries.map((m: { key: string }) => m.key), ['part:plate', 'ready:ingot', 'same:有序合成>压模机', 'order', 'thing:demo:pin/0', 'machine:16,64,-8'])
    // Each says whether it still matches (stale); a recipe for a specific thing has its current number (recipeNow)
    assert.deepEqual(listed.entries.map((m: { stale?: boolean }) => m.stale), [false, false, false, false, false, false])
    assert.equal(listed.entries[4].recipeNow, R.furnacePin)
    assert.match(listed.entries[4].line, new RegExp(`^Steel Pin ← #${R.furnacePin} 烧制: 1× Steel Ingot → 8× Steel Pin — your owner, [\\d-]+: cheapest \\[key thing:demo:pin/0\\]$`))
    assert.deepEqual([listed.entries[5].does, listed.entries[5].feed, listed.entries[5].keep], ['only presses plates', { x: 16, y: 65, z: -8 }, 'leave the circuit alone'])
    // Changing: the same key written again
    const changed = await s.call('PUT', '/api/methods', { part: 'plate', way: '有序合成', why: 'the bending machine is broken' })
    assert.deepEqual([changed.json.replaced, changed.json.entry.way, (await s.call('GET', '/api/methods')).json.total], [true, '有序合成', 6])
    // Wrong input: the same checks as in the tool
    const wrong = await s.call('PUT', '/api/methods', { part: 'plate', way: '水力压裂' })
    assert.deepEqual([wrong.status, wrong.json.error.code], [400, 'bad_request'])
    assert.match(wrong.json.error.message, /^no way of making is named "水力压裂"/)
    assert.equal((await s.call('PUT', '/api/methods', { ...P.pin, recipe: R.bendSteel })).status, 400)
    // Deleting
    assert.deepEqual((await s.call('DELETE', '/api/methods', { key: 'order' })).json, { removed: true })
    assert.deepEqual((await s.call('DELETE', '/api/methods', { key: 'order' })).json, { removed: false })
    // Written to methods.json in the data directory
    const saved = JSON.parse(fs.readFileSync(path.join(dir.dir, 'methods.json'), 'utf8'))
    assert.deepEqual(saved.entries.map((m: { key: string; by: string }) => [m.key, m.by]), [['part:plate', 'owner'], ['ready:ingot', 'owner'], ['same:有序合成>压模机', 'owner'], ['thing:demo:pin/0', 'owner'], ['machine:16,64,-8', 'owner']])
    // The stored file has no recipeNow or stale (which are worked out each time from the current recipe book)
    assert.equal(JSON.stringify(saved).includes('recipeNow') || JSON.stringify(saved).includes('stale'), false)
  })

  it('What this server is called and the rules here: they can be read and changed in /api/bot (stored in the configuration), and /api/status has them; the name has at most 40 characters and the rules 4000, and the rest is cut', async (t) => {
    const s = await setup(t)
    await s.login()
    assert.deepEqual((await s.call('GET', '/api/bot')).json.bot.environment, { name: '', rules: '' })
    assert.deepEqual((await s.call('GET', '/api/status')).json.environment, { name: '', rules: '' })
    const saved = await s.call('PUT', '/api/bot', { environment: { name: ' Main server ', rules: 'Ask me before touching other people\'s things.\n' } })
    assert.deepEqual(saved.json.bot.environment, { name: 'Main server', rules: 'Ask me before touching other people\'s things.' })
    assert.deepEqual(s.config.get().bot.environment, { name: 'Main server', rules: 'Ask me before touching other people\'s things.' })
    assert.deepEqual((await s.call('GET', '/api/status')).json.environment, { name: 'Main server', rules: 'Ask me before touching other people\'s things.' })
    // Only one is changed, the other stays
    assert.deepEqual((await s.call('PUT', '/api/bot', { environment: { rules: '' } })).json.bot.environment, { name: 'Main server', rules: '' })
    const long = (await s.call('PUT', '/api/bot', { environment: { name: '服'.repeat(50), rules: '规'.repeat(5000) } })).json.bot.environment
    assert.deepEqual([long.name.length, long.rules.length], [40, 4000])
  })

  it("The server's time zone: /api/bot gives it with the host's zone, takes an IANA name or empty for the host's, and refuses anything else", async (t) => {
    const s = await setup(t)
    assert.equal((await s.call('PUT', '/api/bot', { server: { timezone: 'America/Chicago' } }, { cookie: '' })).status, 401)
    await s.login()
    const host = new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone
    assert.deepEqual((await s.call('GET', '/api/bot')).json.server, { timezone: '', hostTimezone: host })
    const saved = await s.call('PUT', '/api/bot', { server: { timezone: ' america/chicago ' } })
    assert.deepEqual({ status: saved.status, server: saved.json.server }, { status: 200, server: { timezone: 'America/Chicago', hostTimezone: host } })
    // Kept in the folder the squad shares, where another brain's store reads it
    assert.deepEqual(new ServerSettingsStore(s.tmp.dir).get(), { timezone: 'America/Chicago' })
    assert.equal((await s.call('PUT', '/api/bot', { server: { timezone: 'Asia/Kolkata' } })).json.server.timezone, 'Asia/Kolkata')
    for (const bad of ['Mars/Olympus', '+05:30', 'Chicago', 7, null]) {
      const refused = await s.call('PUT', '/api/bot', { server: { timezone: bad }, environment: { name: 'Not saved' } })
      assert.equal(refused.status, 400, String(bad))
      assert.equal(refused.json.error.code, 'bad_request')
    }
    assert.equal(
      (await s.call('PUT', '/api/bot', { server: { timezone: 'Mars/Olympus' } })).json.error.message,
      'Mars/Olympus is not a time zone. Give an IANA name such as America/Chicago or Asia/Kolkata, or leave it empty for the zone of the machine the brain runs on.',
    )
    // A refusal saves nothing, of the zone or of the rest of the request
    const after = (await s.call('GET', '/api/bot')).json
    assert.deepEqual([after.server.timezone, after.bot.environment.name], ['Asia/Kolkata', ''])
    // Another setting saved alone leaves the zone as it is; empty is the host's zone again
    assert.equal((await s.call('PUT', '/api/bot', { environment: { name: 'Main' } })).json.server.timezone, 'Asia/Kolkata')
    assert.equal((await s.call('PUT', '/api/bot', { server: { timezone: '' } })).json.server.timezone, '')
    assert.deepEqual(new ServerSettingsStore(s.tmp.dir).get(), { timezone: '' })
  })

  it("Without a login one still sees which server's panel this is (the name, not the rules); without a name nothing is given", async (t) => {
    const s = await setup(t)
    const anon = { cookie: '' }
    assert.deepEqual((await s.call('GET', '/api/session', undefined, anon)).json, { authenticated: false })
    await s.login()
    await s.call('PUT', '/api/bot', { environment: { name: 'Main server', rules: 'Leave other people\'s things alone.' } })
    assert.deepEqual((await s.call('GET', '/api/session')).json, { authenticated: true, server: 'Main server' })
    assert.deepEqual((await s.call('GET', '/api/session', undefined, anon)).json, { authenticated: false, server: 'Main server' })
  })

  it("When the game isn't connected, actions give an error people understand instead of a 500", async (t) => {
    const s = await setup(t)
    await s.login()
    s.game.connected = false
    const res = await s.call('POST', '/api/bot/spawn', {})
    assert.equal(res.status, 503)
    assert.equal(res.json.error.code, 'disconnected')
  })

  it('Memory can be viewed, added to, renamed and deleted', async (t) => {
    const s = await setup(t)
    await s.login()
    s.memory.set('home:base', '(0,64,0) main storage')
    const listed = await s.call('GET', '/api/memory')
    assert.deepEqual(listed.json.notes.map((n: { key: string; text: string }) => [n.key, n.text]), [['home:base', '(0,64,0) main storage']])
    assert.equal(listed.json.maxChars, 4000)

    await s.call('PUT', '/api/memory', { key: 'job', text: 'Flattening the ground' })
    await s.call('PUT', '/api/memory', { key: 'home:main', text: '(0,64,0) main storage, first floor', previousKey: 'home:base' })
    assert.deepEqual(s.memory.list().map((n) => n.key), ['home:main', 'job'])
    assert.equal(s.memory.get('home:main')?.text, '(0,64,0) main storage, first floor')

    const afterDelete = await s.call('DELETE', '/api/memory', { key: 'job' })
    assert.equal(afterDelete.json.notes.length, 1)
    const tooLong = await s.call('PUT', '/api/memory', { key: 'x', text: 'y'.repeat(1001) })
    assert.equal(tooLong.status, 400)
  })

  it("Manuals page: the text of default manuals can be viewed; one's own can be written, renamed and deleted", async (t) => {
    const s = await setup(t)
    await s.login()
    const listed = await s.call('GET', '/api/manuals')
    assert.equal(listed.status, 200)
    const blueprint = listed.json.manuals.find((m: { name: string }) => m.name === 'blueprint')
    assert.equal(blueprint.source, 'default')
    assert.match(blueprint.summary, /schematic/)
    assert.match(blueprint.body, /check_blueprint/)
    assert.deepEqual(listed.json.limits, { nameMaxChars: 40, summaryMaxChars: 500, bodyMaxChars: 50000, maxUserManuals: 50 })

    const created = await s.call('PUT', '/api/manuals', { name: 'base-layout', summary: 'When looking for the storage or machines in the base.', body: 'The storage is around (100,64,200).' })
    assert.equal(created.status, 200)
    assert.deepEqual(created.json.saved, { name: 'base-layout', summary: 'When looking for the storage or machines in the base.', body: 'The storage is around (100,64,200).', source: 'user', overridesDefault: false })
    // This is the one it reads the next time it needs it
    assert.equal(s.manuals.get('base-layout')?.body, 'The storage is around (100,64,200).')
    assert.equal(created.json.manuals.at(-1).name, 'base-layout')

    // Renamed and changed: the one with the old name is gone
    const renamed = await s.call('PUT', '/api/manuals', { name: 'base', summary: 'When looking for the storage.', body: 'The storage has moved to (300,64,200).', previousName: 'base-layout' })
    assert.equal(renamed.status, 200)
    assert.deepEqual(s.manuals.list().filter((m) => m.source === 'user').map((m) => [m.name, m.body]), [['base', 'The storage has moved to (300,64,200).']])

    const removed = await s.call('DELETE', '/api/manuals', { name: 'base' })
    assert.deepEqual([removed.json.removed, removed.json.restoredDefault], [true, false])
    assert.equal(s.manuals.get('base'), undefined)
    assert.ok(s.log.recent(0, 50).some((e) => e.kind === 'info' && /Manual base was deleted/.test(e.text)))
  })

  it('Manuals page: changing a default manual means writing one with the same name that covers it (the default text can still be seen); "restore default" deletes one\'s own', async (t) => {
    const s = await setup(t)
    await s.login()
    const original = s.manuals.get('blueprint')!
    const edited = await s.call('PUT', '/api/manuals', { name: 'blueprint', summary: 'Before building a house (the rules of our server).', body: 'Always ask me first, no clearing on your own.' })
    assert.equal(edited.status, 200)
    assert.equal(edited.json.saved.overridesDefault, true)
    const shown = edited.json.manuals.find((m: { name: string }) => m.name === 'blueprint')
    assert.deepEqual([shown.source, shown.overridesDefault, shown.body], ['user', true, 'Always ask me first, no clearing on your own.'])
    // The original default text is given to the panel too, for comparison
    assert.deepEqual(shown.default, { summary: original.summary, body: original.body })
    assert.equal(s.manuals.get('blueprint')?.body, 'Always ask me first, no clearing on your own.')

    const restored = await s.call('DELETE', '/api/manuals', { name: 'blueprint' })
    assert.deepEqual([restored.json.removed, restored.json.restoredDefault], [true, true])
    assert.deepEqual(s.manuals.get('blueprint'), original)
    // A default manual itself can't be deleted: deleting again does nothing
    const again = await s.call('DELETE', '/api/manuals', { name: 'blueprint' })
    assert.deepEqual([again.json.removed, again.json.restoredDefault], [false, false])
    assert.deepEqual(s.manuals.get('blueprint'), original)
  })

  it("Manuals page: names with a path, content that breaks the rules and anything not sent from the panel's page can't be stored", async (t) => {
    const s = await setup(t)
    await s.login()
    // Other files in the data directory (such as config.json with its API keys) can't be changed or deleted as if
    // they were manuals
    const config = fs.readFileSync(path.join(s.tmp.dir, 'config.json'), 'utf8')
    for (const name of ['../config', '../config.json', 'a/b', '..', '.hidden', 'x.md', 'has space', '']) {
      assert.equal((await s.call('PUT', '/api/manuals', { name, summary: 'When to read', body: 'Text' })).status, 400, `save "${name}"`)
      assert.equal((await s.call('DELETE', '/api/manuals', { name })).status, 400, `delete "${name}"`)
    }
    assert.equal(fs.readFileSync(path.join(s.tmp.dir, 'config.json'), 'utf8'), config)
    const tooLong = await s.call('PUT', '/api/manuals', { name: 'base', summary: 'When looking for the storage', body: '长'.repeat(50001) })
    assert.equal(tooLong.status, 400)
    assert.match(tooLong.json.error.message, /at most 50000/)
    assert.equal((await s.call('PUT', '/api/manuals', { name: 'base', summary: '', body: 'Text' })).status, 400)
    assert.equal((await s.call('PUT', '/api/manuals', { name: 'base', summary: 'When looking for the storage', body: 'Text' }, { origin: 'https://evil.example' })).status, 403)
    assert.equal((await s.call('DELETE', '/api/manuals', { name: 'blueprint' }, { origin: 'https://evil.example' })).status, 403)
    assert.equal(s.manuals.list().some((m) => m.source === 'user'), false)
    assert.equal(fs.existsSync(path.join(s.tmp.dir, 'manuals')) ? fs.readdirSync(path.join(s.tmp.dir, 'manuals')).length : 0, 0)
  })

  it("Schematics page: lists the blueprints on the game server (unreadable ones with the reason); an upload passes the file's content on to the game; they can be deleted", async (t) => {
    const s = await setup(t)
    await s.login()
    const stored: Record<string, unknown>[] = [
      { name: '02_Workshop_v3', size: { x: 32, y: 27, z: 32 }, blocks: 5294 },
      { name: 'broken', error: 'not a .schematic file (it is not gzip-compressed NBT)' },
    ]
    s.game.handlers['blueprint.list'] = () => ({ blueprints: stored, folder: 'config/aiplayer/schematics' })
    s.game.handlers['blueprint.put'] = (p) => {
      const saved = { name: p.name, size: { x: 5, y: 4, z: 5 }, blocks: 81 }
      stored.push(saved)
      return saved
    }
    s.game.handlers['blueprint.remove'] = (p) => {
      const at = stored.findIndex((b) => b.name === p.name)
      if (at !== -1) stored.splice(at, 1)
      return { removed: at !== -1 }
    }

    const listed = await s.call('GET', '/api/blueprints')
    assert.equal(listed.status, 200)
    assert.deepEqual(listed.json.blueprints, [
      { name: '02_Workshop_v3', size: { x: 32, y: 27, z: 32 }, blocks: 5294 },
      { name: 'broken', error: 'not a .schematic file (it is not gzip-compressed NBT)' },
    ])
    // The upload size limit is the protocol's: 2 MiB
    assert.equal(listed.json.maxBytes, 2 * 1024 * 1024)

    // The browser reads the file as base64 and sends it; a file name with its extension is fine too
    const data = Buffer.from('pretend this is a gzip-compressed schematic').toString('base64')
    const uploaded = await s.call('POST', '/api/blueprints', { name: 'hut.schematic', data })
    assert.equal(uploaded.status, 200)
    assert.deepEqual(s.game.callsOf('blueprint.put'), [{ name: 'hut', data }])
    assert.deepEqual(uploaded.json.saved, { name: 'hut', size: { x: 5, y: 4, z: 5 }, blocks: 81 })
    assert.deepEqual(uploaded.json.blueprints.map((b: { name: string }) => b.name), ['02_Workshop_v3', 'broken', 'hut'])
    assert.ok(s.log.recent(0, 50).some((e) => e.kind === 'info' && /Schematic hut was uploaded on the panel \(5×4×5, 81 blocks\)/.test(e.text)))

    const removed = await s.call('DELETE', '/api/blueprints', { name: 'broken' })
    assert.equal(removed.status, 200)
    assert.equal(removed.json.removed, true)
    assert.deepEqual(s.game.callsOf('blueprint.remove'), [{ name: 'broken' }])
    assert.deepEqual(removed.json.blueprints.map((b: { name: string }) => b.name), ['02_Workshop_v3', 'hut'])
  })

  it('Drafts on the schematics page: lists the drafts it designed; shows one (size, count and color of every block, cells, program); publishes it as a blueprint in the game; deletes it', async (t) => {
    const s = await setup(t)
    await s.login()
    assert.deepEqual((await s.call('GET', '/api/drafts')).json.drafts, [])
    const code = "const b = blueprint(2, 1, 2)\nb.set(0, 0, 0, 'minecraft:wool/14').set(1, 0, 1, 'chisel:marble/3')\nb.save('sample')"
    const made = await s.design.run(code)
    assert.equal(made.outcome.status, 'ok')

    const listed = await s.call('GET', '/api/drafts')
    assert.deepEqual(listed.json.drafts.map((d: { name: string; size: unknown; blocks: number }) => [d.name, d.size, d.blocks]), [['sample', { x: 2, y: 1, z: 2 }, 2]])
    const view = await s.call('GET', `/api/drafts/view?name=${encodeURIComponent('sample')}`)
    assert.equal(view.status, 200)
    assert.deepEqual([view.json.name, view.json.size, view.json.blocks, view.json.program], ['sample', { x: 2, y: 1, z: 2 }, 2, code])
    // Red wool is in the built-in color table; marble isn't and gets a color that only tells it apart
    assert.deepEqual(view.json.kinds[0], { key: 'minecraft:wool/14', name: 'Red Wool', count: 1, color: [151, 52, 49], colorKnown: true })
    assert.deepEqual([view.json.kinds[1].key, view.json.kinds[1].name, view.json.kinds[1].count, view.json.kinds[1].colorKnown], ['chisel:marble/3', null, 1, false])
    // Cells in the order x + (y * length + z) * width, written as "index, run length": (0,0,0) is kind 1, the two in
    // the middle are empty, (1,0,1) is kind 2
    assert.deepEqual(view.json.runs, [1, 1, 0, 2, 2, 1])
    assert.equal((await s.call('GET', '/api/drafts/view?name=nope')).status, 404)

    // The owner has looked at it and approves, publishing directly on the panel: the file is passed on to the game
    // and reads as the same thing the way the mod does
    let received: { name: string; cells: number[]; kinds: string[] } | undefined
    s.game.handlers['blueprint.put'] = (p) => {
      const b = readSchematic(String(p.name), Buffer.from(String(p.data), 'base64'))
      received = { name: b.name, cells: [...b.cells], kinds: b.kinds.map((k) => `${k.id}/${k.meta}`) }
      return { name: b.name, size: b.size, blocks: 2 }
    }
    const published = await s.call('POST', '/api/drafts/publish', { name: 'sample' })
    assert.equal(published.status, 200, published.text)
    assert.deepEqual(received, { name: 'sample', cells: [1, 0, 0, 2], kinds: ['minecraft:air/0', 'minecraft:wool/14', 'chisel:marble/3'] })
    assert.ok(s.log.recent(0, 50).some((e) => e.kind === 'info' && /Draft sample was published as a schematic/.test(e.text)))

    const removed = await s.call('DELETE', '/api/drafts', { name: 'sample' })
    assert.deepEqual([removed.json.removed, removed.json.drafts], [true, []])
    assert.equal((await s.call('POST', '/api/drafts/publish', { name: 'sample' })).status, 404)
  })

  it('Pictures of drafts: PNGs drawn by the brain (the same kind it sees itself), from other angles, from above and from the side, layer by layer; the list uses small ones without text', async (t) => {
    const s = await setup(t)
    await s.login()
    // 3×2×1: a row of red wool at the bottom with a blue one on top of the west end
    const made = await s.design.run("const b = blueprint(3, 2, 1)\nb.fill(0, 0, 0, 2, 0, 0, 'minecraft:wool/14')\nb.set(0, 1, 0, 'minecraft:wool/11')\nb.save('wall')")
    assert.equal(made.outcome.status, 'ok')
    const picture = async (query: string) => {
      const res = await fetch(`${s.origin}/api/drafts/picture?name=wall${query}`, { headers: { cookie: s.cookie() } })
      const bytes = Buffer.from(await res.arrayBuffer())
      return { status: res.status, type: res.headers.get('content-type'), bytes, image: res.status === 200 ? decodePng(bytes) : undefined }
    }
    const count = (image: { rgba: Buffer }, c: number[]): number => {
      let n = 0
      for (let at = 0; at < image.rgba.length; at += 4) if (image.rgba[at] === c[0] && image.rgba[at + 1] === c[1] && image.rgba[at + 2] === c[2]) n++
      return n
    }
    const RED = [151, 52, 49]
    const BLUE = [46, 57, 142]

    // Default: a 3D view with caption and legend
    const iso = await picture('')
    assert.deepEqual([iso.status, iso.type], [200, 'image/png'])
    assert.ok(iso.image!.width <= 1024 && iso.image!.height <= 1024 && iso.image!.width >= 300)
    assert.ok(count(iso.image!, RED) > 500 && count(iso.image!, BLUE) > 500)
    // From another corner: another image
    const turned = await picture('&view=iso&from=northwest')
    assert.equal(turned.status, 200)
    assert.notDeepEqual(turned.bytes, iso.bytes)
    // From above: the blue one covers the red one at the west end, so only two red ones are visible; with only layer
    // 0 there is no blue
    const top = await picture('&view=top&plain=1')
    const cell = top.image!.width / 3
    assert.equal(top.image!.height, cell)
    // (there are thin lines between cells, so not every pixel of a cell has the plain color)
    assert.ok(count(top.image!, BLUE) > cell * cell * 0.8 && count(top.image!, BLUE) <= cell * cell)
    const ground = await picture('&view=layer&layer=0&plain=1')
    assert.equal(count(ground.image!, BLUE), 0)
    assert.ok(count(ground.image!, RED) > cell * cell * 2.4)
    // From the north: west is on the right, and the blue one is in the upper right corner
    const north = await picture('&view=side&from=north&plain=1')
    const at = (x: number, y: number) => [...north.image!.rgba.subarray((y * north.image!.width + x) * 4, (y * north.image!.width + x) * 4 + 3)]
    const c = north.image!.width / 3
    assert.deepEqual([at(Math.floor(2.5 * c), Math.floor(0.5 * c)), at(Math.floor(0.5 * c), Math.floor(1.5 * c))], [BLUE, RED])
    // The thumbnail in the list: no larger than the size asked for, without caption or legend
    const thumb = await picture('&plain=1&size=96')
    assert.ok(thumb.image!.width <= 96 && thumb.image!.height <= 96)
    assert.ok(thumb.bytes.length < iso.bytes.length)

    // The draft was saved again (with other content): the same address gives the new image
    assert.equal(count(ground.image!, BLUE), 0)
    await s.design.run("const b = blueprint(3, 2, 1)\nb.fill(0, 0, 0, 2, 1, 0, 'minecraft:wool/11')\nb.save('wall')")
    assert.ok(count((await picture('&view=layer&layer=0&plain=1')).image!, BLUE) > cell * cell * 2.4)

    for (const bad of ['&view=iso&from=south', '&view=side&from=southeast', '&view=layer&layer=2', '&view=layer&layer=x', '&view=3d']) {
      assert.equal((await picture(bad)).status, 400, bad)
    }
    assert.equal((await s.call('GET', '/api/drafts/picture?name=nope')).status, 404)
  })

  it("Viewing blueprints: reads one from the game and gives its size, the list of materials for the whole (with the reason for those a person has to place), and the color and count of every block; pictures and 3D data are the same kind as for drafts, and with the version number the game isn't asked again", async (t) => {
    const s = await setup(t)
    await s.login()
    // 3×2×1: a row of red wool at the bottom with a blue one on top of the west end (like the draft's image above)
    // and a chest on top of the east end (which a person has to place)
    const WALL = mockBlueprint(
      'wall',
      { x: 3, y: 2, z: 1 },
      [
        { id: 'minecraft:wool', meta: 14, name: 'Red Wool' },
        { id: 'minecraft:wool', meta: 11, name: 'Blue Wool' },
        { id: 'minecraft:chest', meta: 2, name: 'Chest', byHand: 'it holds contents or settings' },
      ],
      (x, y) => (y === 0 ? 1 : x === 0 ? 2 : x === 2 ? 3 : 0),
    )
    // other0…other9: other blueprints read in the viewer
    const DOT = mockBlueprint('dot', { x: 1, y: 1, z: 1 }, [{ id: 'minecraft:wool', meta: 4, name: 'Yellow Wool' }], () => 1)
    s.game.handlers['blueprint.read'] = blueprintReadAnswer({ wall: WALL, ...Object.fromEntries(Array.from({ length: 10 }, (_, n) => [`other${n}`, DOT])) })
    const view = await s.call('GET', '/api/blueprints/view?name=wall')
    assert.equal(view.status, 200, view.text)
    const v = view.json
    assert.deepEqual([v.name, v.source, v.size, v.blocks, v.box, v.part, v.cells, v.reads, v.readMax, v.maxSide], ['wall', 'server', { x: 3, y: 2, z: 1 }, 5, { x1: 0, x2: 2, y1: 0, y2: 1, z1: 0, z2: 0 }, false, 6, 1, 262144, 256])
    assert.equal(typeof v.version, 'string')
    // The material list of the whole is the same as that of /api/blueprints/read (with why a person has to place
    // something), and each block's color matches the image
    assert.deepEqual(v.materials.map((m: { id: string; count: number; byHand?: string }) => [m.id, m.count, m.byHand ?? null]), [['minecraft:wool', 3, null], ['minecraft:wool', 1, null], ['minecraft:chest', 1, 'it holds contents or settings']])
    assert.deepEqual(v.kinds.find((k: { key: string }) => k.key === 'minecraft:wool/14'), { key: 'minecraft:wool/14', name: 'Red Wool', count: 3, color: [151, 52, 49], colorKnown: true })
    assert.deepEqual([v.kinds.find((k: { key: string }) => k.key === 'minecraft:chest/2').byHand, v.kinds.length], ['it holds contents or settings', 3])
    // First the size and the material list, then the cells
    assert.deepEqual(s.game.callsOf('blueprint.read'), [{ name: 'wall', cells: false }, { name: 'wall', from: { x: 0, y: 0, z: 0 }, to: { x: 2, y: 1, z: 0 } }])

    const box = new URLSearchParams(Object.entries(v.box).map(([k, n]): [string, string] => [k, String(n)]))
    const picture = async (query: string) => {
      const res = await fetch(`${s.origin}/api/blueprints/picture?name=wall&v=${v.version}&${box}${query}`, { headers: { cookie: s.cookie() } })
      const bytes = Buffer.from(await res.arrayBuffer())
      return { status: res.status, type: res.headers.get('content-type'), bytes, image: res.status === 200 ? decodePng(bytes) : undefined }
    }
    const count = (image: { rgba: Buffer }, c: number[]): number => {
      let n = 0
      for (let at = 0; at < image.rgba.length; at += 4) if (image.rgba[at] === c[0] && image.rgba[at + 1] === c[1] && image.rgba[at + 2] === c[2]) n++
      return n
    }
    const RED = [151, 52, 49]
    const BLUE = [46, 57, 142]
    const iso = await picture('')
    assert.deepEqual([iso.status, iso.type], [200, 'image/png'])
    assert.ok(count(iso.image!, RED) > 500 && count(iso.image!, BLUE) > 500)
    // From above: the blue one covers the red one at the west end; with only layer 0 there is no blue; from the
    // north, west is on the right and the blue one is in the upper right corner
    const top = await picture('&view=top&plain=1')
    const cell = top.image!.width / 3
    assert.ok(count(top.image!, BLUE) > cell * cell * 0.8 && count(top.image!, BLUE) <= cell * cell)
    const ground = await picture('&view=layer&layer=0&plain=1')
    assert.deepEqual([count(ground.image!, BLUE), count(ground.image!, RED) > cell * cell * 2.4], [0, true])
    const north = await picture('&view=side&from=north&plain=1')
    const at = (x: number, y: number) => [...north.image!.rgba.subarray((y * north.image!.width + x) * 4, (y * north.image!.width + x) * 4 + 3)]
    const c = north.image!.width / 3
    assert.deepEqual([at(Math.floor(2.5 * c), Math.floor(0.5 * c)), at(Math.floor(0.5 * c), Math.floor(1.5 * c))], [BLUE, RED])
    for (const bad of ['&view=iso&from=south', '&view=layer&layer=2', '&view=3d']) assert.equal((await picture(bad)).status, 400, bad)
    // 3D data: the same kind as a draft's, with local names and the body's where there are none
    const model = await s.call('GET', `/api/blueprints/model?name=wall&v=${v.version}&${box}`)
    assert.equal(model.status, 200, model.text)
    assert.deepEqual([model.json.name, model.json.size, model.json.origin, model.json.runs], ['wall', { x: 3, y: 2, z: 1 }, { x: 0, y: 0, z: 0 }, [1, 3, 2, 1, 0, 1, 3, 1]])
    assert.deepEqual(model.json.kinds.slice(1).map((k: { key: string; name?: string; count: number }) => [k.key, k.name, k.count]), [['minecraft:wool/14', 'Red Wool', 3], ['minecraft:wool/11', 'Blue Wool', 1], ['minecraft:chest/2', 'Chest', 1]])
    // Images and 3D data with the version number use what was read when viewing: the game was never asked again
    assert.equal(s.game.callsOf('blueprint.read').length, 2)
    // Clicking "View" again: read again; when the content is the same, so is the version number
    const again = await s.call('GET', '/api/blueprints/view?name=wall')
    assert.deepEqual([s.game.callsOf('blueprint.read').length, again.json.version], [4, v.version])

    // Thumbnails in the list have the "size-block count" of the list. Read the first time, and after that the drawn
    // one is always used without asking the game again,
    // even when the viewer has read many other blueprints (and the cells kept have long been pushed out): it doesn't
    // expire
    const thumb = async (t: string) => {
      const res = await fetch(`${s.origin}/api/blueprints/picture?name=wall&plain=1&size=96&view=layer&layer=1&t=${encodeURIComponent(t)}`, { headers: { cookie: s.cookie() } })
      return decodePng(Buffer.from(await res.arrayBuffer()))
    }
    const reads = () => s.game.callsOf('blueprint.read').length
    let before = reads()
    assert.ok(count(await thumb('3×2×1-5'), BLUE) > 0)
    assert.equal(reads(), before + 2)
    for (let n = 0; n < 10; n++) assert.equal((await s.call('GET', `/api/blueprints/view?name=other${n}`)).status, 200)
    before = reads()
    assert.ok(count(await thumb('3×2×1-5'), BLUE) > 0)
    assert.equal(reads(), before)

    // The blueprint was replaced outside the panel (it overwrote one of the same name with publish_draft itself):
    // while the block count in the list is the same, the drawn one is used, and it is read again only when that
    // changes
    WALL.cells[3] = 0
    assert.ok(count(await thumb('3×2×1-5'), BLUE) > 0)
    assert.equal(reads(), before)
    assert.equal(count(await thumb('3×2×1-4'), BLUE), 0)
    assert.equal(reads(), before + 2)

    // One of the same name was uploaded on the panel: what was drawn and read is all invalid, the next thumbnail is
    // read again (even when size and block count happen to be the same), and viewing gets a new version number
    WALL.cells[3] = 2
    WALL.cells[5] = 0
    s.game.handlers['blueprint.put'] = () => ({ name: 'wall', size: WALL.size, blocks: 4 })
    s.game.handlers['blueprint.list'] = () => ({ blueprints: [{ name: 'wall', size: WALL.size, blocks: 4 }], folder: 'config/aiplayer/schematics' })
    assert.equal((await s.call('POST', '/api/blueprints', { name: 'wall', data: 'AAAA' })).status, 200)
    before = reads()
    assert.ok(count(await thumb('3×2×1-4'), BLUE) > 0)
    assert.equal(reads(), before + 2)
    const changed = await s.call('GET', '/api/blueprints/view?name=wall')
    assert.deepEqual([changed.json.blocks, changed.json.version !== v.version], [4, true])
  })

  it('Viewing blueprints: over the number of cells that can be read at once it reads in several goes and says so; wider than 256 cells per side it gives a part first, saying which; not connected to the game, no such blueprint and a wrong name or range are stated truthfully', async (t) => {
    const s = await setup(t)
    await s.login()
    const RED = { id: 'minecraft:wool', meta: 14, name: 'Red Wool' }
    // 70×60×70 = 294000 cells, more than one read returns; 300×1×3 is wider than 256
    const TOWER = mockBlueprint('tower', { x: 70, y: 60, z: 70 }, [RED], (x, y, z) => (x === z && y % 2 === 0 ? 1 : 0))
    const ROAD = mockBlueprint('road', { x: 300, y: 1, z: 3 }, [RED], (x) => (x % 2 === 0 ? 1 : 0))
    s.game.handlers['blueprint.read'] = blueprintReadAnswer({ tower: TOWER, road: ROAD })
    const tower = await s.call('GET', '/api/blueprints/view?name=tower')
    assert.equal(tower.status, 200, tower.text)
    assert.deepEqual([tower.json.part, tower.json.cells, tower.json.reads, tower.json.kinds[0].count, tower.json.blocks], [false, 294000, 2, 2100, 2100])
    assert.deepEqual(s.game.callsOf('blueprint.read').slice(1).map((p) => [p.from, p.to]), [
      [{ x: 0, y: 0, z: 0 }, { x: 69, y: 52, z: 69 }],
      [{ x: 0, y: 53, z: 0 }, { x: 69, y: 59, z: 69 }],
    ])
    // The 3D data is the whole tower (put together from two reads)
    const model = await s.call('GET', `/api/blueprints/model?name=tower&v=${tower.json.version}&${new URLSearchParams(Object.entries(tower.json.box).map(([k, n]): [string, string] => [k, String(n)]))}`)
    assert.deepEqual([model.json.size, model.json.kinds[1].count], [{ x: 70, y: 60, z: 70 }, 2100])

    const road = await s.call('GET', '/api/blueprints/view?name=road')
    assert.deepEqual([road.status, road.json.part, road.json.box, road.json.kinds[0].count, road.json.blocks], [200, true, { x1: 0, x2: 255, y1: 0, y2: 0, z1: 0, z2: 2 }, 384, 450])
    const east = await s.call('GET', '/api/blueprints/view?name=road&x1=200')
    assert.deepEqual([east.json.box, east.json.kinds[0].count], [{ x1: 200, x2: 299, y1: 0, y2: 0, z1: 0, z2: 2 }, 150])
    assert.deepEqual(s.game.callsOf('blueprint.read').at(-1), { name: 'road', from: { x: 200, y: 0, z: 0 }, to: { x: 299, y: 0, z: 2 } })
    const tooWide = await s.call('GET', '/api/blueprints/view?name=road&x1=0&x2=299')
    assert.deepEqual([tooWide.status, tooWide.json.error.message], [400, 'At most 256 cells per side can be viewed at once; x 0 to 299 is 300 cells'])
    assert.equal((await s.call('GET', '/api/blueprints/view?name=road&x1=400')).status, 400)
    assert.equal((await s.call('GET', '/api/blueprints/view?name=road&x1=-1')).status, 400)

    // Large blueprints and very wide ones get no thumbnail in the list: the game isn't asked, and it says that only
    // "View" reads them
    const before = s.game.callsOf('blueprint.read').length
    for (const [name, t] of [['tower', '70×60×70-2100'], ['road', '300×1×3-450']]) {
      const res = await s.call('GET', `/api/blueprints/picture?name=${name}&plain=1&size=96&t=${encodeURIComponent(t)}`)
      assert.deepEqual([res.status, res.json.error.code], [400, 'too_large'], name)
      assert.match(res.json.error.message, /gets no thumbnail in the list: click "View" to read it/)
    }
    assert.equal(s.game.callsOf('blueprint.read').length, before)

    // No such blueprint: the body's words; a name with a path: 400; not connected to the game: 503, saying that it is
    // the game's side
    const missing = await s.call('GET', '/api/blueprints/view?name=nope')
    assert.deepEqual([missing.status, missing.json.error.code], [502, 'bad_request'])
    assert.match(missing.json.error.message, /there is no blueprint named "nope"/)
    assert.equal((await s.call('GET', '/api/blueprints/view?name=../x')).status, 400)
    s.game.connected = false
    for (const route of ['/api/blueprints/view?name=road', '/api/blueprints/picture?name=road&plain=1', '/api/blueprints/model?name=tower&v=other']) {
      const away = await s.call('GET', route)
      assert.deepEqual([away.status, away.json.error.code], [503, 'disconnected'], route)
      assert.match(away.json.error.message, /^The game side did not do it: bridge is not connected to the game server/)
    }
  })

  it('Multiblock structures: machines are found by name, and the materials, description and data for the 3D preview of a tier are all given; without this data it says so truthfully', async (t) => {
    const dir = tmpDir()
    t.onTestFinished(dir.cleanup)
    writeStructureFixture(dir.dir)
    const s = await setup(t, {}, { structures: StructureBook.load(dir.dir)!.book })
    await s.login()
    const all = await s.call('GET', '/api/structures')
    assert.deepEqual([all.json.available, all.json.total, all.json.machines[0]], [true, 4, { ...S.centrifuge, name: '大型蒸汽离心机', tiers: [1, 2] }])
    assert.deepEqual((await s.call('GET', `/api/structures?q=${encodeURIComponent('高炉')}`)).json.machines.map((m: { name: string; tiers: number[] }) => [m.name, m.tiers.length]), [['工业高炉', 6]])
    // Tier 2 of the small centrifuge: 3×2×3, 15 Solid Steel Machine Casings, 1 steel gearbox, 1 controller; the cells
    // are written as in a draft's preview
    const model = await s.call('GET', `/api/structures/model?id=${encodeURIComponent(S.centrifuge.id)}&meta=${S.centrifuge.meta}&tier=2`)
    assert.equal(model.status, 200, model.text)
    assert.deepEqual([model.json.name, model.json.tier, model.json.tiers, model.json.size, model.json.controller], ['大型蒸汽离心机', 2, [1, 2], { x: 3, y: 2, z: 3 }, [1, 0, 2]])
    assert.deepEqual(model.json.blocks.map((b: { name: string; n: number }) => [b.name, b.n]), [['脱氧钢机械方块', 15], ['钢齿轮箱机械方块', 1], ['大型蒸汽离心机', 1]])
    assert.deepEqual(model.json.runs, [1, 4, 2, 1, 1, 2, 3, 1, 1, 5, 0, 1, 1, 4])
    assert.deepEqual(model.json.kinds.slice(1).map((k: { key: string; count: number }) => [k.key, k.count]), [['gregtech:gt.blockcasings2', 15], ['gregtech:gt.blockcasings2/3', 1], ['gregtech:gt.blockmachines/31080', 1]])
    assert.equal(model.json.structureInfo[2], '控制器: 底层，正面中央')
    // Without a tier it is the lowest; a tier or machine that doesn't exist is 404
    assert.equal((await s.call('GET', `/api/structures/model?id=${encodeURIComponent(S.centrifuge.id)}&meta=${S.centrifuge.meta}`)).json.tier, 1)
    assert.equal((await s.call('GET', `/api/structures/model?id=${encodeURIComponent(S.centrifuge.id)}&meta=${S.centrifuge.meta}&tier=9`)).status, 404)
    assert.equal((await s.call('GET', '/api/structures/model?id=minecraft:stone&meta=0')).status, 404)
    // The brain doesn't have this data
    const bare = await setup(t)
    await bare.login()
    assert.deepEqual((await bare.call('GET', '/api/structures')).json, { available: false, total: 0, machines: [] })
  })

  it('Tooltips of items (read-only): asks for a batch of items at once and gets those that have one; the three screens each have their own; lines that are only hints of the interface are left out; without this data it says so truthfully', async (t) => {
    const tooltips = new TooltipTable([
      { id: 'gregtech:gt.blockmachines', meta: 221, tip: ['机器类型: 卷板机', '电压输入：32 (LV)'] },
      { id: 'gregtech:gt.blockmachines', meta: 31080, tip: ['长按 [G] 打开指南', '机器类型: 离心机'], shift: ['长按 [G] 打开指南', '大小: 5x5x5 (LxWxH)'] },
      { id: 'Thaumcraft:WandCap', meta: 0, tip: ['按住CTRL以显示神秘时代法杖信息'], ctrl: ['魔力减免：-10%'] },
      { id: 'Ztones:tile.auroraBlock', meta: 0, tip: ['Alt/Ctrl+Scroll to', 'Cycle Between Blocks'] },
    ])
    const s = await setup(t, {}, { tooltips })
    await s.login()
    // Without a meta it is 0; those without a tooltip (stone) and those with nothing left once GUI hints are removed
    // (the aurora block) aren't in the answer
    const q = ['gregtech:gt.blockmachines/221', 'gregtech:gt.blockmachines/31080', 'Thaumcraft:WandCap', 'Ztones:tile.auroraBlock/0', 'minecraft:stone/0'].join(',')
    assert.deepEqual((await s.call('GET', `/api/items/tooltips?q=${encodeURIComponent(q)}`)).json, {
      available: true,
      tooltips: {
        'gregtech:gt.blockmachines/221': { tip: ['机器类型: 卷板机', '电压输入：32 (LV)'] },
        'gregtech:gt.blockmachines/31080': { tip: ['机器类型: 离心机'], shift: ['大小: 5x5x5 (LxWxH)'] },
        'Thaumcraft:WandCap/0': { tip: ['按住CTRL以显示神秘时代法杖信息'], ctrl: ['魔力减免：-10%'] },
      },
    })
    assert.deepEqual((await s.call('GET', '/api/items/tooltips')).json, { available: true, tooltips: {} })
    // The brain doesn't have this data
    const bare = await setup(t)
    await bare.login()
    assert.deepEqual((await bare.call('GET', '/api/items/tooltips?q=minecraft:stone/0')).json, { available: false, tooltips: {} })
  })

  it.skipIf(pythonMissing())('The in-game guide in Chinese (read-only): which books there are, the pages of a book (with the parent, so the front end builds a tree), finding by words and reading a page, given as text; without this data it says so truthfully', async (t) => {
    setFallbackLanguage('zho')
    t.onTestFinished(() => setFallbackLanguage('eng'))
    const dir = tmpDir()
    t.onTestFinished(dir.cleanup)
    const packdata = loadPackData(buildGuidePackdata(dir.dir))
    t.onTestFinished(() => packdata.recipes?.close())
    const s = await setup(t, {}, { guide: packdata.guide! })
    await s.login()
    const books = await s.call('GET', '/api/guide')
    assert.deepEqual(books.json, {
      available: true,
      pages: 7,
      books: [
        { book: 'changelog', title: '2.9 新内容', pages: 1, englishOnly: 0 },
        { book: 'gregtech', title: 'GT 新视野', pages: 6, englishOnly: 1 },
      ],
    })
    const list = (await s.call('GET', '/api/guide?book=gregtech')).json
    assert.deepEqual([list.book, list.list.length], ['gregtech', 6])
    assert.deepEqual(list.list.slice(0, 2), [
      { path: 'gregtech:index.md', book: 'gregtech', title: 'GT 新视野', lang: 'zh_cn', english: true },
      { path: 'gregtech:power/cable.md', book: 'gregtech', title: '导线与线缆', lang: 'zh_cn', english: true, parent: 'gregtech:index.md' },
    ])
    assert.deepEqual(list.list.at(-1), { path: 'gregtech:multiblocks/vacuum_freezer.md', book: 'gregtech', title: 'Vacuum Freezer', lang: 'en_us', parent: 'gregtech:multiblocks/multiblocks_index.md' })
    assert.equal((await s.call('GET', '/api/guide?book=nope')).status, 404)

    const found = (await s.call('GET', `/api/guide/search?q=${encodeURIComponent('防冻')}`)).json
    assert.deepEqual([found.q, found.matched, found.hits[0].path, found.hits[0].title, found.hits[0].score], ['防冻', 1, 'gregtech:multiblocks/hv/vacuum_freezer.md', '真空冷冻机', 1])
    assert.match(found.hits[0].snippet, /防冻机械方块 \[gregtech:gt\.blockcasings2\/1\]/)
    assert.equal((await s.call('GET', '/api/guide/search')).status, 400)

    const page = (await s.call('GET', `/api/guide/page?path=${encodeURIComponent('gregtech:power/cable.md')}`)).json
    assert.deepEqual(page, {
      path: 'gregtech:power/cable.md',
      book: 'gregtech',
      title: '导线与线缆',
      lang: 'zh_cn',
      english: true,
      parent: 'gregtech:index.md',
      items: [],
      children: [],
      sections: [
        { level: 1, title: '导线与线缆', offset: 0 },
        { level: 2, title: '线损', offset: 73 },
      ],
      text: '# 导线与线缆\n\n电流越大，线损越大：$P = U \\times I$。按 [key binding key.gt.wire] 看导线的参数。\n\n## 线损\n\n每一格导线都会损耗电压。',
    })
    const english = (await s.call('GET', `/api/guide/page?path=${encodeURIComponent('gregtech:power/cable.md')}&english=1`)).json
    assert.deepEqual([english.title, english.lang, english.text], ['Wires and Cables', 'en_us', '# Wires and Cables\n\nCables lose power over distance.'])
    // Item names are those the model sees; the items the page is about and the pages below it are given too
    const index = (await s.call('GET', `/api/guide/page?path=${encodeURIComponent('gregtech:multiblocks/multiblocks_index.md')}`)).json
    assert.deepEqual(index.children.map((c: { title: string }) => c.title), ['工业高炉', '真空冷冻机', 'Vacuum Freezer'])
    const freezer = (await s.call('GET', `/api/guide/page?path=${encodeURIComponent('gregtech:multiblocks/hv/vacuum_freezer.md')}`)).json
    assert.deepEqual([freezer.items, freezer.author, freezer.date], [[{ id: 'gregtech:gt.blockmachines', meta: 1002 }], 'Skorched', '2026-05-27'])
    assert.ok(freezer.text.includes('[3D scene shown here in the game: the structure of 真空冷冻机 [gregtech:gt.blockmachines/1002], tier 2]'))
    assert.equal((await s.call('GET', '/api/guide/page?path=gregtech:nope.md')).status, 404)

    // The brain doesn't have this data
    const bare = await setup(t)
    await bare.login()
    assert.deepEqual((await bare.call('GET', '/api/guide')).json, { available: false, books: [] })
    assert.deepEqual([(await bare.call('GET', '/api/guide/search?q=x')).status, (await bare.call('GET', '/api/guide/page?path=gregtech:index.md')).status], [404, 404])
  })

  it('Data for the 3D preview: drafts and sketches in the conversation log both give "what each cell is and how each block is drawn"; with a texture atlas it points to the cell in it, and the atlas picture can be fetched too', async (t) => {
    // An atlas with only two cells: cell 0 is the texture of red wool
    const dir = tmpDir()
    t.onTestFinished(dir.cleanup)
    const atlasFile = path.join(dir.dir, 'atlas.png')
    const atlasPng = encodePng({ width: 2, height: 1, rgba: Buffer.from([200, 0, 0, 255, 0, 0, 200, 255]) })
    fs.writeFileSync(atlasFile, atlasPng)
    const s = await setup(t, {}, { textures: { file: atlasFile, tile: 1, columns: 2, rows: 1, tiles: new Map([['wool_colored_red', 0]]), version: '2026-01-01T00:00:00Z' } })
    await s.login()
    const made = await s.design.run("const b = blueprint(2, 1, 2)\nb.set(0, 0, 0, 'minecraft:wool/14').set(1, 0, 1, 'chisel:marble/3')\nb.save('sample')")
    assert.equal(made.outcome.status, 'ok')

    const model = await s.call('GET', `/api/drafts/model?name=${encodeURIComponent('sample')}`)
    assert.equal(model.status, 200, model.text)
    assert.deepEqual([model.json.name, model.json.size, model.json.origin], ['sample', { x: 2, y: 1, z: 2 }, { x: 0, y: 0, z: 0 }])
    // Cells with x fastest, then z: (0,0,0) is kind 1, the two in the middle are empty, (1,0,1) is kind 2
    assert.deepEqual(model.json.runs, [1, 1, 0, 2, 2, 1])
    assert.equal(model.json.kinds[0], null)
    // Red wool has no texture name in the built-in color table and so only a color; marble isn't known, and its color
    // is a made-up one
    assert.deepEqual(model.json.kinds[1], { key: 'minecraft:wool/14', name: 'Red Wool', count: 1, side: [151, 52, 49], top: [151, 52, 49], alpha: 1, shape: 'full', known: true })
    assert.deepEqual([model.json.kinds[2].key, model.json.kinds[2].known, model.json.kinds[2].tex], ['chisel:marble/3', false, undefined])
    assert.deepEqual(model.json.atlas, { url: '/api/textures/atlas.png?v=2026-01-01T00%3A00%3A00Z', tile: 1, columns: 2, rows: 1 })
    assert.equal((await s.call('GET', '/api/drafts/model?name=nope')).status, 404)

    // The atlas image: given as it is, and the browser can keep it forever (the version is in the address)
    const atlas = await fetch(`${s.origin}${model.json.atlas.url}`, { headers: { cookie: s.cookie() } })
    assert.deepEqual([atlas.status, atlas.headers.get('content-type')], [200, 'image/png'])
    assert.match(atlas.headers.get('cache-control') ?? '', /immutable/)
    assert.deepEqual(Buffer.from(await atlas.arrayBuffer()), atlasPng)

    // A rough picture in the conversation log: the box it was drawn from is stored with it (in the form of
    // world.blocks) and fetched by id
    const blocks = { x: -3, y: 64, z: 7, sx: 2, sy: 1, sz: 1, palette: [{ id: 'minecraft:air', meta: 0 }, { id: 'minecraft:stained_glass', meta: 14 }, { id: '@Alu', meta: 0 }], runs: [1, 1, 2, 1] }
    const withScene = s.pictures.save(atlasPng, blocks)
    const world = await s.call('GET', `/api/pictures/model?id=${withScene}`)
    assert.equal(world.status, 200, world.text)
    assert.deepEqual([world.json.size, world.json.origin, world.json.runs], [{ x: 2, y: 1, z: 1 }, { x: -3, y: 64, z: 7 }, [1, 1, 2, 1]])
    // Stained glass has the wool's color and is translucent; position markers are flagged
    assert.deepEqual([world.json.kinds[1].key, world.json.kinds[1].side, world.json.kinds[1].alpha < 1], ['minecraft:stained_glass/14', [151, 52, 49], true])
    assert.deepEqual([world.json.kinds[2].key, world.json.kinds[2].marker, world.json.kinds[2].name], ['@Alu', true, undefined])
    // A picture without a box (an image uploaded by the owner), an id that doesn't exist, a box that was stored
    // broken: 404
    const plain = s.pictures.save(atlasPng)
    const broken = s.pictures.save(atlasPng, { sx: 2, sy: 1, sz: 1, x: 0, y: 0, z: 0, palette: [{ id: 'minecraft:air' }], runs: [0, 1] })
    for (const id of [plain, 'nope', broken]) assert.equal((await s.call('GET', `/api/pictures/model?id=${id}`)).status, 404, id)
  })

  it('Without a texture atlas: the data for the 3D preview has no atlas, and its picture is a 404 (the panel draws with colors)', async (t) => {
    const s = await setup(t)
    await s.login()
    await s.design.run("const b = blueprint(1, 1, 1)\nb.set(0, 0, 0, 'minecraft:wool/14')\nb.save('dot')")
    const model = await s.call('GET', '/api/drafts/model?name=dot')
    assert.deepEqual([model.status, model.json.atlas, model.json.kinds[1].tex], [200, undefined, undefined])
    assert.equal((await s.call('GET', '/api/textures/atlas.png')).status, 404)
  })

  it('Pictures in the conversation log: those that came with tool results can be fetched by number; cleaned up ones and wrong numbers are a 404', async (t) => {
    const s = await setup(t)
    await s.login()
    const png = encodePng({ width: 1, height: 1, rgba: Buffer.from([1, 2, 3, 255]) })
    const id = s.pictures.save(png)
    s.log.add({ kind: 'tool_result', who: 'view_area', text: 'Picture of x 0..3', pictures: [id] })
    // The log entry has the id, which the panel uses to fetch the image
    const entry = (await s.call('GET', '/api/log')).json.entries.at(-1)
    assert.deepEqual(entry.pictures, [id])
    const res = await fetch(`${s.origin}/api/pictures/file?id=${id}`, { headers: { cookie: s.cookie() } })
    assert.deepEqual([res.status, res.headers.get('content-type')], [200, 'image/png'])
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), png)
    for (const bad of ['nope', '', '../config.json', `${id}x`]) {
      assert.equal((await s.call('GET', `/api/pictures/file?id=${encodeURIComponent(bad)}`)).status, 404, bad)
    }
  })

  it('first-person JPEG observations are served as authenticated JPEG, including legacy mislabeled files', async (t) => {
    const s = await setup(t)
    await s.login()
    const jpg = fs.readFileSync(new URL('./fixtures/vision-format.jpg', import.meta.url))
    const id = s.pictures.save(jpg, undefined, 'image/jpeg')
    for (const legacy of [false, true]) {
      if (legacy) fs.renameSync(path.join(s.pictures.dir, `${id}.jpg`), path.join(s.pictures.dir, `${id}.png`))
      const res = await fetch(`${s.origin}/api/pictures/file?id=${id}`, { headers: { cookie: s.cookie() } })
      assert.equal(res.status, 200)
      assert.equal(res.headers.get('content-type'), 'image/jpeg')
      assert.deepEqual(Buffer.from(await res.arrayBuffer()), jpg)
    }
    assert.equal((await fetch(`${s.origin}/api/pictures/file?id=${id}`)).status, 401)
  })

  it("Images on the schematics page: uploads the PNG the browser scaled down, lists it, shows it on the page, its programs can read it, and it can be deleted; what isn't a PNG, is too large or has a path in its name can't be stored", async (t) => {
    const s = await setup(t)
    await s.login()
    const pixels = Buffer.from([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 0, 0, 0, 0])
    const file = encodePng({ width: 2, height: 2, rgba: pixels })
    const uploaded = await s.call('POST', '/api/images', { name: 'flag', data: file.toString('base64') })
    assert.equal(uploaded.status, 200, uploaded.text)
    assert.deepEqual([uploaded.json.saved.name, uploaded.json.saved.width, uploaded.json.saved.height], ['flag', 2, 2])
    assert.deepEqual(uploaded.json.images.map((i: { name: string; width: number; height: number }) => [i.name, i.width, i.height]), [['flag', 2, 2]])
    assert.deepEqual([uploaded.json.maxSide, uploaded.json.max], [256, 30])

    // An <img> on the page gets the original; without being logged in it can't be had
    const shown = await fetch(`${s.origin}/api/images/file?name=${encodeURIComponent('flag')}`, { headers: { cookie: s.cookie() } })
    assert.equal(shown.status, 200)
    assert.equal(shown.headers.get('content-type'), 'image/png')
    assert.ok(Buffer.from(await shown.arrayBuffer()).equals(file))
    assert.equal((await fetch(`${s.origin}/api/images/file?name=${encodeURIComponent('flag')}`)).status, 401)
    // A program it writes reads exactly these pixels
    const read = await s.design.run("const img = image('flag')\nreturn [img.pixel(0, 0), img.pixel(1, 0), img.pixel(0, 1), img.pixel(1, 1)]")
    assert.equal(read.outcome.status === 'ok' && read.outcome.value, '[[255,0,0,255],[0,255,0,255],[0,0,255,255],[0,0,0,0]]')

    const jpeg = await s.call('POST', '/api/images', { name: 'photo', data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]).toString('base64') })
    assert.deepEqual([jpeg.status, jpeg.json.error.message], [400, 'This is not a PNG file'])
    const wide = await s.call('POST', '/api/images', { name: 'wide', data: encodePng({ width: 300, height: 2, rgba: Buffer.alloc(300 * 2 * 4) }).toString('base64') })
    assert.deepEqual([wide.status, wide.json.error.message], [400, 'This image is 300×2; each side can be at most 256 pixels'])
    assert.equal((await s.call('POST', '/api/images', { name: '../config', data: file.toString('base64') })).status, 400)
    assert.equal((await s.call('POST', '/api/images', { name: 'a/b', data: file.toString('base64') })).status, 400)
    assert.deepEqual(fs.readdirSync(path.join(s.tmp.dir, 'images')).sort(), ['flag.png', 'flag.rgba'])
    assert.equal((await s.call('GET', '/api/images/file?name=..%2Fconfig.json')).status, 404)

    const removed = await s.call('DELETE', '/api/images', { name: 'flag' })
    assert.deepEqual([removed.json.removed, removed.json.images], [true, []])
    assert.deepEqual(fs.readdirSync(path.join(s.tmp.dir, 'images')), [])
  })

  it("Schematics page: a file of exactly 2 MiB can be uploaded; for larger ones, names with a path and anything not sent from the panel's page, nothing reaches the game", async (t) => {
    const s = await setup(t)
    await s.login()
    s.game.handlers['blueprint.list'] = () => ({ blueprints: [], folder: 'config/aiplayer/schematics' })
    s.game.handlers['blueprint.put'] = (p) => ({ name: p.name, size: { x: 1, y: 1, z: 1 }, blocks: 1 })
    const MiB = 1024 * 1024

    const largest = Buffer.alloc(2 * MiB, 7).toString('base64')
    const ok = await s.call('POST', '/api/blueprints', { name: 'big', data: largest })
    assert.equal(ok.status, 200, ok.text)
    assert.equal(Buffer.from(String(s.game.callsOf('blueprint.put')[0]!.data), 'base64').length, 2 * MiB)

    const tooBig = await s.call('POST', '/api/blueprints', { name: 'bigger', data: Buffer.alloc(2 * MiB + 1, 7).toString('base64') })
    assert.equal(tooBig.status, 413)
    assert.match(tooBig.json.error.message, /at most 2 MiB/)
    for (const name of ['../outside', 'folder/plan', '.hidden', 'a\\b', '']) {
      assert.equal((await s.call('POST', '/api/blueprints', { name, data: 'AAAA' })).status, 400, name)
      assert.equal((await s.call('DELETE', '/api/blueprints', { name })).status, 400, name)
    }
    assert.equal((await s.call('POST', '/api/blueprints', { name: 'x', data: 'not base64!' })).status, 400)
    assert.equal((await s.call('POST', '/api/blueprints', { name: 'x', data: 'AAAA' }, { origin: 'https://evil.example' })).status, 403)
    assert.equal((await s.call('DELETE', '/api/blueprints', { name: 'big' }, { origin: 'https://evil.example' })).status, 403)
    assert.equal(s.game.callsOf('blueprint.put').length, 1)
    assert.equal(s.game.callsOf('blueprint.remove').length, 0)
  })

  it("Schematics page: when the game says that a file isn't a usable blueprint, the reason it gives is shown as it is", async (t) => {
    const s = await setup(t)
    await s.login()
    s.game.handlers['blueprint.put'] = () => {
      throw new BridgeError('bad_request', 'the file does not say which blocks its numbers stand for; save it with Schematica')
    }
    const res = await s.call('POST', '/api/blueprints', { name: 'worldedit-export', data: 'AAAA' })
    assert.equal(res.status, 400)
    assert.match(res.json.error.message, /the file does not say which blocks its numbers stand for; save it with Schematica/)
    // Not connected to the game: a readable error, as with other operations
    s.game.connected = false
    assert.equal((await s.call('GET', '/api/blueprints')).status, 503)
  })

  it("Feedback book page: lists what it noted (newest first, filtered by kind and status); opens the details; marks as read and as handled; the number in the navigation is how many weren't read yet; exports it all as a file", async (t) => {
    const s = await setup(t)
    await s.login()
    const context = {
      bot: 'Alu',
      brainVersion: '0.1.0',
      modVersion: '0.3.1',
      turn: 12,
      instruction: '[12:00:00] Steve says: Alu give me the Fortune book',
      recentTools: [{ tool: 'list_containers', input: '{"radius":8}', result: '1 container: chest at (3,64,5): 2× minecraft:enchanted_book' }],
      tasks: [{ id: 't4', type: 'withdraw', state: 'done' }],
    }
    const book = { title: 'Cannot see which enchantment an enchanted book in a chest has', category: 'missing_tool', goal: 'Give the owner the Fortune book', problem: 'list_containers only gives the id' } as const
    const path2 = { title: 'Cannot walk up to the Nether portal', category: 'cannot_do', goal: 'Go to the Nether', problem: 'goto is always unreachable', wish: 'Being able to go through portals' } as const
    assert.deepEqual((await s.call('GET', '/api/feedback')).json, { reports: [], more: 0, total: 0, unread: 0 })
    s.feedback.submit(book, context)
    s.clock.now += 60_000
    s.feedback.submit(path2, context)
    s.clock.now += 60_000
    // The first problem appeared once more: still the same entry, its count one higher, at the very top
    s.feedback.submit(book, context)

    // The number in the navigation comes with the overview
    assert.deepEqual((await s.call('GET', '/api/overview')).json.feedback, { unread: 2 })
    const listed = await s.call('GET', '/api/feedback')
    assert.deepEqual([listed.json.total, listed.json.unread, listed.json.more], [2, 2, 0])
    assert.deepEqual(
      listed.json.reports.map((r: Record<string, unknown>) => [r.id, r.title, r.category, r.count, r.status]),
      [
        ['f1', book.title, 'missing_tool', 2, 'new'],
        ['f2', path2.title, 'cannot_do', 1, 'new'],
      ],
    )
    // The list doesn't include the attached context; opening an entry does
    assert.equal(listed.json.reports[0].context, undefined)
    assert.deepEqual((await s.call('GET', '/api/feedback?category=cannot_do')).json.reports.map((r: { id: string }) => r.id), ['f2'])

    const opened = await s.call('GET', '/api/feedback/view?id=f2')
    assert.deepEqual([opened.json.goal, opened.json.problem, opened.json.wish, opened.json.context], [path2.goal, path2.problem, path2.wish, context])
    assert.equal((await s.call('GET', '/api/feedback/view?id=f99')).status, 404)

    // Seen: the number in the navigation goes down by one, but it still counts as not handled
    const seen = await s.call('POST', '/api/feedback/status', { id: 'f2', status: 'seen' })
    assert.deepEqual([seen.json.report.status, seen.json.unread], ['seen', 1])
    assert.deepEqual((await s.call('GET', '/api/overview')).json.feedback, { unread: 1 })
    assert.deepEqual((await s.call('GET', '/api/feedback?status=new')).json.reports.map((r: { id: string }) => r.id), ['f1'])
    assert.deepEqual((await s.call('GET', '/api/feedback?status=open')).json.reports.map((r: { id: string }) => r.id), ['f1', 'f2'])
    // Handled: leaves "not handled yet"
    const handled = await s.call('POST', '/api/feedback/status', { id: 'f2', status: 'handled' })
    assert.equal(handled.json.report.status, 'handled')
    assert.deepEqual((await s.call('GET', '/api/feedback?status=open')).json.reports.map((r: { id: string }) => r.id), ['f1'])
    assert.deepEqual((await s.call('GET', '/api/feedback?status=handled')).json.reports.map((r: { id: string }) => r.id), ['f2'])
    assert.equal((await s.call('POST', '/api/feedback/status', { id: 'f2', status: 'fixed' })).status, 400)
    assert.equal((await s.call('POST', '/api/feedback/status', { id: 'f99', status: 'seen' })).status, 404)
    assert.equal((await s.call('POST', '/api/feedback/status', { id: 'f1', status: 'handled' }, { origin: 'https://evil.example' })).status, 403)

    // Export: a JSON file with every filtered entry and its context
    const exported = await fetch(`${s.origin}/api/feedback/export?status=open`, { headers: { cookie: s.cookie() } })
    assert.equal(exported.status, 200)
    assert.match(exported.headers.get('content-disposition') ?? '', /^attachment; filename="aiplayer-feedback-\d{8}-\d{4}\.json"$/)
    const file = JSON.parse(await exported.text())
    assert.deepEqual([file.bot, file.filter, file.count], ['Alu', { status: 'open' }, 1])
    assert.deepEqual([file.reports[0].id, file.reports[0].count, file.reports[0].title, file.reports[0].context], ['f1', 2, book.title, context])
    const everything = JSON.parse(await (await fetch(`${s.origin}/api/feedback/export`, { headers: { cookie: s.cookie() } })).text())
    assert.deepEqual(everything.reports.map((r: { id: string }) => r.id), ['f1', 'f2'])
  })

  it('Settings page: the bridge port and the path of the token file are stored in the configuration; an invalid port is refused', async (t) => {
    const s = await setup(t)
    await s.login()
    const before = (await s.call('GET', '/api/settings')).json
    // By default as in a production deployment: port 25590, and the token file has no default
    assert.deepEqual(before.bridge, { port: 25590, tokenFile: '' })
    assert.equal(before.effective.configured, false)
    assert.equal(before.effective.host, '127.0.0.1')

    const saved = await s.call('PUT', '/api/settings/bridge', { port: 25591, tokenFile: ' /srv/gtnh/config/aiplayer/bridge-token.txt ' })
    assert.equal(saved.status, 200)
    assert.deepEqual(saved.json.bridge, { port: 25591, tokenFile: '/srv/gtnh/config/aiplayer/bridge-token.txt' })
    assert.equal(saved.json.effective.configured, true)
    assert.equal(s.config.bridgeSettings().port, 25591)
    assert.equal(s.config.bridgeSettings().tokenFile, '/srv/gtnh/config/aiplayer/bridge-token.txt')

    for (const port of [0, 70000, 'abc', 25591.5]) {
      assert.equal((await s.call('PUT', '/api/settings/bridge', { port, tokenFile: '' })).status, 400, String(port))
    }
    assert.equal(s.config.get().bridge.port, 25591)
    // The host can't be changed on the panel (and trying has no effect)
    await s.call('PUT', '/api/settings/bridge', { port: 25591, tokenFile: '', host: 'attacker.example' })
    assert.equal(s.config.get().bridge.host, '127.0.0.1')
  })

  it('Settings page: settings covered by environment variables are marked, showing the value really in use', async (t) => {
    const s = await setup(t, { AIPLAYER_BRIDGE_PORT: '25591', AIPLAYER_BRIDGE_TOKEN_FILE: '../testserver/config/aiplayer/bridge-token.txt' })
    await s.login()
    const got = (await s.call('GET', '/api/settings')).json
    assert.deepEqual(got.bridge, { port: 25590, tokenFile: '' })
    assert.equal(got.effective.port, 25591)
    assert.equal(got.effective.tokenFile, '../testserver/config/aiplayer/bridge-token.txt')
    assert.equal(got.overridden.bridgePort, true)
    assert.equal(got.overridden.bridgeTokenFile, true)
    assert.equal(got.overridden.bridgeToken, false)
  })

  it('Settings page: changing the panel password needs the right current one first; afterwards old logins stop working, this browser goes on, and the new password logs in', async (t) => {
    const s = await setup(t)
    const oldPassword = s.config.get().panel.password
    const oldCookie = (await s.login()).headers.getSetCookie()[0]!.split(';')[0]!

    const wrong = await s.call('PUT', '/api/settings/password', { current: 'not-it', next: 'a-brand-new-password' })
    assert.equal(wrong.status, 403)
    const short = await s.call('PUT', '/api/settings/password', { current: oldPassword, next: 'short' })
    assert.equal(short.status, 400)
    assert.equal(s.config.get().panel.password, oldPassword)

    const changed = await s.call('PUT', '/api/settings/password', { current: oldPassword, next: 'a-brand-new-password' })
    assert.equal(changed.status, 200)
    assert.equal(s.config.get().panel.password, 'a-brand-new-password')
    const newCookie = changed.headers.getSetCookie()[0]!.split(';')[0]!
    assert.notEqual(newCookie, oldCookie)

    // Old sessions become invalid
    assert.equal((await s.call('GET', '/api/overview')).status, 401)
    // The new session given in the response works
    s.setCookie(newCookie)
    assert.equal((await s.call('GET', '/api/overview')).status, 200)
    // The old password can't log in, the new one can
    assert.equal((await s.call('POST', '/api/login', { password: oldPassword })).status, 401)
    assert.equal((await s.call('POST', '/api/login', { password: 'a-brand-new-password' })).status, 200)
    // The password appears in no response
    assert.equal(changed.text.includes('a-brand-new-password'), false)
  })

  it("The overview sums up connections, bot, tasks, current model and today's usage", async (t) => {
    const s = await setup(t)
    await s.login()
    await s.call('POST', '/api/providers', PROVIDER)
    const o = (await s.call('GET', '/api/overview')).json
    assert.equal(o.bridge.state, 'connected')
    assert.equal(o.bot.name, 'Alu')
    assert.equal(o.bot.status.online, true)
    assert.deepEqual(o.tasks, { active: null, queue: [], recent: [] })
    // Which model of which provider is in use, and all models that can be switched to (for the switch in the page
    // header)
    assert.deepEqual(o.provider, { id: o.provider.id, label: 'Main', kind: 'openai-chat', baseUrl: 'https://api.example.com/v1', model: 'gpt-x', modelId: o.provider.modelId, modelLabel: 'gpt-x' })
    assert.deepEqual(o.models, [{ providerId: o.provider.id, providerLabel: 'Main', modelId: o.provider.modelId, label: 'gpt-x' }])
    assert.deepEqual(o.usage, { today: { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, dailyTokenLimit: 0 })
    assert.equal(o.agent.busy, false)
  })
})

describe('panel: data of the "now" page (it in the game)', () => {
  /** An item table with two items and an icon atlas: dirt is icon number 1; steel ingots aren't in the atlas. */
  function fixtureIcons(t: { onTestFinished(fn: () => void): void }): { icons: ItemIcons; dir: string } {
    const dir = tmpDir()
    t.onTestFinished(dir.cleanup)
    const items = '{"id":"minecraft:stone","meta":0,"name":"石头"}\n{"id":"minecraft:dirt","meta":0,"name":"泥土"}\n'
    fs.mkdirSync(path.join(dir.dir, 'icons'))
    fs.writeFileSync(path.join(dir.dir, 'icons', 'icons-000.png'), 'not really a png')
    const icons = parseItemIcons({ format: 1, generatedAt: 'v1', cell: 32, columns: 64, rows: 64, count: 2, files: ['icons-000.png'] }, path.join(dir.dir, 'icons'), itemLines(items))
    return { icons, dir: dir.dir }
  }

  it('What it carries: for each slot what it is, how many and the durability, with the names of the local item table (the English name from the body is kept for reference), the armor, the back slot and the one in hand', async (t) => {
    const s = await setup(t)
    await s.login()
    useLocalNames(new ItemTable([{ id: 'minecraft:dirt', meta: 0, name: '泥土', en: 'Dirt' }]))
    t.onTestFinished(() => useLocalNames(undefined))
    s.game.handlers['bot.status'] = () => ({
      name: 'Alu', online: true, dim: 0, pos: { x: 10.5, y: 64, z: -3.5 }, block: { x: 10, y: 64, z: -4 }, yaw: 90, pitch: 0, onGround: true, inWater: false,
      health: 17, maxHealth: 20, food: 15, xpLevel: 7, heldSlot: 1, freeSlots: 34, settings: { invulnerable: true, hunger: false },
      inventory: [
        { slot: 1, id: 'TConstruct:pickaxe', meta: 0, count: 1, name: 'Steel Pickaxe', durability: 0.83 },
        { slot: 9, id: 'minecraft:dirt', meta: 0, count: 64, name: 'Dirt' },
      ],
      armor: [null, null, null, { id: 'minecraft:iron_helmet', meta: 0, count: 1, name: 'Iron Helmet', durability: 0.5 }],
      worn: [{ slot: 'back', id: 'adventurebackpack:copterPack', meta: 0, count: 1, name: 'Copter Pack', tanks: [{ fluid: 'fuel', name: 'Fuel', amount: 15806, capacity: 16000 }], data: { wearableData: { status: 2 } } }],
    })
    const live = (await s.call('GET', '/api/live')).json
    assert.deepEqual([live.connected, live.online, live.name, live.health, live.maxHealth, live.food, live.xpLevel, live.heldSlot, live.freeSlots, live.yaw], [true, true, 'Alu', 17, 20, 15, 7, 1, 34, 90])
    assert.deepEqual(live.block, { x: 10, y: 64, z: -4 })
    assert.deepEqual(live.settings, { invulnerable: true, hunger: false })
    const bySlot = Object.fromEntries(live.inventory.map((x: { slot: number; item: unknown }) => [x.slot, x.item]))
    // In the item table: the display name, with the English name kept
    assert.deepEqual([bySlot[9].name, bySlot[9].en, bySlot[9].count, bySlot[9].id, bySlot[9].meta], ['Dirt', undefined, 64, 'minecraft:dirt', 0])
    // Not in the item table: the body's name
    assert.deepEqual([bySlot[1].name, bySlot[1].en, bySlot[1].durability], ['Steel Pickaxe', undefined, 0.83])
    // The four armor slots in the body's order (3 is the helmet)
    assert.deepEqual(live.armor.map((a: { name: string } | null) => a?.name ?? null), [null, null, null, 'Iron Helmet'])
    // The slot on the back (of the Adventure Backpack mod): which slot, what it is, how much is in the tank
    assert.deepEqual(live.worn.map((w: { slot: string; item: { id: string; name: string }; tanks: { amount: number }[] }) => [w.slot, w.item.id, w.item.name, w.tanks[0]!.amount]), [['back', 'adventurebackpack:copterPack', 'Copter Pack', 15806]])
  })

  it('How icons are drawn: what the atlas has points to its number; without an atlas, blocks use their texture or color and other things a color set by the id (marked as not the real one)', async (t) => {
    const { icons } = fixtureIcons(t)
    const atlas = tmpDir()
    t.onTestFinished(atlas.cleanup)
    const s = await setup(t, {}, { icons, textures: { file: path.join(atlas.dir, 'atlas.png'), tile: 16, columns: 4, rows: 1, tiles: new Map([['grass_top', 2]]), version: 't1' } })
    await s.login()
    s.game.handlers['bot.status'] = () => ({
      name: 'Alu', online: true, dim: 0, pos: { x: 0.5, y: 64, z: 0.5 }, block: { x: 0, y: 64, z: 0 },
      inventory: [
        { slot: 0, id: 'minecraft:dirt', meta: 0, count: 1, name: 'Dirt' },
        { slot: 1, id: 'minecraft:grass', meta: 0, count: 1, name: 'Grass Block' },
        { slot: 2, id: 'minecraft:wool', meta: 14, count: 1, name: 'Red Wool' },
        { slot: 3, id: 'gregtech:gt.metaitem.01', meta: 11305, count: 1, name: 'Steel Ingot' },
      ],
    })
    const live = (await s.call('GET', '/api/live')).json
    const look = Object.fromEntries(live.inventory.map((x: { slot: number; item: { look: unknown } }) => [x.slot, x.item.look]))
    assert.deepEqual(look[0], { icon: 1 })
    // The grass block isn't in the icon atlas, but the block texture atlas has its top side (gray, to be tinted)
    assert.equal(look[1].tex, 2)
    assert.equal(look[1].tint.length, 3)
    // Red wool: the color of the color table
    assert.deepEqual(look[2], { color: [151, 52, 49], known: true })
    // Steel ingot: nothing at all, and the color only tells it apart
    assert.equal(look[3].known, false)
    assert.equal(look[3].color.length, 3)
    // Where the panel gets the two atlases and how to cut them
    assert.deepEqual(live.looks.icons, { cell: 32, columns: 64, rows: 64, sheets: ['/api/icons/sheet?n=0&v=v1'] })
    assert.deepEqual(live.looks.textures, { url: '/api/textures/atlas.png?v=t1', tile: 16, columns: 4, rows: 1 })

    const sheet = await s.call('GET', '/api/icons/sheet?n=0&v=v1')
    assert.deepEqual([sheet.status, sheet.headers.get('content-type'), sheet.text], [200, 'image/png', 'not really a png'])
    assert.equal((await s.call('GET', '/api/icons/sheet?n=5')).status, 404)

    // A brain without atlases: dirt falls back to a color, and the image's address is 404
    const bare = await setup(t)
    await bare.login()
    bare.game.handlers['bot.status'] = s.game.handlers['bot.status']!
    const without = (await bare.call('GET', '/api/live')).json
    assert.equal(without.looks.icons, null)
    assert.equal(without.inventory[0].item.look.icon, undefined)
    assert.equal((await bare.call('GET', '/api/icons/sheet?n=0')).status, 404)
  })

  it("a fluid slot on the open screen carries the fluid's icon when the pictures have one", async (t) => {
    const { icons } = fixtureIcons(t)
    const s = await setup(t, {}, { icons: { ...icons, indexOfFluid: (fluid: string) => (fluid === 'water' ? 1 : undefined) } })
    await s.login()
    s.game.handlers['screen.look'] = () => ({ open: true, screen: 'Machine', slots: [], controls: [
      { key: 'tank:0', kind: 'fluid', fluid: 'water', name: 'Water', amount: 5, capacity: 10 },
      { key: 'tank:1', kind: 'fluid', fluid: 'lava', name: 'Lava', amount: 5, capacity: 10 },
      { key: 'tank:2', kind: 'fluid', capacity: 10 },
    ] })
    const live = (await s.call('GET', '/api/live')).json
    assert.deepEqual(live.screen.controls.map((c: { fluid: { look?: unknown } }) => c.fluid.look ?? null), [{ icon: 1 }, null, null])
  })

  it('The atlas was exported again while the brain runs: old line numbers no longer point into the new picture (better no picture than a wrong one)', async (t) => {
    const { icons, dir } = fixtureIcons(t)
    const file = path.join(dir, 'icons', 'icons.json')
    fs.writeFileSync(file, '{}')
    icons.loadedMtimeMs = fs.statSync(file).mtimeMs
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const game = new FakeGame()
    const clock = { now: 1_000_000 }
    const live = new PanelLive({ config: new ConfigStore(tmp.dir, {}), bridge: new BridgeApi(game), bridgeStatus: () => ({ state: 'connected', address: 'x' }), design: new DesignWorkspace({ dataDir: tmp.dir }), icons, now: () => clock.now })
    assert.deepEqual(live.lookOf('minecraft:dirt', 0), { icon: 1 })
    // Exported again: the manifest changed
    fs.utimesSync(file, new Date(), new Date(Date.now() + 60_000))
    clock.now += 10_000
    assert.equal('icon' in live.lookOf('minecraft:dirt', 0), false)
    assert.equal(live.iconSheet(0), undefined)
    assert.equal(live.looksInfo().icons, null)
  })

  it("The slots of the open screen (which are its own inventory, which are output slots); other players sorted by distance, with the distance; when a task is running and the screen can't be seen it counts as not open", async (t) => {
    const s = await setup(t)
    await s.login()
    s.game.handlers['server.info'] = () => ({ dayTime: 3000, isDay: true, raining: false, tps: 20, players: [
      { name: 'Far', dim: 0, pos: { x: 110.5, y: 64, z: -3.5 } },
      { name: 'Alu', dim: 0, pos: { x: 10.5, y: 64, z: -3.5 }, isBot: true },
      { name: 'Nether', dim: -1, pos: { x: 0, y: 64, z: 0 } },
      { name: 'Near', dim: 0, pos: { x: 13.5, y: 64, z: 0.5 } },
    ] })
    s.game.handlers['screen.look'] = () => ({ open: true, screen: 'ContainerChest', slotCount: 63, slots: [
      { slot: 0, item: { id: 'minecraft:cobblestone', meta: 0, count: 64, name: 'Cobblestone' } },
      { slot: 1, takesNothing: true },
      { slot: 27, own: true, item: { id: 'minecraft:dirt', meta: 0, count: 64, name: 'Dirt' } },
    ], cursor: { id: 'minecraft:torch', meta: 0, count: 3, name: 'Torch' },
    // What the GUI has besides slots ("Controls of a GUI" in docs/PROTOCOL.en.md)
    controls: [
      { panel: 'machine', key: 'fluidAutoOutput:0', kind: 'switch', value: false },
      { panel: 'machine', key: 'powerfail:0', kind: 'switch', value: true, readOnly: true },
      { panel: 'machine', key: 'cover_panel_west', kind: 'panel', open: false },
      { panel: 'machine', key: 'tank:3', kind: 'fluid', fluid: 'molten.steel', name: 'Molten Steel', amount: 288, capacity: 32000, fills: false, drains: true },
      { panel: 'machine', key: 'tank:4', kind: 'fluid', capacity: 16000 },
      { panel: 'machine', key: 'side', kind: 'choice', value: 'X', options: ['X', 'Y'] },
      { kind: 'switch', value: true },
    ] })
    const live = (await s.call('GET', '/api/live')).json
    assert.deepEqual(live.players.map((p: { name: string; dist: number | null }) => [p.name, p.dist]), [['Near', 5], ['Far', 100], ['Nether', null]])
    assert.deepEqual([live.screen.name, live.screen.slotCount, live.screen.cursor.name, live.screen.cursor.count], ['ContainerChest', 63, 'Torch', 3])
    assert.deepEqual(live.screen.slots.map((x: { slot: number; own?: boolean; takesNothing?: boolean; item?: { name: string } }) => [x.slot, x.own ?? false, x.takesNothing ?? false, x.item?.name ?? null]), [[0, false, false, 'Cobblestone'], [1, false, true, null], [27, true, false, 'Dirt']])
    assert.deepEqual(live.world, { dayTime: 3000, isDay: true, raining: false, tps: 20 })
    // Controls: a switch on and off, one that is read-only, whether a tab is open, what and how much a fluid slot has
    // (an empty one has no fluid), an option with its choices; the one without a name is left out
    assert.deepEqual(live.screen.controls, [
      { key: 'fluidAutoOutput:0', name: 'fluidAutoOutput', kind: 'switch', panel: 'machine', value: false },
      { key: 'powerfail:0', name: 'powerfail', kind: 'switch', panel: 'machine', value: true, readOnly: true },
      { key: 'cover_panel_west', name: 'cover_panel_west', kind: 'panel', panel: 'machine', open: false },
      { key: 'tank:3', name: 'tank', kind: 'fluid', panel: 'machine', fluid: { amount: 288, id: 'molten.steel', name: 'Molten Steel', capacity: 32000, fills: false, drains: true } },
      { key: 'tank:4', name: 'tank', kind: 'fluid', panel: 'machine', fluid: { amount: 0, capacity: 16000 } },
      { key: 'side', name: 'side', kind: 'choice', panel: 'machine', value: 'X', options: ['X', 'Y'] },
    ])

    // The body says it can't look now (a task is running): no GUI, and everything else is given as usual
    const busy = await setup(t)
    await busy.login()
    busy.game.handlers['screen.look'] = () => {
      throw new BridgeError('busy', 'a task is running')
    }
    const during = (await busy.call('GET', '/api/live')).json
    assert.deepEqual([during.online, during.screen], [true, null])
  })

  it("It is offline or the game isn't connected: said truthfully, not an error", async (t) => {
    const s = await setup(t)
    await s.login()
    s.game.online = false
    const offline = await s.call('GET', '/api/live')
    assert.deepEqual([offline.status, offline.json.connected, offline.json.online], [200, true, false])
    s.game.connected = false
    await new Promise((r) => setTimeout(r, 750))
    const down = await s.call('GET', '/api/live')
    assert.deepEqual([down.status, down.json.online, typeof down.json.reason], [200, false, 'string'])
  })

  it('The view of the ground from above: for every column around it which block the surface is and how high, the name and color of every block, and where it and other players are', async (t) => {
    const s = await setup(t)
    await s.login()
    s.game.handlers['world.scan'] = (p) => ({
      x1: p.x1, z1: p.z1, x2: Number(p.x1) + 1, z2: Number(p.z1) + 1,
      heights: [[64, 65], [63, -1]], tops: [[0, 0], [1, -1]], palette: ['minecraft:wool', 'minecraft:water'], liquidPalette: [1], stats: { unloaded: 1 },
    })
    const map = (await s.call('GET', '/api/minimap?radius=6')).json
    // The block at its feet (10, -4) is the center, radius 6
    assert.deepEqual(s.game.callsOf('world.scan').map((p) => [p.x1, p.z1, p.x2, p.z2]), [[4, -10, 16, 2]])
    assert.deepEqual([map.available, map.x1, map.z1, map.width, map.depth, map.unloaded], [true, 4, -10, 2, 2, 1])
    // Row by row: first z, then x
    assert.deepEqual([map.heights, map.tops], [[64, 65, 63, -1], [0, 0, 1, -1]])
    assert.deepEqual(map.palette[0], { id: 'minecraft:wool', name: 'White Wool', color: [222, 222, 222], known: true })
    assert.equal(map.palette[1].liquid, true)
    assert.deepEqual([map.self.x, map.self.z], [10.5, -3.5])

    s.game.online = false
    await new Promise((r) => setTimeout(r, 2600))
    const none = (await s.call('GET', '/api/minimap?radius=6')).json
    assert.deepEqual([none.available, none.reason], [false, 'It is not online'])
  })

  it("Turning a batch of item ids into names (the conversation page shows items in tool parameters by name): those not found aren't returned", async (t) => {
    const s = await setup(t)
    await s.login()
    useLocalNames(new ItemTable([{ id: 'minecraft:dirt', meta: 0, name: '泥土', en: 'Dirt' }, { id: 'gregtech:gt.metaitem.01', meta: 11305, name: '钢锭' }]))
    t.onTestFinished(() => useLocalNames(undefined))
    const got = (await s.call('GET', `/api/items/names?q=${encodeURIComponent('minecraft:dirt/0,gregtech:gt.metaitem.01/11305,minecraft:dirt,nope:thing/3')}`)).json
    assert.deepEqual(got, { names: { 'minecraft:dirt/0': 'Dirt', 'gregtech:gt.metaitem.01/11305': '钢锭' } })
  })
})

describe('panel: the two lines', () => {
  it('The state has two entries in the fixed order talk, work: each with its own model, turn and history; the routine, the body, the answer waited for and the last report belong to the work line only', async (t) => {
    const lines = makeAgent({ talkSettings: { maxSteps: 7 } })
    const s = await setup(t, {}, { lines })
    await s.login()
    const main = (await s.call('POST', '/api/providers', PROVIDER)).json.provider
    const fast = (await s.call('POST', `/api/providers/${main.id}/models`, { name: 'gpt-fast', label: 'Fast' })).json.model.id as string
    await s.call('POST', '/api/models/use', { providerId: main.id, modelId: fast, line: 'talk' })
    lines.game.handlers['task.list'] = () => ({ active: { id: 't7', type: 'haul', state: 'running', progress: { done: 3, total: 8 } }, queue: [], recent: [] })

    // The work line took a job, asked a question and is thinking about the next step; the talk line is idle
    let answer!: (r: ReturnType<typeof reply>) => void
    lines.llm.enqueue(reply('', [{ name: 'report', input: { text: 'Which chest?', question: true } }]), () => new Promise((resolve) => (answer = resolve)))
    lines.agent.handleEvent(told('Move the cobblestone into the chest'))
    await waitFor('the worker is thinking about step 2', () => answer !== undefined)
    await waitFor('the talk line saw the question', () => lines.talk.requests.length === 1 && lines.agent.state('talk').turn === null)

    const st = (await s.call('GET', '/api/status')).json
    assert.deepEqual(st.agents.map((a: { agent: string; title: string; name: string }) => [a.agent, a.title, a.name]), [['talk', 'Talk line', 'Alu'], ['work', 'Work line', 'Alu']])
    const [talk, work] = st.agents
    // Talk line: its own model (the fast one), idle, one turn in its history; no routine or body keys
    assert.deepEqual([talk.model.state, talk.model.provider, talk.model.model, talk.model.providerId, talk.model.modelId, talk.turn, talk.pending], ['idle', 'Main', 'gpt-fast', main.id, fast, null, 0])
    // The threshold shown is the one the line runs with (the harness's own settings here)
    assert.deepEqual([talk.history.turns, talk.history.hasSummary, talk.history.threshold], [1, false, lines.settings.historyTokenThreshold])
    for (const key of ['routine', 'lastRoutine', 'body', 'waitingAnswer', 'lastReport']) assert.equal(key in talk, false, key)
    // Work line: its own model, thinking about step 2, the reason for this turn; the answer it is waiting for and the
    // latest message; the task the body is doing
    assert.deepEqual([work.model.state, work.model.model, work.model.step, work.turn.steps, work.turn.maxSteps, work.turn.about], ['thinking', 'gpt-x', 2, 1, 16, 'From the talk line: Move the cobblestone into the chest'])
    assert.deepEqual([work.waitingAnswer.text, work.lastReport.type, work.lastReport.text], ['Which chest?', 'question', 'Which chest?'])
    assert.equal(typeof work.waitingAnswer.since, 'number')
    assert.deepEqual([work.routine, work.lastRoutine, work.body.online, work.body.task.id, work.body.task.progress], [null, null, true, 't7', { done: 3, total: 8 }])
    // The tasks it started itself that haven't ended: none at the moment (the t7 on the body isn't one of them)
    assert.deepEqual(work.ownTasks, [])
    assert.deepEqual([work.history.turns, work.history.threshold], [0, lines.settings.historyTokenThreshold])
    // Log entries have the line they belong to; exchanges between the lines are kind: relay; turn numbers don't
    // repeat across lines
    const log = (await s.call('GET', '/api/log')).json.entries as { kind: string; agent?: string; turn?: number; relay?: { type: string; from: string; to: string }; text: string }[]
    assert.deepEqual(log.filter((e) => e.kind === 'relay').map((e) => [e.agent, e.relay, e.text]), [['work', { type: 'question', from: 'work', to: 'talk' }, 'Work line → talk line (question): Which chest?']])
    const turns = (agent: string) => new Set(log.filter((e) => e.agent === agent && e.turn !== undefined).map((e) => e.turn))
    assert.deepEqual([[...turns('work')], [...turns('talk')].some((n) => turns('work').has(n))], [[work.turn.id], false])
    assert.ok(log.filter((e) => e.kind === 'model_call').every((e) => e.agent === 'talk' || e.agent === 'work'))

    // The single-line fields of the overview are the work line's; each line's own are in fields of their own
    const o = (await s.call('GET', '/api/overview')).json
    assert.deepEqual([o.provider.model, o.lineModels.work.model, o.lineModels.talk.model, o.lineModels.talk.modelLabel], ['gpt-x', 'gpt-x', 'gpt-fast', 'Fast'])
    assert.deepEqual([o.agent.busy, o.talk.busy, o.history.turns, o.histories.talk.turns, o.histories.work.turns], [true, false, 0, 1, 0])
    answer(reply(''))
    await lines.agent.whenIdle()
  })

  it("How large a line's history is in the state is the number compared with the threshold: after a model call it goes by the input tokens the API reported, with the prompt and the list of tools in it", async (t) => {
    const lines = makeAgent()
    const s = await setup(t, {}, { lines })
    await s.login()
    // No model was called yet: both lines are 0
    const idle = (await s.call('GET', '/api/status')).json.agents
    assert.deepEqual([idle[0].history.estimatedTokens, idle[1].history.estimatedTokens], [0, 0])
    // The work line runs a turn; the model truthfully reports this request's input tokens (this model counts two
    // characters as one token)
    lines.llm.enqueue((req) => reply('Done', [], { usage: { inputTokens: Math.round((req.system.length + JSON.stringify(req.tools).length + JSON.stringify(req.messages).length) / 2), outputTokens: 5 } }))
    lines.agent.handleEvent(told('Do one thing'))
    await lines.agent.whenIdle()
    const [talk, work] = (await s.call('GET', '/api/status')).json.agents
    // Only one turn in the history (some two hundred tokens estimated by characters), but the whole request is over
    // thirty thousand: the tool list alone has over forty thousand characters
    assert.equal(work.history.turns, 1)
    // About 38,600 in English with the common movement parameters and the check before starting; what is verified here is that
    // the panel uses the value calibrated by the API and not the estimate by characters of the history text.
    // Upper bound 40,000 → 40,300: get_player_position became inspect_entity (one tool for a player or a creature,
    // with what they hold and wear), and the prompt says that chat lines carry only the speaker's position and
    // dimension; 39,932 before, now 40,097
    // 40,300 → 41,750: the three tools for OpenComputers computers and the line for their manual, now 41,662
    // 41,750 → 16,900: the tool search. Only the 19 loaded tools, find_tools and use_tool are in the list (19,300
    // characters, 69,200 before); the other 48 are named in find_tools' description. Now 16,945; the lower bound
    // goes from 30,000 to 12,000 with it
    // 16,900 → 17,950: worlds. base_methods joins the loaded tools, and remember and the prompt say what goes where;
    // now 17,883
    // 17,950 → 18,150: report and the prompt say what a plain report does under the talk line's choice for the job;
    // now 18,101
    // 18,150 → 18,200: the table of manuals has a line for power; now 18,170
    assert.ok(work.history.estimatedTokens > 12_000 && work.history.estimatedTokens < 18_200, `work ${work.history.estimatedTokens}`)
    // The work line's field in the overview has the same number
    assert.equal((await s.call('GET', '/api/overview')).json.histories.work.estimatedTokens, work.history.estimatedTokens)
    // The talk line was woken for one turn by what the work line left; the number its fake model reports is absurd
    // (1000) and isn't believed: only estimated by the characters of the history
    assert.ok(talk.history.estimatedTokens < 1000, `talk ${talk.history.estimatedTokens}`)
  })

  it('Compacting the history now (POST /api/history/compact): with dryRun it only writes without storing and returns what it would be; without, it really compacts, and the state shows which turns the note replaced; a wrong line gives a 400, and a line in the middle of a turn a 409', async (t) => {
    const lines = makeAgent({ settings: { historyTokenThreshold: 4000 } })
    const s = await setup(t, {}, { lines })
    await s.login()
    for (let i = 1; i <= 8; i++) {
      lines.llm.enqueue(reply(`Turn ${i} is done. ${'话'.repeat(600)}`))
      lines.agent.handleEvent(told(`Do job ${i}`))
      await lines.agent.whenIdle()
    }
    const ids = lines.history.get().turns.map((turn) => turn.id)
    const before = structuredClone(lines.history.get())

    // A trial: the six turns before the recent part (two turns) are written as a note, and the history isn't changed
    // at all
    lines.llm.enqueue(reply('<analysis>Going over it</analysis><summary>## What was being done at the end of this part\n(nothing)</summary>', [], { usage: { inputTokens: 5000, outputTokens: 300 } }))
    const tried = await s.call('POST', '/api/history/compact', { line: 'work', dryRun: true })
    assert.equal(tried.status, 200)
    const { inputChars, tokensBefore, tokensAfter, tidied, ms, ...rest } = tried.json
    assert.ok(typeof ms === 'number' && ms >= 0 && ms < 5000, `ms ${ms}`)
    assert.deepEqual(rest, {
      line: 'work',
      dryRun: true,
      applied: false,
      action: 'summarized',
      summary: '## What was being done at the end of this part\n(nothing)',
      analysis: 'Going over it',
      turns: { from: ids[0], to: ids[5], count: 6 },
      kept: 2,
      calls: 1,
      usage: { inputTokens: 5000, outputTokens: 300 },
      summaryChars: 56,
      capChars: 1800,
    })
    assert.equal(inputChars, lines.llm.requests.at(-1)!.messages[0]!.content.map((p) => (p.type === 'text' ? p.text : '')).join('').length)
    assert.ok(tokensAfter < tokensBefore && tidied.states === 6, JSON.stringify({ tokensBefore, tokensAfter, tidied }))
    assert.deepEqual(lines.history.get(), before)
    assert.equal(lines.llm.requests.at(-1)!.tools.length, 0)

    // Wrong input
    const noLine = await s.call('POST', '/api/history/compact', { dryRun: true })
    assert.deepEqual([noLine.status, noLine.json.error.message], [400, 'line must be talk or work'])
    const badFlag = await s.call('POST', '/api/history/compact', { line: 'work', dryRun: 'yes' })
    assert.deepEqual([badFlag.status, badFlag.json.error.message], [400, 'dryRun must be true or false'])

    // Compacting for real: the history is replaced, and in the state this line's history has "which turns the note
    // replaced"
    lines.llm.enqueue(reply('<summary>The note from really compacting</summary>'))
    const done = await s.call('POST', '/api/history/compact', { line: 'work' })
    assert.deepEqual([done.status, done.json.dryRun, done.json.applied, done.json.summary, done.json.turns], [200, false, true, 'The note from really compacting', { from: ids[0], to: ids[5], count: 6 }])
    assert.deepEqual([lines.history.get().summary, lines.history.get().turns.length], ['The note from really compacting', 2])
    const work = (await s.call('GET', '/api/status')).json.agents[1]
    assert.deepEqual([work.history.turns, work.history.hasSummary, work.history.summaryOf], [2, true, { from: ids[0], to: ids[5], turns: 6 }])

    // The line is in the middle of a turn: compacting for real answers 409, and the history isn't touched
    let release!: (r: ReturnType<typeof reply>) => void
    lines.llm.enqueue(() => new Promise((resolve) => (release = resolve)))
    lines.agent.handleEvent(told('Do one more'))
    await waitFor('the worker is in a turn', () => release !== undefined)
    const busy = await s.call('POST', '/api/history/compact', { line: 'work' })
    assert.deepEqual([busy.status, busy.json.error.code, busy.json.error.message], [409, 'busy', 'The work line is in the middle of a turn; wait for it to stop before compacting (or pass dryRun to only try it without saving)'])
    release(reply('Done'))
    await lines.agent.whenIdle()
  })

  it('While a handoff note is being written in the background: that line in GET /api/status has compacting (which turns it covers, up to which turn the snapshot goes, when it began), and really compacting gives a 409; the switch limits.backgroundCompaction is on by default and PUT /api/bot can turn it off', async (t) => {
    const lines = makeAgent({ settings: { historyTokenThreshold: 1_000_000 } })
    const s = await setup(t, {}, { lines })
    await s.login()
    for (let i = 1; i <= 5; i++) {
      lines.llm.enqueue(reply(`Turn ${i} is done. ${'话'.repeat(1500)}`))
      lines.agent.handleEvent(told(`Do job ${i}`))
      await lines.agent.whenIdle()
    }
    // The threshold was passed at the end of the sixth turn: writing starts in the background (that call is held),
    // and the line becomes idle
    lines.settings.historyTokenThreshold = lines.agent.contextTokens('work')
    let release: (() => void) | undefined
    const started = Date.now()
    lines.llm.enqueue(reply(`Turn 6 is done. ${'话'.repeat(1500)}`), () => new Promise((resolve) => (release = () => resolve(reply('<summary>The note written in the background</summary>')))))
    lines.agent.handleEvent(told('Do job 6'))
    await waitFor('the record is being written in the background', () => release !== undefined && !lines.agent.statusOf('work').busy)
    const ids = lines.history.get().turns.map((turn) => turn.id)
    const [talk, work] = (await s.call('GET', '/api/status')).json.agents
    assert.equal(talk.compacting, null)
    const { since, ...range } = work.compacting
    assert.deepEqual([range.from, range.upTo, Object.keys(range).sort()], [ids[0], ids.at(-1), ['from', 'to', 'turns', 'upTo']])
    assert.ok(range.to < range.upTo && since >= started && since <= Date.now(), JSON.stringify(work.compacting))
    const busy = await s.call('POST', '/api/history/compact', { line: 'work' })
    assert.deepEqual([busy.status, busy.json.error.code, busy.json.error.message], [409, 'busy', 'The work line is writing a handoff note in the background; wait for it before compacting (or pass dryRun to only try it without saving)'])
    release!()
    await lines.agent.whenIdle()
    const after = (await s.call('GET', '/api/status')).json.agents[1]
    assert.deepEqual([after.compacting, after.history.summaryOf], [null, { from: range.from, to: range.to, turns: range.turns }])

    // The switch: on by default, and it can be turned off on the panel
    assert.equal((await s.call('GET', '/api/bot')).json.bot.limits.backgroundCompaction, true)
    const off = (await s.call('PUT', '/api/bot', { limits: { backgroundCompaction: false } })).json.bot
    assert.deepEqual([off.limits.backgroundCompaction, s.config.get().bot.limits.backgroundCompaction], [false, false])
  })

  it('Each line has its own model: with line only that one is switched, without it both (as the old interface did); the log says which line it was', async (t) => {
    const lines = makeAgent()
    const s = await setup(t, {}, { lines })
    await s.login()
    const main = (await s.call('POST', '/api/providers', PROVIDER)).json.provider
    const first = main.models[0].id as string
    const fast = (await s.call('POST', `/api/providers/${main.id}/models`, { name: 'gpt-fast', label: 'Fast' })).json.model.id as string
    assert.deepEqual((await s.call('GET', '/api/providers')).json.lines, { talk: { providerId: main.id, modelId: first }, work: { providerId: main.id, modelId: first }, helper: { providerId: '', modelId: '', followsTalk: true } })

    const talkOnly = (await s.call('POST', '/api/models/use', { providerId: main.id, modelId: fast, line: 'talk' })).json
    assert.deepEqual([talkOnly.lines, talkOnly.activeModelId], [{ talk: { providerId: main.id, modelId: fast }, work: { providerId: main.id, modelId: first }, helper: { providerId: '', modelId: '', followsTalk: true } }, first])
    assert.deepEqual([s.config.lineProvider('talk')?.model, s.config.lineProvider('work')?.model], ['gpt-fast', 'gpt-x'])
    const workOnly = (await s.call('POST', '/api/models/use', { providerId: main.id, modelId: fast, line: 'work' })).json
    assert.deepEqual([workOnly.lines.work.modelId, workOnly.activeModelId], [fast, fast])
    const both = (await s.call('POST', '/api/models/use', { providerId: main.id, modelId: first })).json
    assert.deepEqual(both.lines, { talk: { providerId: main.id, modelId: first }, work: { providerId: main.id, modelId: first }, helper: { providerId: '', modelId: '', followsTalk: true } })
    assert.equal((await s.call('POST', '/api/models/use', { providerId: main.id, modelId: first, line: 'main' })).status, 400)
    assert.deepEqual(
      s.log.recent(0, 50).filter((e) => e.kind === 'info' && e.text.includes('switched to')).map((e) => e.text),
      ["The talk line's model was switched to Main / Fast on the panel; it takes effect from the next turn.", "The work line's model was switched to Main / Fast on the panel; it takes effect from the next turn.", "Both lines' models were switched to Main / gpt-x on the panel; it takes effect from the next turn."],
    )
    // Each line has a limit of its own, which the owner can change on the "AI player" page
    const bot = (await s.call('PUT', '/api/bot', { limits: { talkMaxSteps: 9, talkHistoryTokenThreshold: 30000 } })).json.bot
    assert.deepEqual([bot.limits.talkMaxSteps, bot.limits.talkHistoryTokenThreshold, bot.limits.maxSteps, bot.limits.historyTokenThreshold], [9, 30000, 60, 240000])
  })

  it("Clearing the conversation history: with line only that line's, without it both", async (t) => {
    const lines = makeAgent()
    const s = await setup(t, {}, { lines })
    await s.login()
    const fill = async () => {
      lines.talk.enqueue(reply('Here'))
      lines.agent.handleEvent(chat('Steve', 'Alu are you there'))
      lines.agent.handleEvent(told('Take a look'))
      await lines.agent.whenIdle()
    }
    const sizes = () => [lines.talkHistory.get().turns.length, lines.history.get().turns.length]
    await fill()
    assert.deepEqual(sizes(), [1, 1])
    await s.call('POST', '/api/history/clear', { line: 'talk' })
    assert.deepEqual(sizes(), [0, 1])
    await fill()
    await s.call('POST', '/api/history/clear', { line: 'work' })
    assert.deepEqual(sizes(), [1, 0])
    await fill()
    assert.equal((await s.call('POST', '/api/history/clear', { line: 'both' })).status, 400)
    await s.call('POST', '/api/history/clear', {})
    assert.deepEqual(sizes(), [0, 0])
  })

  it("Full stop: one request cancels all of the body's tasks and interrupts the step the work line is thinking through; it doesn't go on by itself afterwards; in the log it is one relay from the panel", async (t) => {
    const lines = makeAgent()
    const s = await setup(t, {}, { lines })
    await s.login()
    lines.game.handlers['task.cancel'] = () => ({ canceled: 1, ids: ['t1'] })
    let aborted = false
    lines.llm.enqueue(
      reply('', [{ name: 'go_to', input: { x: 9, y: 64, z: 9 } }]),
      (req) => new Promise((_resolve, reject) => req.signal?.addEventListener('abort', () => ((aborted = true), reject(new LlmError('aborted', 'stopped'))))),
    )
    lines.agent.handleEvent(told('Go over there'))
    await waitFor('the worker is thinking about step 2', () => lines.llm.requests.length === 2)
    const turn = lines.agent.state('work').turn!.id
    // The state shows that it started a task that hasn't ended yet
    assert.deepEqual((await s.call('GET', '/api/status')).json.agents[1].ownTasks, ['t1'])

    assert.equal((await s.call('POST', '/api/work/stop', { reason: 'wrong way' }, { origin: 'https://evil.example' })).status, 403)
    const res = await s.call('POST', '/api/work/stop', { reason: 'wrong way' })
    assert.deepEqual([res.status, res.json], [200, { ok: true, turn: true, routine: null, tasks: 1, dropped: 0, helpers: 0 }])
    await lines.agent.whenIdle()
    assert.equal(aborted, true)
    assert.deepEqual(lines.game.callsOf('task.cancel'), [{ bot: 'Alu' }])
    assert.equal(lines.agent.state('work').turn, null)
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(lines.llm.requests.length, 2)
    // Once stopped it isn't "waiting for its own task" but really idle
    assert.deepEqual((await s.call('GET', '/api/status')).json.agents[1].ownTasks, [])
    assert.equal(lines.log.recent(0, 100).some((e) => e.kind === 'error'), false)
    const relay = relays(lines, 'stop')
    assert.deepEqual([relay.length, relay[0]!.agent, relay[0]!.relay, relay[0]!.text], [1, undefined, { type: 'stop', from: 'panel', to: 'work', quotes: 0 }, `Panel → work line: stop (wrong way); interrupted turn ${turn} of the work line (at step 2), canceled 1 task of the body.`])
  })
})

describe('panel: helpers', () => {
  it('Lists those thinking and those that ended lately (the state has them too), shows the whole course of one, stops one; the helpers\' model can be chosen separately and set back to "same as the talk line"', async (t) => {
    const lines = makeAgent({ helper: true })
    t.onTestFinished(() => lines.agent.stop())
    const s = await setup(t, {}, { lines })
    await s.login()
    // h1 has finished; h2 is still thinking (the model never returns, and throws aborted like a real adapter when
    // stopped)
    let asked = false
    lines.helper!.enqueue(reply('Conclusion: enough steel ingots.'), (req) => {
      asked = true
      return new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(new LlmError('aborted', 'aborted')), { once: true }))
    })
    lines.agent.helpers.access('talk').start('Task A: are there enough steel ingots')
    await waitFor('h1 ended', () => lines.helperStore.get('h1') !== undefined)
    lines.agent.helpers.access('talk').start('Task B: design a storage house')
    await waitFor('h2 is thinking', () => asked)

    const list = (await s.call('GET', '/api/helpers')).json
    assert.deepEqual([list.max, list.maxSteps, list.model], [3, 40, null])
    assert.deepEqual(list.running.map((r: any) => [r.id, r.task, r.status, r.steps, typeof r.thinkingSince]), [['h2', 'Task B: design a storage house', 'running', 0, 'number']])
    assert.deepEqual(list.recent.map((r: any) => [r.id, r.status, r.final, r.transcript]), [['h1', 'done', 'Conclusion: enough steel ingots.', undefined]])
    const status = (await s.call('GET', '/api/status')).json
    assert.deepEqual([status.helpers.running.map((r: any) => r.id), status.helpers.recent.map((r: any) => r.id)], [['h2'], ['h1']])

    const one = (await s.call('GET', '/api/helpers/view?id=h1')).json
    assert.deepEqual([one.task, one.status, one.transcript.map((step: any) => [step.n, step.text])], ['Task A: are there enough steel ingots', 'done', [[1, 'Conclusion: enough steel ingots.']]])
    assert.deepEqual([(await s.call('GET', '/api/helpers/view?id=h2')).json.status, (await s.call('GET', '/api/helpers/view?id=x')).status, (await s.call('GET', '/api/helpers/view?id=h99')).status], ['running', 400, 404])

    assert.deepEqual((await s.call('POST', '/api/helpers/stop', { id: 'h2' })).json, { stopped: true })
    await waitFor('h2 stopped', () => lines.helperStore.get('h2')?.status === 'stopped')
    assert.equal(lines.helperStore.get('h2')!.note, 'Stopped by your owner on the panel (at step 0).')
    assert.deepEqual((await s.call('POST', '/api/helpers/stop', { id: 'h2' })).json, { stopped: false })
    // "Stop everything" stops thinking helpers too, and the answer says how many were stopped
    lines.helper!.enqueue((req) => new Promise((_, reject) => req.signal?.addEventListener('abort', () => reject(new LlmError('aborted', 'aborted')), { once: true })))
    lines.agent.helpers.access('talk').start('Task C')
    await waitFor('h3 is thinking', () => lines.agent.helperOverview().running[0]?.thinkingSince !== undefined)
    const all = (await s.call('POST', '/api/work/stop', {})).json
    assert.deepEqual([all.ok, all.helpers], [true, 1])
    await waitFor('h3 stopped', () => lines.helperStore.get('h3')?.status === 'stopped')
    assert.equal(lines.helperStore.get('h3')!.note, 'Stopped along with everything else when your owner stopped it all from the panel (at step 0).')
    assert.ok(s.log.recent(0, 100).some((e) => e.text === 'Helper h2 was stopped on the panel; what it has thought so far goes back to the talk line.'))

    // Model: choose one of its own, then back to the same as the talk line
    const main = (await s.call('POST', '/api/providers', PROVIDER)).json.provider
    const deep = (await s.call('POST', `/api/providers/${main.id}/models`, { name: 'gpt-deep', label: 'Deep' })).json.model.id as string
    assert.deepEqual((await s.call('GET', '/api/helpers')).json.model, { provider: 'Main', model: 'gpt-x', providerId: main.id, modelId: main.models[0].id, own: false })
    const picked = (await s.call('POST', '/api/models/use', { line: 'helper', providerId: main.id, modelId: deep })).json
    assert.deepEqual(picked.lines.helper, { providerId: main.id, modelId: deep, followsTalk: false })
    assert.deepEqual([picked.lines.talk.modelId, s.config.helperProvider()?.model], [main.models[0].id, 'gpt-deep'])
    assert.deepEqual((await s.call('GET', '/api/helpers')).json.model, { provider: 'Main', model: 'gpt-deep', providerId: main.id, modelId: deep, own: true })
    const back = (await s.call('POST', '/api/models/use', { line: 'helper', providerId: '' })).json
    assert.deepEqual([back.lines.helper, s.config.helperSelection()], [{ providerId: '', modelId: '', followsTalk: true }, undefined])
    assert.deepEqual(
      s.log.recent(0, 100).filter((e) => e.kind === 'info' && e.text.includes("helpers' model")).map((e) => e.text),
      ["The helpers' model was switched to Main / Deep on the panel; it takes effect from the next helper sent out.", "The helpers' model was set back to \"same as the talk line\" on the panel; it takes effect from the next helper sent out."],
    )
    // The most steps per helper is changed under "Limits"
    assert.equal((await s.call('PUT', '/api/bot', { limits: { helperMaxSteps: 12 } })).json.bot.limits.helperMaxSteps, 12)
  })
})

describe('panel languages', () => {
  it('serves each language catalog, without a session', async (t) => {
    const s = await setup(t)
    const zho = await s.call('GET', '/locales/panel.zho.json')
    assert.equal(zho.status, 200)
    assert.equal(zho.json['Thinking'], '在想')
    assert.equal((await s.call('GET', '/locales/panel.xyz.json')).status, 404)
  })

  it('error messages follow the language the panel asks for', async (t) => {
    const s = await setup(t)
    const eng = await s.call('GET', '/no-such-page', undefined, { 'x-panel-lang': 'eng' })
    assert.equal(eng.status, 404)
    assert.equal(eng.json.error.message, 'No such page')
    const zho = await s.call('GET', '/no-such-page', undefined, { 'accept-language': 'zh-CN,zh;q=0.9' })
    assert.equal(zho.json.error.message, '没有这个页面')
  })
})
