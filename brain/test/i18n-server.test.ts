// The panel server, the stores, main's notes and the bridge in English. Every other suite runs in Chinese.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { beforeEach, describe, it as base } from 'vitest'
import { readBridgeToken } from '../src/bridge/token.ts'
import { TextError, setFallbackLanguage } from '../src/i18n/index.ts'
import { ActivityLog, DETAIL_MAX, cutDetail } from '../src/store/activity-log.ts'
import { ConfigStore, sanitizeProvider } from '../src/store/config.ts'
import { tmpDir } from './helpers.ts'
import { panelClient, panelDeps, startPanel } from './panel-harness.ts'

const it = base.extend('s', () => panel())

/** A panel on a fresh data directory, logged in; `call` sends the language header it is given. */
async function panel() {
  const { dir } = tmpDir()
  const config = new ConfigStore(dir)
  const deps = panelDeps(dir, { config, bridgeStatus: () => ({ state: 'waiting', address: '127.0.0.1:1' }) })
  const { origin } = await startPanel(deps)
  const { call, login } = panelClient(() => origin, () => config.get().panel.password)
  await login()
  return { config, log: deps.log, call: (method: string, route: string, body?: unknown, lang?: string) => call(method, route, body, lang ? { 'x-panel-lang': lang } : {}) }
}

describe('the panel server in English', () => {
  beforeEach(() => setFallbackLanguage('zho'))

  it('answers in the language each request asks for, including a store error passed on as the whole message', async ({ s }) => {
    const bad = { kind: 'nope', label: 'x', baseUrl: 'https://api.example.com/v1', apiKey: 'k' }
    const eng = await s.call('POST', '/api/providers', bad, 'eng')
    assert.deepEqual([eng.status, eng.json.error.message], [400, 'Unsupported interface kind: nope'])
    const zho = await s.call('POST', '/api/providers', bad, 'zho')
    assert.equal(zho.json.error.message, '不支持的接口类型：nope')
    assert.equal((await s.call('PUT', '/api/memory', { key: 'k' }, 'eng')).json.error.message, 'key and text are required')
    assert.equal((await s.call('GET', '/api/no-such-route', undefined, 'eng')).json.error.message, 'No such endpoint')
  })

  it('a store error inside a sentence is translated too', async ({ s }) => {
    const res = await s.call('PUT', '/api/memory', { key: 'k', text: '' }, 'eng')
    assert.equal(res.json.error.message, 'Not saved: text is empty; use forget to delete a note')
  })

  it('joins a list with the separator of the request language', async ({ s }) => {
    assert.equal((await s.call('PUT', '/api/bot', { language: 'fr' }, 'eng')).json.error.message, 'language must be one of: eng, zho')
    assert.equal((await s.call('PUT', '/api/bot', { language: 'fr' }, 'zho')).json.error.message, 'language 是 eng、zho 之一')
  })

  it('saves and returns the bot language', async ({ s }) => {
    const saved = await s.call('PUT', '/api/bot', { language: 'eng' })
    assert.equal(saved.status, 200)
    assert.equal(saved.json.bot.language, 'eng')
    assert.equal(s.config.get().bot.language, 'eng')
    assert.equal((await s.call('GET', '/api/bot')).json.bot.language, 'eng')
    // A request that leaves it out keeps it
    await s.call('PUT', '/api/bot', { aliases: ['A'] })
    assert.equal(s.config.get().bot.language, 'eng')
  })

  it('the adapters, line titles and live reasons follow the request language', async ({ s }) => {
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

  it('activity notes are written in the bot language, whatever the request asks for', async ({ s }) => {
    setFallbackLanguage('eng')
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

  it('a config error is a TextError: its message is English, and it keeps its key for the panel', () => {
    try {
      sanitizeProvider({ id: 'p', kind: 'openai-chat', baseUrl: 'ftp://x' })
      assert.fail('should throw')
    } catch (e) {
      assert.ok(e instanceof TextError)
      assert.equal(e.message, 'The service URL must start with http:// or https://')
    }
  })

  it('the config upgrade note is in the language the config names', () => {
    const tmp = tmpDir()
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

  it('says why a token file is no use', () => {
    setFallbackLanguage('eng')
    const tmp = tmpDir()
    fs.writeFileSync(path.join(tmp.dir, 'empty.txt'), '\n')
    assert.throws(() => readBridgeToken({ token: '', tokenFile: 'missing.txt' }, tmp.dir), /^Error: Cannot read the bridge token file .*missing\.txt \(ENOENT\)\. The file appears once the game server has started with the mod$/)
    assert.throws(() => readBridgeToken({ token: '', tokenFile: 'empty.txt' }, tmp.dir), /^Error: The bridge token file .*empty\.txt is empty$/)
  })
})
