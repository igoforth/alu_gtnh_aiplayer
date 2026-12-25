import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { lineOf } from '../src/agent/lines.ts'
import { ReminderScheduler, reminderEvent } from '../src/agent/reminders.ts'
import { setFallbackLanguage } from '../src/i18n/index.ts'
import { ActivityLog } from '../src/store/activity-log.ts'
import { ConfigStore, maskSecret, overridesFromEnv } from '../src/store/config.ts'
import { ensureDir } from '../src/store/files.ts'
import { HistoryStore } from '../src/store/history.ts'
import { MANUAL_BODY_MAX_CHARS, MANUAL_SUMMARY_MAX_CHARS, ManualError, ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import type { Reminder } from '../src/store/reminders.ts'
import { ReminderStore } from '../src/store/reminders.ts'
import { UsageStore } from '../src/store/usage.ts'
import { DEFAULT_MANUALS_DIR } from './agent-harness.ts'
import { sleep, tmpDir, waitFor } from './helpers.ts'

const mode = (file: string) => fs.statSync(file).mode & 0o777

describe('the data directory', () => {
  it('The directory has mode 700 and every file in it mode 600', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const dir = path.join(tmp.dir, 'data')
    fs.mkdirSync(dir, { mode: 0o755 }) // created with 755 by something else before
    ensureDir(dir)
    new ConfigStore(dir)
    new MemoryStore(dir, () => 4000).set('k', 'v')
    new HistoryStore(dir).appendTurn({ id: 1, startedAt: 1, messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] })
    new UsageStore(dir).add({ inputTokens: 1, outputTokens: 1 })
    new ReminderStore(dir).add(Date.now() + 1000, 'n')
    new ActivityLog(dir).add({ kind: 'info', text: 'hello' })

    assert.equal(mode(dir), 0o700)
    assert.equal(mode(path.join(dir, 'logs')), 0o700)
    const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
    assert.deepEqual(
      files.map((f) => f.name).sort().map((n) => n.replace(/\d{4}-\d{2}-\d{2}/, 'DATE')),
      ['activity-DATE.jsonl', 'config.json', 'history.json', 'memory.json', 'reminders.json', 'usage.json'],
    )
    for (const f of files) assert.equal(mode(path.join(f.parentPath, f.name)), 0o600, f.name)
  })

  it('When the configuration file was broken by hand, the process still starts and the broken file is kept', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(path.join(tmp.dir, 'config.json'), '{ "panel": { "port": 9000, ')
    const config = new ConfigStore(tmp.dir)
    assert.equal(config.get().panel.port, 28765)
    assert.ok(fs.readdirSync(tmp.dir).some((f) => f.startsWith('config.json.corrupt-')))
  })

  it('Fields of the wrong type in the configuration fall back to their defaults, and the other fields are kept', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(
      path.join(tmp.dir, 'config.json'),
      JSON.stringify({
        panel: { port: 'abc', password: 'keep-me' },
        bot: { name: 'has space', aliases: 'not-a-list', limits: { maxSteps: 9999 }, wake: { mode: 'sometimes' } },
        providers: [{ id: 'ok', kind: 'openai-chat', baseUrl: 'https://x.example/v1', apiKey: 'k', model: 'm' }, { id: 'bad', kind: 'nope' }],
        activeProviderId: 'bad',
      }),
    )
    const c = new ConfigStore(tmp.dir).get()
    assert.equal(c.panel.port, 28765)
    assert.equal(c.panel.password, 'keep-me')
    assert.equal(c.bot.name, 'Alu')
    assert.deepEqual(c.bot.aliases, [])
    assert.equal(c.bot.limits.maxSteps, 500)
    assert.equal(c.bot.wake.mode, 'mention')
    assert.deepEqual(c.providers.map((p) => p.id), ['ok'])
    assert.equal(c.activeProviderId, 'ok')
  })

  it('An old configuration (one model per provider) is converted to the new format: the old model becomes the first model of that provider, and calls use exactly the same settings as before; the original file is kept', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const file = path.join(tmp.dir, 'config.json')
    const old = JSON.stringify({
      version: 1,
      panel: { password: 'keep-me', sessionSecret: 'keep-this-too' },
      providers: [
        {
          id: 'main',
          label: 'Main',
          kind: 'openai-chat',
          baseUrl: 'https://api.example.com/v1',
          apiKey: 'sk-old-openai-key-123456',
          model: 'gpt-old',
          maxOutputTokens: 2000,
          temperature: 0.3,
          timeoutMs: 90_000,
          extraHeaders: { 'x-team': 'gtnh' },
          extraBody: { reasoning_effort: 'low' },
          options: { maxTokensField: 'max_completion_tokens', systemRole: 'developer' },
        },
        { id: 'ant', label: 'Spare', kind: 'anthropic-messages', baseUrl: 'https://gateway.example', apiKey: 'sk-old-ant-key-654321', model: 'claude-old', options: { authStyle: 'bearer', promptCaching: false } },
      ],
      activeProviderId: 'ant',
    })
    fs.writeFileSync(file, old, { mode: 0o600 })

    const store = new ConfigStore(tmp.dir)
    const c = store.get()
    assert.equal(c.version, 3)
    // What stays with the provider is what a provider has only one of; what belongs to a model moved to the model
    assert.deepEqual(c.providers[0], {
      id: 'main',
      label: 'Main',
      kind: 'openai-chat',
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-old-openai-key-123456',
      extraHeaders: { 'x-team': 'gtnh' },
      models: [
        { id: 'm1', name: 'gpt-old', label: '', maxOutputTokens: 2000, temperature: 0.3, timeoutMs: 90_000, extraBody: { reasoning_effort: 'low' }, options: { maxTokensField: 'max_completion_tokens', systemRole: 'developer' } },
      ],
    })
    // Which request header the key goes into is a matter of this provider's API and stays with the provider; the
    // cache switch goes with the model
    assert.deepEqual([c.providers[1]!.options, c.providers[1]!.models], [{ authStyle: 'bearer' }, [{ id: 'm1', name: 'claude-old', label: '', options: { promptCaching: false } }]])
    assert.deepEqual([c.activeProviderId, c.activeModelId], ['ant', 'm1'])
    // The talk line had no choice of its own: the same as what was chosen before
    assert.deepEqual([c.talkProviderId, c.talkModelId], ['ant', 'm1'])
    // The configuration given to the model layer is the same as the entry before the migration
    assert.deepEqual(store.activeProvider(), {
      id: 'ant',
      label: 'Spare',
      kind: 'anthropic-messages',
      baseUrl: 'https://gateway.example',
      apiKey: 'sk-old-ant-key-654321',
      model: 'claude-old',
      options: { authStyle: 'bearer', promptCaching: false },
    })

    // The file is in the new format; a copy of the original was kept with the same tight permissions
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.deepEqual([saved.version, saved.providers[0].model, saved.providers[0].models[0].name, saved.panel.password], [3, undefined, 'gpt-old', 'keep-me'])
    assert.equal(fs.readFileSync(`${file}.v1.bak`, 'utf8'), old)
    assert.equal(fs.statSync(`${file}.v1.bak`).mode & 0o777, 0o600)
    // Started once more: it is in the new format already, and the copy isn't touched again
    fs.writeFileSync(`${file}.v1.bak`, 'untouched')
    assert.deepEqual(new ConfigStore(tmp.dir).get(), c)
    assert.equal(fs.readFileSync(`${file}.v1.bak`, 'utf8'), 'untouched')
  })

  it("A configuration from when there was only one line gets the talk line's settings: both lines use the model chosen before, and the talk line has its own step limit and compaction threshold; the original file is kept; an old persona the owner edited is cleared, saying where the original is", (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const file = path.join(tmp.dir, 'config.json')
    const providers = [
      { id: 'main', label: 'Main', kind: 'openai-chat', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-key-123456', models: [{ id: 'a', name: 'gpt-a', label: '' }, { id: 'b', name: 'gpt-b', label: 'Fast' }] },
      { id: 'ant', label: 'Spare', kind: 'anthropic-messages', baseUrl: 'https://api.anthropic.example', apiKey: 'sk-ant-key-654321', models: [{ id: 'c', name: 'claude-c', label: '' }] },
    ]
    const old = JSON.stringify({
      version: 2,
      panel: { password: 'keep-me', sessionSecret: 'keep-this-too' },
      bot: { name: 'Alu', owners: ['Steve'], systemPrompt: 'You are {{name}}. Players only see what you say with say. Work goes through tasks.', limits: { maxSteps: 80, historyTokenThreshold: 200_000 } },
      providers,
      activeProviderId: 'main',
      activeModelId: 'b',
    })
    fs.writeFileSync(file, old, { mode: 0o600 })

    const store = new ConfigStore(tmp.dir)
    const c = store.get()
    assert.equal(c.version, 3)
    assert.deepEqual([c.activeProviderId, c.activeModelId, c.talkProviderId, c.talkModelId], ['main', 'b', 'main', 'b'])
    assert.deepEqual([store.lineProvider('talk')?.model, store.lineProvider('work')?.model], ['gpt-b', 'gpt-b'])
    // The old limits are the work line's and stay as they are; the two of the talk line get defaults
    assert.deepEqual([c.bot.limits.maxSteps, c.bot.limits.historyTokenThreshold, c.bot.limits.talkMaxSteps, c.bot.limits.talkHistoryTokenThreshold], [80, 200_000, 20, 120_000])
    assert.deepEqual(c.bot.owners, ['Steve'])
    // The old persona is the whole core prompt from before there were two lines and can't serve as the talk line's
    // speaking style: it is cleared, stating which copy has the original
    assert.equal(c.bot.systemPrompt, '')
    assert.equal(store.upgradeNotes.length, 1)
    assert.match(store.upgradeNotes[0]!, /so it was cleared and the default style is used\. The original \(\d+ characters\) is kept in bot\.systemPrompt in .*config\.json\.v2\.bak/)
    // A copy of the original file was kept with tight permissions; the current file is in the new format
    assert.equal(fs.readFileSync(`${file}.v2.bak`, 'utf8'), old)
    assert.equal(fs.statSync(`${file}.v2.bak`).mode & 0o777, 0o600)
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).version, 3)
    // Started once more: it is in the new format already, the copy isn't touched again, and there is nothing to tell
    fs.writeFileSync(`${file}.v2.bak`, 'untouched')
    const again = new ConfigStore(tmp.dir)
    assert.deepEqual(again.get(), c)
    assert.deepEqual(again.upgradeNotes, [])
    assert.equal(fs.readFileSync(`${file}.v2.bak`, 'utf8'), 'untouched')

    // After that each line chooses for itself; when the provider chosen for the talk line is deleted, it goes back to
    // the same as the work line
    again.update((draft) => {
      draft.talkProviderId = 'ant'
      draft.talkModelId = 'c'
    })
    assert.deepEqual([again.lineProvider('talk')?.model, again.lineProvider('work')?.model], ['claude-c', 'gpt-b'])
    again.update((draft) => {
      draft.providers = draft.providers.filter((p) => p.id !== 'ant')
    })
    assert.deepEqual([again.get().talkProviderId, again.get().talkModelId, again.lineProvider('talk')?.model], ['main', 'b', 'gpt-b'])
  })

  it("An old configuration whose persona wasn't changed: there is nothing to explain; an entirely new data directory keeps no copy", (t) => {
    const tmp = tmpDir()
    const fresh = tmpDir()
    t.onTestFinished(tmp.cleanup)
    t.onTestFinished(fresh.cleanup)
    fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ version: 2, bot: { systemPrompt: '' } }))
    assert.deepEqual(new ConfigStore(tmp.dir).upgradeNotes, [])
    assert.ok(fs.existsSync(path.join(tmp.dir, 'config.json.v2.bak')))
    new ConfigStore(fresh.dir)
    assert.deepEqual(fs.readdirSync(fresh.dir), ['config.json'])
  })

  it("The model in use no longer exists (the configuration was edited by hand and broken): the first one of the provider is used; one broken model doesn't take the whole provider and its key with it", (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(
      path.join(tmp.dir, 'config.json'),
      JSON.stringify({
        version: 2,
        providers: [{ id: 'main', label: 'Main', kind: 'openai-chat', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-key-123456', models: [{ id: 'a', name: 'gpt-a' }, { id: 'b', name: '' }, { id: 'c', name: 'gpt-c', label: 'Alternative' }] }],
        activeProviderId: 'main',
        activeModelId: 'gone',
      }),
    )
    const store = new ConfigStore(tmp.dir)
    assert.deepEqual(store.get().providers[0]!.models.map((m) => [m.id, m.name, m.label]), [['a', 'gpt-a', ''], ['c', 'gpt-c', 'Alternative']])
    assert.deepEqual([store.get().activeModelId, store.activeProvider()?.model, store.activeProvider()?.apiKey], ['a', 'gpt-a', 'sk-key-123456'])
  })

  it("Skin: none by default; the stored account name and signed textures are read back unchanged; with one missing, an invalid account name, something other than base64 or longer than the body's limit it counts as none", (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    assert.equal(new ConfigStore(tmp.dir).get().bot.skin, null)
    const skin = { account: 'Notch', value: 'eyJ0ZXh0dXJlcyI6e319', signature: 'c2lnbmVk/+==' }
    const read = (s: unknown) => {
      fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ bot: { name: 'Lua', skin: s } }))
      return new ConfigStore(tmp.dir).get().bot
    }
    assert.deepEqual(read(skin).skin, skin)
    assert.deepEqual(read({ ...skin, account: ' Notch ', value: ` ${skin.value}\n` }).skin, skin)
    for (const bad of [
      'Notch',
      { account: 'Notch', value: skin.value },
      { ...skin, account: 'has space' },
      { ...skin, account: 'x'.repeat(17) },
      { ...skin, value: 'not base64!' },
      { ...skin, signature: '' },
      { ...skin, value: 'A'.repeat(16_001) },
      { ...skin, signature: 'A'.repeat(2001) },
    ]) {
      const bot = read(bad)
      assert.deepEqual([bot.skin, bot.name], [null, 'Lua'], JSON.stringify(bad).slice(0, 80))
    }
  })

  it("How long it listens for a reply is 5 minutes by default; the key is still conversationWindowSec from when it was a fixed conversation window, so a value already in the configuration file isn't touched and now means that (0: it does not listen)", (t) => {
    const fresh = tmpDir()
    const existing = tmpDir()
    t.onTestFinished(fresh.cleanup)
    t.onTestFinished(existing.cleanup)
    assert.equal(new ConfigStore(fresh.dir).get().bot.wake.conversationWindowSec, 300)
    // An earlier version had a default of 60 seconds and had written 60 into the config file: the owner didn't choose
    // it, and it isn't changed for him either
    fs.writeFileSync(path.join(existing.dir, 'config.json'), JSON.stringify({ bot: { wake: { mode: 'mention', conversationWindowSec: 60 } } }))
    assert.equal(new ConfigStore(existing.dir).get().bot.wake.conversationWindowSec, 60)
  })

  it("By default a turn calls the model at most 60 times (a goal of looking up recipes and finding materials takes many steps, and what arrives during work goes into the same turn); a value already in the configuration file isn't touched", (t) => {
    const fresh = tmpDir()
    const existing = tmpDir()
    t.onTestFinished(fresh.cleanup)
    t.onTestFinished(existing.cleanup)
    assert.equal(new ConfigStore(fresh.dir).get().bot.limits.maxSteps, 60)
    fs.writeFileSync(path.join(existing.dir, 'config.json'), JSON.stringify({ bot: { limits: { maxSteps: 16 } } }))
    assert.equal(new ConfigStore(existing.dir).get().bot.limits.maxSteps, 16)
  })

  it('Environment variables override the addresses of the panel and the bridge without being written back to the configuration file', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const config = new ConfigStore(
      tmp.dir,
      overridesFromEnv({ AIPLAYER_PANEL_HOST: '0.0.0.0', AIPLAYER_PANEL_PORT: '9001', AIPLAYER_BRIDGE_PORT: '26000', AIPLAYER_BRIDGE_TOKEN_FILE: '/tmp/token.txt' }),
    )
    assert.deepEqual(config.panelAddress(), { host: '0.0.0.0', port: 9001 })
    assert.equal(config.bridgeSettings().port, 26000)
    assert.equal(config.bridgeSettings().tokenFile, '/tmp/token.txt')
    assert.equal(config.bridgeSettings().host, '127.0.0.1')
    const onDisk = JSON.parse(fs.readFileSync(path.join(tmp.dir, 'config.json'), 'utf8'))
    assert.equal(onDisk.panel.port, 28765)
    // By default as in a production deployment: port 25590, and the token file has no default (without one it doesn't
    // connect)
    assert.equal(onDisk.bridge.port, 25590)
    assert.equal(onDisk.bridge.tokenFile, '')
  })

  it('The mask of a key shows only the prefix and the last four characters, and nothing at all of a short one', () => {
    assert.equal(maskSecret('sk-abcdefghijklmnop1234'), 'sk-…1234')
    assert.equal(maskSecret('abcdefghijklmnop9999'), '…9999')
    assert.equal(maskSecret('short'), '…')
    assert.equal(maskSecret(''), '')
  })
})

