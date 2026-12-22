// The panel server, the stores, main's notes and the bridge in English. Every other suite runs in Chinese.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { readBridgeToken } from '../src/bridge/token.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { TextError, setFallbackLanguage } from '../src/i18n/index.ts'
import { PanelServer } from '../src/panel/server.ts'
import { ActivityLog, DETAIL_MAX, cutDetail } from '../src/store/activity-log.ts'
import { ConfigStore, sanitizeProvider } from '../src/store/config.ts'
import { FeedbackStore } from '../src/store/feedback.ts'
import { HistoryStore } from '../src/store/history.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { UsageStore } from '../src/store/usage.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { tmpDir } from './helpers.ts'

type Finish = { onTestFinished(fn: () => void | Promise<void>): void }

/** A panel on a fresh data directory, logged in; `call` sends the language header it is given. */
async function panel(t: Finish) {
  const tmp = tmpDir()
  const config = new ConfigStore(tmp.dir)
  const log = new ActivityLog()
  const server = new PanelServer({
    config,
    memory: new MemoryStore(tmp.dir, () => config.get().bot.limits.memoryMaxChars),
    usage: new UsageStore(tmp.dir),
    log,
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
  const origin = `http://127.0.0.1:${port}`
  let cookie = ''
  const call = async (method: string, route: string, body?: unknown, lang?: string) => {
    const res = await fetch(`${origin}${route}`, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}),
        ...(lang ? { 'x-panel-lang': lang } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    return { status: res.status, json: (await res.json()) as any, headers: res.headers }
  }
  const login = await call('POST', '/api/login', { password: config.get().panel.password })
  cookie = login.headers.getSetCookie()[0]!.split(';')[0]!
  return { config, log, call }
}

describe('the panel server in English', () => {
  beforeEach(() => setFallbackLanguage('zho'))
  afterEach(() => setFallbackLanguage('eng'))

  it('answers in the language each request asks for, including a store error passed on as the whole message', async (t) => {
    const s = await panel(t)
    const bad = { kind: 'nope', label: 'x', baseUrl: 'https://api.example.com/v1', apiKey: 'k' }
    const eng = await s.call('POST', '/api/providers', bad, 'eng')
    assert.deepEqual([eng.status, eng.json.error.message], [400, 'Unsupported interface kind: nope'])
    const zho = await s.call('POST', '/api/providers', bad, 'zho')
    assert.equal(zho.json.error.message, '不支持的接口类型：nope')
    assert.equal((await s.call('PUT', '/api/memory', { key: 'k' }, 'eng')).json.error.message, 'key and text are required')
    assert.equal((await s.call('GET', '/api/no-such-route', undefined, 'eng')).json.error.message, 'No such endpoint')
  })

  it('a store error inside a sentence is translated too', async (t) => {
    const s = await panel(t)
    const res = await s.call('PUT', '/api/memory', { key: 'k', text: '' }, 'eng')
    assert.equal(res.json.error.message, 'Not saved: text is empty; use forget to delete a note')
  })

  it('joins a list with the separator of the request language', async (t) => {
    const s = await panel(t)
    assert.equal((await s.call('PUT', '/api/bot', { language: 'fr' }, 'eng')).json.error.message, 'language must be one of: eng, zho')
    assert.equal((await s.call('PUT', '/api/bot', { language: 'fr' }, 'zho')).json.error.message, 'language 是 eng、zho 之一')
  })

  it('saves and returns the bot language', async (t) => {
    const s = await panel(t)
    const saved = await s.call('PUT', '/api/bot', { language: 'eng' })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.bot.language, 'eng')
    assert.equal(s.config.get().bot.language, 'eng')
    assert.equal((await s.call('GET', '/api/bot')).json.bot.language, 'eng')
    // A request that leaves it out keeps it
    await s.call('PUT', '/api/bot', { aliases: ['A'] })
    assert.equal(s.config.get().bot.language, 'eng')
  })

  it('the adapters, line titles and live reasons follow the request language', async (t) => {
    const s = await panel(t)
    const eng = await s.call('GET', '/api/providers', undefined, 'eng')
    const openai = eng.json.adapters.find((a: { kind: string }) => a.kind === 'openai-chat')
    assert.equal(openai.label, 'OpenAI-compatible (Chat Completions)')
    assert.equal(openai.options.find((o: { key: string }) => o.key === 'systemRole').description, 'Which role sends the system prompt')
    const zho = await s.call('GET', '/api/providers', undefined, 'zho')
    assert.equal(zho.json.adapters.find((a: { kind: string }) => a.kind === 'openai-chat').label, 'OpenAI 兼容（Chat Completions）')

    const status = await s.call('GET', '/api/status', undefined, 'eng')
    assert.deepEqual(status.json.agents.map((a: { title: string }) => a.title), ['Talk line', 'Work line'])
    assert.equal(status.json.agents[1].body.error, 'Not connected to the body in the game')

    // The live answer is cached for a moment: the same answer, each in its own language
    assert.equal((await s.call('GET', '/api/live', undefined, 'eng')).json.reason, 'Not connected to the game')
    assert.equal((await s.call('GET', '/api/live', undefined, 'zho')).json.reason, '没连上游戏')
  })

  it('activity notes are written in the bot language, whatever the request asks for', async (t) => {
    setFallbackLanguage('eng')
    const s = await panel(t)
    await s.call('POST', '/api/routine/stop', {}, 'zho')
    await s.call('POST', '/api/history/clear', { line: 'work' }, 'zho')
    assert.deepEqual(
      s.log.recent(0, 10).map((e) => e.text),
      ['The running routine was stopped on the panel.', "The work line's conversation history was cleared on the panel (memory is not affected)."],
    )
  })
})

describe('the stores in English', () => {
  beforeEach(() => setFallbackLanguage('zho'))
  afterEach(() => setFallbackLanguage('eng'))

  it('a config error is a TextError: its message is English, and it keeps its key for the panel', () => {
    try {
      sanitizeProvider({ id: 'p', kind: 'openai-chat', baseUrl: 'ftp://x' })
      assert.fail('should throw')
    } catch (e) {
      assert.ok(e instanceof TextError)
      assert.equal(e.message, 'The service URL must start with http:// or https://')
    }
  })

  it('the config upgrade note is in the language the config names', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ version: 2, bot: { language: 'eng', systemPrompt: 'Old core prompt.' } }))
    const store = new ConfigStore(tmp.dir)
    assert.equal(store.upgradeNotes.length, 1)
    assert.match(store.upgradeNotes[0]!, /^Config upgrade: .* The original \(16 characters\) is kept in bot\.systemPrompt in .*config\.json\.v2\.bak;/)
  })

  it('a cut detail ends with a note in the bot language, and the note is read back in any language', () => {
    setFallbackLanguage('eng')
    const log = new ActivityLog()
    const entry = log.add({ kind: 'tool_result', text: 'big', detail: 'x'.repeat(DETAIL_MAX + 5) })
    assert.ok(entry.detail!.endsWith(`\n… (truncated; originally ${DETAIL_MAX + 5} characters)`))
    assert.deepEqual(cutDetail(entry.detail!), { text: 'x'.repeat(DETAIL_MAX), original: DETAIL_MAX + 5 })
    // Written in Chinese before the language changed
    assert.deepEqual(cutDetail('abc\n…（已截断，原长 9001 字符）'), { text: 'abc', original: 9001 })
    assert.deepEqual(cutDetail('not cut'), { text: 'not cut' })
  })
})

describe('the bridge in English', () => {
  beforeEach(() => setFallbackLanguage('zho'))
  afterEach(() => setFallbackLanguage('eng'))

  it('says why a token file is no use', (t) => {
    setFallbackLanguage('eng')
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(path.join(tmp.dir, 'empty.txt'), '\n')
    assert.throws(() => readBridgeToken({ token: '', tokenFile: 'missing.txt' }, tmp.dir), /^Error: Cannot read the bridge token file .*missing\.txt \(ENOENT\)\. The file appears once the game server has started with the mod$/)
    assert.throws(() => readBridgeToken({ token: '', tokenFile: 'empty.txt' }, tmp.dir), /^Error: The bridge token file .*empty\.txt is empty$/)
  })
})
