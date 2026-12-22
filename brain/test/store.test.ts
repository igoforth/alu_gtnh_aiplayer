import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { lineOf } from '../src/agent/lines.ts'
import { ReminderScheduler, reminderEvent } from '../src/agent/reminders.ts'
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

describe('数据目录', () => {
  it('目录权限 700，里面每个文件权限 600', (t) => {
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

  it('配置文件被手改坏时，进程照样能起来，坏文件留底', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(path.join(tmp.dir, 'config.json'), '{ "panel": { "port": 9000, ')
    const config = new ConfigStore(tmp.dir)
    assert.equal(config.get().panel.port, 28765)
    assert.ok(fs.readdirSync(tmp.dir).some((f) => f.startsWith('config.json.corrupt-')))
  })

  it('配置里类型不对的字段退回默认值，其余字段保留', (t) => {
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

  it('旧配置（一个服务商只有一个模型）自动转成新格式：原来的模型成了这个服务商下面的第一个模型，调用时用的设置和以前一模一样；原文件留了底', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const file = path.join(tmp.dir, 'config.json')
    const old = JSON.stringify({
      version: 1,
      panel: { password: 'keep-me', sessionSecret: 'keep-this-too' },
      providers: [
        {
          id: 'main',
          label: '主力',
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
        { id: 'ant', label: '备用', kind: 'anthropic-messages', baseUrl: 'https://gateway.example', apiKey: 'sk-old-ant-key-654321', model: 'claude-old', options: { authStyle: 'bearer', promptCaching: false } },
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
      label: '主力',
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
      label: '备用',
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

  it('只有一条线时的配置自动补上对话线的那几项：两条线用的都是原来选的模型，对话线有自己的步数上限和历史压缩阈值；原文件留了底；主人改过的旧人设清空并说明原文在哪', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const file = path.join(tmp.dir, 'config.json')
    const providers = [
      { id: 'main', label: '主力', kind: 'openai-chat', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-key-123456', models: [{ id: 'a', name: 'gpt-a', label: '' }, { id: 'b', name: 'gpt-b', label: '快的' }] },
      { id: 'ant', label: '备用', kind: 'anthropic-messages', baseUrl: 'https://api.anthropic.example', apiKey: 'sk-ant-key-654321', models: [{ id: 'c', name: 'claude-c', label: '' }] },
    ]
    const old = JSON.stringify({
      version: 2,
      panel: { password: 'keep-me', sessionSecret: 'keep-this-too' },
      bot: { name: 'Alu', owners: ['Steve'], systemPrompt: '你是 {{name}}。玩家只能看到你用 say 说的话。干活靠任务。', limits: { maxSteps: 80, historyTokenThreshold: 200_000 } },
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
    assert.match(store.upgradeNotes[0]!, /已经清空、改用默认风格。原文（\d+ 字）留在 .*config\.json\.v2\.bak 的 bot\.systemPrompt 里/)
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

  it('没改过人设的旧配置升上来：没有要说明的事；全新的数据目录不留底', (t) => {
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

  it('当前用的模型不在了（手改配置改坏了）：改用这个服务商下面的第一个；一处写坏的模型不连累整个服务商和它的 key', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(
      path.join(tmp.dir, 'config.json'),
      JSON.stringify({
        version: 2,
        providers: [{ id: 'main', label: '主力', kind: 'openai-chat', baseUrl: 'https://api.example.com/v1', apiKey: 'sk-key-123456', models: [{ id: 'a', name: 'gpt-a' }, { id: 'b', name: '' }, { id: 'c', name: 'gpt-c', label: '备选' }] }],
        activeProviderId: 'main',
        activeModelId: 'gone',
      }),
    )
    const store = new ConfigStore(tmp.dir)
    assert.deepEqual(store.get().providers[0]!.models.map((m) => [m.id, m.name, m.label]), [['a', 'gpt-a', ''], ['c', 'gpt-c', '备选']])
    assert.deepEqual([store.get().activeModelId, store.activeProvider()?.model, store.activeProvider()?.apiKey], ['a', 'gpt-a', 'sk-key-123456'])
  })

  it('皮肤：默认没有；存着的账号名和签过名的 textures 原样读回；缺一样、账号名不合法、不是 base64、超过身体的长度上限的都当没有', (t) => {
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

  it('对话窗口默认 5 分钟（说过话以后隔一两分钟再说，不用再叫名字）；配置文件里已经存着的值不动', (t) => {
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

  it('每轮最多调模型的次数默认 60（查配方、找材料的目标要走很多步，干活时新到的话也接在这一轮里）；配置文件里已经存着的值不动', (t) => {
    const fresh = tmpDir()
    const existing = tmpDir()
    t.onTestFinished(fresh.cleanup)
    t.onTestFinished(existing.cleanup)
    assert.equal(new ConfigStore(fresh.dir).get().bot.limits.maxSteps, 60)
    fs.writeFileSync(path.join(existing.dir, 'config.json'), JSON.stringify({ bot: { limits: { maxSteps: 16 } } }))
    assert.equal(new ConfigStore(existing.dir).get().bot.limits.maxSteps, 16)
  })

  it('环境变量覆盖面板和 bridge 的地址，但不写回配置文件', (t) => {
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

  it('key 的掩码只露前缀和末四位，短的完全不露', () => {
    assert.equal(maskSecret('sk-abcdefghijklmnop1234'), 'sk-…1234')
    assert.equal(maskSecret('abcdefghijklmnop9999'), '…9999')
    assert.equal(maskSecret('short'), '…')
    assert.equal(maskSecret(''), '')
  })
})

describe('记忆、历史、用量', () => {
  it('记忆重启后还在；超过总长度上限时拒绝写入', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const a = new MemoryStore(tmp.dir, () => 50)
    a.set('home:base', '(0,64,0) 仓库')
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

  it('历史重启后还在，轮的编号接着往下排', (t) => {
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

  it('用量按天累计，换了一天从零开始', (t) => {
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

  it('活动日志重启后能看到之前的记录，编号接着往下排', (t) => {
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

describe('手册', () => {
  /** A temporary directory of "default manuals" and a temporary data directory. */
  function setup(t: { onTestFinished(fn: () => void): void }) {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const defaults = path.join(tmp.dir, 'shipped')
    const mine = path.join(tmp.dir, 'data', 'manuals')
    fs.mkdirSync(defaults)
    fs.writeFileSync(path.join(defaults, 'blueprint.md'), '照图纸盖建筑之前看。\n\n# 准备\n先 check_blueprint。\n')
    fs.writeFileSync(path.join(defaults, 'travel.md'), '\n要去某个地方时看。\n\n走不到就先传送。\n')
    return { tmp, defaults, mine, store: new ManualStore(defaults, mine) }
  }

  it('随代码发布的默认手册：要求的那几本都在，每本第一行是“什么时候看”，正文不超过上限', () => {
    const shipped = new ManualStore(DEFAULT_MANUALS_DIR, path.join(DEFAULT_MANUALS_DIR, 'no-such-user-dir')).list()
    const names = shipped.map((m) => m.name)
    for (const name of ['blueprint', 'crafting', 'containers', 'terrain', 'travel', 'quests']) assert.ok(names.includes(name), `${name} is shipped`)
    for (const m of shipped) {
      assert.equal(m.source, 'default')
      assert.ok(m.summary.length >= 8 && m.summary.length <= MANUAL_SUMMARY_MAX_CHARS, `${m.name} starts with a one-line "when to read": ${m.summary}`)
      assert.equal(m.summary.startsWith('#'), false, `${m.name}: the first line is a sentence, not a heading`)
      assert.ok(m.body.length > 100 && m.body.length <= MANUAL_BODY_MAX_CHARS, `${m.name} body is ${m.body.length} chars`)
    }
  })

  it('文件的第一行是“什么时候看”，其余是正文；默认的和主人写的列在一起，主人新写的排在后面', (t) => {
    const s = setup(t)
    assert.deepEqual(s.store.list(), [
      { name: 'blueprint', summary: '照图纸盖建筑之前看。', body: '# 准备\n先 check_blueprint。', source: 'default', overridesDefault: false },
      { name: 'travel', summary: '要去某个地方时看。', body: '走不到就先传送。', source: 'default', overridesDefault: false },
    ])
    s.store.save({ name: '基地布局', summary: '要在基地里找仓库、机器时看。', body: '仓库在 (100,64,200) 一带。' })
    assert.deepEqual(s.store.list().map((m) => [m.name, m.source]), [['blueprint', 'default'], ['travel', 'default'], ['基地布局', 'user']])
    assert.equal(s.store.get('基地布局')?.body, '仓库在 (100,64,200) 一带。')
    // In the data directory, readable only by the owner like the other data files
    assert.equal(mode(path.join(s.mine, '基地布局.md')), 0o600)
    assert.equal(mode(s.mine), 0o700)
  })

  it('主人写了一本和默认手册同名的：读到的是主人的；删掉主人的那本，默认的就回来了', (t) => {
    const s = setup(t)
    const saved = s.store.save({ name: 'blueprint', summary: '盖房子之前看（我们服的规矩）。', body: '一律先问我。' })
    assert.equal(saved.overridesDefault, true)
    assert.deepEqual(s.store.get('blueprint'), { name: 'blueprint', summary: '盖房子之前看（我们服的规矩）。', body: '一律先问我。', source: 'user', overridesDefault: true })
    assert.deepEqual(s.store.list().map((m) => m.name), ['blueprint', 'travel'])
    // The default one is untouched
    assert.equal(s.store.defaults().find((m) => m.name === 'blueprint')?.body, '# 准备\n先 check_blueprint。')

    assert.equal(s.store.remove('blueprint'), true)
    assert.equal(s.store.get('blueprint')?.source, 'default')
    assert.equal(s.store.get('blueprint')?.body, '# 准备\n先 check_blueprint。')
    // The default manual itself can't be deleted
    assert.equal(s.store.remove('blueprint'), false)
    assert.equal(fs.existsSync(path.join(s.defaults, 'blueprint.md')), true)
  })

  it('手册名带路径、带点、带空格的一律存不进去也删不到：数据目录外面的文件不受影响', (t) => {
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

  it('没写“什么时候看”、正文是空的或者太长的手册存不进去；名字只差大小写的不能并存', (t) => {
    const s = setup(t)
    assert.throws(() => s.store.save({ name: 'base', summary: '  ', body: '正文' }), /什么时候看/)
    assert.throws(() => s.store.save({ name: 'base', summary: '找仓库时看', body: '   ' }), /正文不能是空的/)
    assert.throws(() => s.store.save({ name: 'base', summary: '找仓库时看', body: '长'.repeat(MANUAL_BODY_MAX_CHARS + 1) }), /最长/)
    assert.throws(() => s.store.save({ name: 'Blueprint', summary: '盖房子时看', body: '正文' }), /已经有一本叫“blueprint”/)
    assert.deepEqual(s.store.list().map((m) => m.name), ['blueprint', 'travel'])
    // Finding ignores case and an extra extension
    assert.equal(s.store.get('Blueprint.md')?.name, 'blueprint')
  })
})

describe('提醒', () => {
  it('到点触发一次，然后从清单里消失', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const fired: Reminder[] = []
    const s = new ReminderScheduler(new ReminderStore(tmp.dir), (r) => fired.push(r))
    s.start()
    t.onTestFinished(() => s.stop())
    s.add(Date.now() + 60, '看看熔炉')
    s.add(Date.now() + 3_600_000, '一小时后的事')
    assert.equal(fired.length, 0)
    await waitFor('reminder fired', () => fired.length === 1)
    assert.equal(fired[0]!.note, '看看熔炉')
    await sleep(100)
    assert.equal(fired.length, 1)
    assert.deepEqual(s.list().map((r) => r.note), ['一小时后的事'])
  })

  it('进程重启不丢：没到点的继续等，重启期间过点的启动后立刻触发', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    // The previous process registered two reminders and exited
    const before = new ReminderStore(tmp.dir)
    before.add(Date.now() - 5000, '重启期间到点的')
    before.add(Date.now() + 3_600_000, '还没到点的')

    const fired: Reminder[] = []
    const s = new ReminderScheduler(new ReminderStore(tmp.dir), (r) => fired.push(r))
    s.start()
    t.onTestFinished(() => s.stop())
    await waitFor('overdue reminder fired', () => fired.length === 1)
    assert.equal(fired[0]!.note, '重启期间到点的')
    assert.deepEqual(new ReminderStore(tmp.dir).list().map((r) => r.note), ['还没到点的'])
  })

  it('哪条线定的记在提醒上，重启不丢：到点时干活线定的交给干活线，对话线定的、还有以前没记是哪条线的交给对话线', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    // In the previous process the work line set one and the talk line set one; another is left from before both lines
    // could set them (without line in the file)
    const before = new ReminderScheduler(new ReminderStore(tmp.dir), () => undefined)
    before.add(Date.now() - 3000, '去压模机取柄', 'work')
    before.add(Date.now() - 2000, '问问 Steve', 'talk')
    before.add(Date.now() - 1000, '以前留下的')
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
        ['去压模机取柄', 'work', { type: 'reminder', time: 1000, note: '去压模机取柄', line: 'work' }],
        ['问问 Steve', 'talk', { type: 'reminder', time: 1000, note: '问问 Steve', line: 'talk' }],
        ['以前留下的', 'talk', { type: 'reminder', time: 1000, note: '以前留下的' }],
      ],
    )
  })
})