describe('memory, history, usage', () => {
  it('Memory is still there after a restart; when the total length limit would be exceeded, the write is refused', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const a = new MemoryStore(tmp.dir, () => 50)
    a.set('home:base', '(0,64,0) storage')
    assert.throws(() => a.set('long', 'x'.repeat(60)), /memory is full/)
    // When an existing key is overwritten, the old content isn't counted
    a.set('home:base', 'y'.repeat(40), new Date(2026, 11, 21, 12).getTime())
    const b = new MemoryStore(tmp.dir, () => 50)
    assert.deepEqual(b.list().map((n) => [n.key, n.text]), [['home:base', 'y'.repeat(40)]])
    assert.deepEqual(b.lines(), [{ key: 'home:base', line: `- home:base (2026-12-21): ${'y'.repeat(40)}` }])
    // Old notes without a recorded time have no date
    b.set('home:base', 'z', 0)
    assert.deepEqual(b.lines(), [{ key: 'home:base', line: '- home:base: z' }])
  })

  it('The history is still there after a restart, and the turn numbers go on from there', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const a = new HistoryStore(tmp.dir)
    a.appendTurn({ id: a.newTurnId(), startedAt: 5, messages: [{ role: 'user', content: [{ type: 'text', text: 'one' }] }] })
    a.replace('summary so far', a.get().turns)
    const b = new HistoryStore(tmp.dir)
    assert.equal(b.get().summary, 'summary so far')
    assert.equal(b.get().turns.length, 1)
    assert.equal(b.newTurnId(), 2)
    b.clear()
    assert.deepEqual([new HistoryStore(tmp.dir).get().summary, new HistoryStore(tmp.dir).get().turns.length], ['', 0])
  })

  it('Usage adds up by day and starts from zero on a new day', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const day1 = new Date(2026, 10, 10, 23, 50).getTime()
    const day2 = new Date(2026, 10, 11, 0, 10).getTime()
    const u = new UsageStore(tmp.dir)
    u.add({ inputTokens: 1000, outputTokens: 100, cacheReadTokens: 800 }, day1)
    u.add({ inputTokens: 500, outputTokens: 50 }, day1)
    assert.deepEqual(u.today(day1), { calls: 2, inputTokens: 1500, outputTokens: 150, cacheReadTokens: 800, cacheWriteTokens: 0 })
    assert.equal(u.todayTokens(day1), 1650)
    assert.equal(u.todayTokens(day2), 0)
    assert.equal(new UsageStore(tmp.dir).todayTokens(day1), 1650)
  })

  it('After a restart the activity log still has the earlier entries, and the numbers go on from there', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const a = new ActivityLog(tmp.dir)
    a.add({ kind: 'chat', who: 'Steve', text: 'hello' })
    a.add({ kind: 'say', who: 'Alu', text: 'hi' })
    const b = new ActivityLog(tmp.dir)
    assert.deepEqual(b.recent().map((e) => e.text), ['hello', 'hi'])
    assert.equal(b.add({ kind: 'info', text: 'after restart' }).id, 3)
    assert.deepEqual(b.recent(2).map((e) => e.text), ['after restart'])
  })
})

describe('manuals', () => {
  /** A temporary directory of "default manuals" and a temporary data directory. */
  function setup(t: { onTestFinished(fn: () => void): void }) {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const defaults = path.join(tmp.dir, 'shipped')
    const mine = path.join(tmp.dir, 'data', 'manuals')
    fs.mkdirSync(defaults)
    fs.writeFileSync(path.join(defaults, 'blueprint.md'), 'Before building from a blueprint.\n\n# Preparation\ncheck_blueprint first.\n')
    fs.writeFileSync(path.join(defaults, 'travel.md'), '\nWhen going somewhere.\n\nTeleport first when you cannot walk there.\n')
    return { tmp, defaults, mine, store: new ManualStore(defaults, mine) }
  }

  for (const lang of ['zho', 'eng'] as const) it(`The default manuals shipped with the code (${lang}): all those required are there, the first line of each is "when to read", and an edited copy of each can be saved`, (t) => {
    setFallbackLanguage(lang)
    t.onTestFinished(() => setFallbackLanguage('eng'))
    const shipped = new ManualStore(DEFAULT_MANUALS_DIR, path.join(DEFAULT_MANUALS_DIR, 'no-such-user-dir')).list()
    const names = shipped.map((m) => m.name)
    for (const name of ['blueprint', 'crafting', 'containers', 'terrain', 'travel', 'quests']) assert.ok(names.includes(name), `${name} is shipped`)
    for (const m of shipped) {
      assert.equal(m.source, 'default')
      assert.ok(m.summary.length >= 8 && m.summary.length <= MANUAL_SUMMARY_MAX_CHARS, `${m.name} starts with a one-line "when to read": ${m.summary}`)
      assert.equal(m.summary.startsWith('#'), false, `${m.name}: the first line is a sentence, not a heading`)
      assert.ok(m.body.length > 100 && m.body.length <= MANUAL_BODY_MAX_CHARS, `${m.name} body is ${m.body.length} chars`)
      const mine = setup(t).store
      mine.save({ name: m.name, summary: m.summary, body: `${m.body}\n${'x'.repeat(2000)}` })
      assert.equal(mine.get(m.name)?.source, 'user')
    }
  })

  it('The first line of the file is "when to read" and the rest is the text; default manuals and the owner\'s are listed together, the owner\'s new ones after the others', (t) => {
    const s = setup(t)
    assert.deepEqual(s.store.list(), [
      { name: 'blueprint', summary: 'Before building from a blueprint.', body: '# Preparation\ncheck_blueprint first.', source: 'default', overridesDefault: false },
      { name: 'travel', summary: 'When going somewhere.', body: 'Teleport first when you cannot walk there.', source: 'default', overridesDefault: false },
    ])
    s.store.save({ name: 'base-layout', summary: 'When looking for the storage or machines in the base.', body: 'The storage is around (100,64,200).' })
    assert.deepEqual(s.store.list().map((m) => [m.name, m.source]), [['blueprint', 'default'], ['travel', 'default'], ['base-layout', 'user']])
    assert.equal(s.store.get('base-layout')?.body, 'The storage is around (100,64,200).')
    // In the data directory, readable only by the owner like the other data files
    assert.equal(mode(path.join(s.mine, 'base-layout.md')), 0o600)
    assert.equal(mode(s.mine), 0o700)
  })

  it("The owner wrote a manual with the name of a default one: the owner's is what is read; when it is deleted, the default one is back", (t) => {
    const s = setup(t)
    const saved = s.store.save({ name: 'blueprint', summary: 'Before building a house (the rules of our server).', body: 'Always ask me first.' })
    assert.equal(saved.overridesDefault, true)
    assert.deepEqual(s.store.get('blueprint'), { name: 'blueprint', summary: 'Before building a house (the rules of our server).', body: 'Always ask me first.', source: 'user', overridesDefault: true })
    assert.deepEqual(s.store.list().map((m) => m.name), ['blueprint', 'travel'])
    // The default one is untouched
    assert.equal(s.store.defaults().find((m) => m.name === 'blueprint')?.body, '# Preparation\ncheck_blueprint first.')

    assert.equal(s.store.remove('blueprint'), true)
    assert.equal(s.store.get('blueprint')?.source, 'default')
    assert.equal(s.store.get('blueprint')?.body, '# Preparation\ncheck_blueprint first.')
    // The default manual itself can't be deleted
    assert.equal(s.store.remove('blueprint'), false)
    assert.equal(fs.existsSync(path.join(s.defaults, 'blueprint.md')), true)
  })

  it("A manual name with a path, a dot or a space can be neither saved nor deleted: files outside the data directory aren't affected", (t) => {
    const s = setup(t)
    const outside = path.join(s.tmp.dir, 'data', 'config.md')
    fs.mkdirSync(path.dirname(outside), { recursive: true })
    fs.writeFileSync(outside, 'keep me')
    for (const name of ['../config', '..', 'a/b', 'a\\b', '.hidden', 'has space', 'x.md', '', 'a'.repeat(41)]) {
      assert.throws(() => s.store.save({ name, summary: 's', body: 'b' }), ManualError, `save "${name}"`)
      assert.throws(() => s.store.remove(name), ManualError, `remove "${name}"`)
    }
    assert.equal(fs.readFileSync(outside, 'utf8'), 'keep me')
    // Nothing was written
    assert.deepEqual(fs.readdirSync(path.join(s.tmp.dir, 'data')), ['config.md'])
  })

  it('A manual without "when to read", with empty text or too long can\'t be saved; two names that differ only in case can\'t exist side by side', (t) => {
    const s = setup(t)
    assert.throws(() => s.store.save({ name: 'base', summary: '  ', body: 'Text' }), /when to read/)
    assert.throws(() => s.store.save({ name: 'base', summary: 'When looking for the storage', body: '   ' }), /The text of the manual cannot be empty/)
    assert.throws(() => s.store.save({ name: 'base', summary: 'When looking for the storage', body: '长'.repeat(MANUAL_BODY_MAX_CHARS + 1) }), /can be at most/)
    assert.throws(() => s.store.save({ name: 'Blueprint', summary: 'When building a house', body: 'Text' }), /There is already a manual named "blueprint"/)
    assert.deepEqual(s.store.list().map((m) => m.name), ['blueprint', 'travel'])
    // Finding ignores case and an extra extension
    assert.equal(s.store.get('Blueprint.md')?.name, 'blueprint')
  })
})

describe('reminders', () => {
  it('It fires once when due and then disappears from the list', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const fired: Reminder[] = []
    const s = new ReminderScheduler(new ReminderStore(tmp.dir), (r) => fired.push(r))
    s.start()
    t.onTestFinished(() => s.stop())
    s.add(Date.now() + 60, 'Look at the furnace')
    s.add(Date.now() + 3_600_000, 'Something an hour later')
    assert.equal(fired.length, 0)
    await waitFor('reminder fired', () => fired.length === 1)
    assert.equal(fired[0]!.note, 'Look at the furnace')
    await sleep(100)
    assert.equal(fired.length, 1)
    assert.deepEqual(s.list().map((r) => r.note), ['Something an hour later'])
  })

  it('Not lost when the process restarts: those not yet due keep waiting, and those that became due during the restart fire right after the start', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    // The previous process registered two reminders and exited
    const before = new ReminderStore(tmp.dir)
    before.add(Date.now() - 5000, 'Due during the restart')
    before.add(Date.now() + 3_600_000, 'Not due yet')

    const fired: Reminder[] = []
    const s = new ReminderScheduler(new ReminderStore(tmp.dir), (r) => fired.push(r))
    s.start()
    t.onTestFinished(() => s.stop())
    await waitFor('overdue reminder fired', () => fired.length === 1)
    assert.equal(fired[0]!.note, 'Due during the restart')
    assert.deepEqual(new ReminderStore(tmp.dir).list().map((r) => r.note), ['Not due yet'])
  })

  it("Which line set it is noted on the reminder and survives a restart: when due, the work line's go to the work line, while the talk line's and those from before, which didn't note a line, go to the talk line", async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    // In the previous process the work line set one and the talk line set one; another is left from before both lines
    // could set them (without line in the file)
    const before = new ReminderScheduler(new ReminderStore(tmp.dir), () => undefined)
    before.add(Date.now() - 3000, 'Fetch the shafts from the extruder', 'work')
    before.add(Date.now() - 2000, 'Ask Steve', 'talk')
    before.add(Date.now() - 1000, 'Left from before')
    const fired: Reminder[] = []
    const s = new ReminderScheduler(new ReminderStore(tmp.dir), (r) => fired.push(r))
    s.start()
    t.onTestFinished(() => s.stop())
    await waitFor('the three overdue reminders fired', () => fired.length === 3)
    assert.deepEqual(
      fired.map((r) => {
        const event = reminderEvent(r, 1000)
        return [r.note, lineOf(event), event]
      }),
      [
        ['Fetch the shafts from the extruder', 'work', { type: 'reminder', time: 1000, note: 'Fetch the shafts from the extruder', line: 'work' }],
        ['Ask Steve', 'talk', { type: 'reminder', time: 1000, note: 'Ask Steve', line: 'talk' }],
        ['Left from before', 'talk', { type: 'reminder', time: 1000, note: 'Left from before' }],
      ],
    )
  })
})
