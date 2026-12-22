// A managed squad member's config (store/identity.ts): made once from its identity and the leader's settings, and
// changed afterwards only by what the identity says anew.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { ConfigStore, defaultConfig } from '../src/store/config.ts'
import type { BotSkin, BrainConfig } from '../src/store/config.ts'
import { readIdentity, seedIdentity } from '../src/store/identity.ts'
import type { SkinAnswer } from '../src/store/identity.ts'
import { tmpDir } from './helpers.ts'

type T = { onTestFinished(fn: () => void): void }

const VALUE = Buffer.from(JSON.stringify({ textures: { SKIN: { url: 'http://textures.minecraft.net/texture/abc' } } })).toString('base64')
const skinOf = (account: string): BotSkin => ({ account, value: VALUE, signature: 'c2ln' })

function setup(t: T) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  const leaderDir = path.join(tmp.dir, 'leader')
  const dataDir = path.join(tmp.dir, 'beta')
  fs.mkdirSync(leaderDir)
  fs.mkdirSync(dataDir)
  const leader: BrainConfig = defaultConfig()
  leader.panel.password = 'the-leaders-password'
  leader.panel.sessionSecret = 'the-leaders-secret'
  leader.bridge.tokenFile = '/somewhere/bridge-token.txt'
  leader.providers = [{ id: 'p1', label: 'Main', kind: 'anthropic-messages', baseUrl: 'https://api.example.test', apiKey: 'sk-leader-key', models: [{ id: 'm1', name: 'big', label: '' }, { id: 'm2', name: 'small', label: '' }] }]
  leader.activeProviderId = 'p1'
  leader.activeModelId = 'm1'
  leader.talkProviderId = 'p1'
  leader.talkModelId = 'm2'
  leader.bot.name = 'Alpha'
  leader.bot.aliases = ['Al']
  leader.bot.owners = ['Steve', 'Alex']
  leader.bot.systemPrompt = 'The leader speaks formally.'
  leader.bot.language = 'zho'
  leader.bot.environment = { name: 'test server', rules: 'Stay in the base.' }
  leader.bot.limits.dailyTokenLimit = 123_456
  leader.bot.wake = { mode: 'all', conversationWindowSec: 77 }
  leader.bot.presence = { idleOffline: true, idleMinutes: 9 }
  fs.writeFileSync(path.join(leaderDir, 'config.json'), JSON.stringify(leader))
  const asked: string[] = []
  const answers = new Map<string, SkinAnswer>([['Notch', { ok: true, skin: skinOf('Notch') }], ['jeb_', { ok: true, skin: skinOf('jeb_') }]])
  const logged: string[] = []
  const identity = (content: Record<string, unknown>) => fs.writeFileSync(path.join(dataDir, 'identity.json'), JSON.stringify(content))
  const seed = () =>
    seedIdentity({
      dataDir,
      seedFrom: leaderDir,
      lookUpSkin: async (account) => {
        asked.push(account)
        return answers.get(account) ?? { ok: false, reason: 'unreachable', detail: 'no network in tests' }
      },
      log: (message) => void logged.push(message),
    })
  const config = () => new ConfigStore(dataDir).get()
  return { dataDir, leaderDir, leader, identity, seed, config, asked, answers, logged }
}

describe('a managed member starts from its identity', () => {
  it("a new member's config is the leader's models, keys, owners, language, server, limits and wake, with its own name, job, speaking style and skin", async (t) => {
    const s = setup(t)
    s.identity({ id: 'beta', name: 'Beta', job: 'Mines ores.', style: 'Gruff, few words.', skin: 'Notch', createdAt: 1 })
    assert.deepEqual(await s.seed(), { seeded: true, applied: ['job', 'style', 'skin'] })
    const c = s.config()
    assert.deepEqual(c.providers, s.leader.providers)
    assert.deepEqual([c.activeProviderId, c.activeModelId, c.talkProviderId, c.talkModelId], ['p1', 'm1', 'p1', 'm2'])
    assert.deepEqual(c.bot.owners, ['Steve', 'Alex'])
    assert.equal(c.bot.language, 'zho')
    assert.deepEqual(c.bot.environment, { name: 'test server', rules: 'Stay in the base.' })
    assert.deepEqual(c.bot.limits, s.leader.bot.limits)
    assert.deepEqual(c.bot.wake, { mode: 'all', conversationWindowSec: 77 })
    assert.deepEqual([c.bot.name, c.bot.job, c.bot.systemPrompt, c.bot.skin?.account], ['Beta', 'Mines ores.', 'Gruff, few words.', 'Notch'])
    // Being started is being summoned
    assert.equal(c.bot.wantOnline, true)
    // What is the leader's own stays the leader's: its login, its names, how it reaches the game, when it goes offline
    assert.notEqual(c.panel.password, 'the-leaders-password')
    assert.notEqual(c.panel.sessionSecret, 'the-leaders-secret')
    assert.ok(c.panel.password.length > 0)
    assert.deepEqual([c.bot.aliases, c.bridge.tokenFile, c.bot.presence.idleOffline], [[], '', false])
    assert.equal(fs.statSync(path.join(s.dataDir, 'config.json')).mode & 0o777, 0o600)
  })

  it('nothing is seeded twice: what the owner changed on its panel stays, and the leader changing its own settings changes nothing here', async (t) => {
    const s = setup(t)
    s.identity({ id: 'beta', name: 'Beta', job: 'Mines ores.', style: 'Gruff.', skin: 'Notch' })
    await s.seed()
    const store = new ConfigStore(s.dataDir)
    store.update((c) => {
      c.bot.job = 'Smelts, by the owner.'
      c.bot.owners = ['Steve']
      c.bot.name = 'Bee'
      c.providers[0]!.apiKey = 'sk-its-own-key'
    })
    const password = store.get().panel.password
    fs.writeFileSync(path.join(s.leaderDir, 'config.json'), JSON.stringify({ ...s.leader, providers: [] }))
    assert.deepEqual(await s.seed(), { seeded: false, applied: [] })
    assert.deepEqual(await s.seed(), { seeded: false, applied: [] })
    const c = s.config()
    assert.deepEqual([c.bot.name, c.bot.job, c.bot.systemPrompt, c.bot.owners, c.providers[0]!.apiKey, c.panel.password], ['Bee', 'Smelts, by the owner.', 'Gruff.', ['Steve'], 'sk-its-own-key', password])
    assert.deepEqual(s.asked, ['Notch'])
  })

  it('what the leader set for the next start (pending) is taken over once, and an empty value clears', async (t) => {
    const s = setup(t)
    s.identity({ id: 'beta', name: 'Beta', job: 'Mines ores.', style: 'Gruff.', skin: 'Notch' })
    await s.seed()
    s.identity({ id: 'beta', name: 'Beta', job: 'Mines ores.', style: 'Gruff.', skin: 'Notch', pending: { job: 'Smelts.', skin: 'jeb_' } })
    assert.deepEqual(await s.seed(), { seeded: false, applied: ['job', 'skin'] })
    assert.deepEqual([s.config().bot.job, s.config().bot.systemPrompt, s.config().bot.skin?.account], ['Smelts.', 'Gruff.', 'jeb_'])
    // The same again changes nothing, also after the owner wrote another job on the panel
    new ConfigStore(s.dataDir).update((c) => void (c.bot.job = 'Farms, by the owner.'))
    assert.deepEqual(await s.seed(), { seeded: false, applied: [] })
    assert.equal(s.config().bot.job, 'Farms, by the owner.')
    // The mod may fold it into the identity itself: that is the same wish, not a new one
    s.identity({ id: 'beta', name: 'Beta', job: 'Smelts.', style: 'Gruff.', skin: 'jeb_' })
    assert.deepEqual(await s.seed(), { seeded: false, applied: [] })
    s.identity({ id: 'beta', name: 'Beta', job: 'Smelts.', style: 'Gruff.', skin: 'jeb_', pending: { style: '', skin: '' } })
    assert.deepEqual(await s.seed(), { seeded: false, applied: ['style', 'skin'] })
    assert.deepEqual([s.config().bot.job, s.config().bot.systemPrompt, s.config().bot.skin], ['Farms, by the owner.', '', null])
    assert.deepEqual(s.asked, ['Notch', 'jeb_'])
  })

  it('a skin Mojang cannot be asked about now is asked about again at the next start, and the member starts without it', async (t) => {
    const s = setup(t)
    s.identity({ id: 'beta', name: 'Beta', skin: 'Dinnerbone' })
    assert.deepEqual(await s.seed(), { seeded: true, applied: [] })
    assert.equal(s.config().bot.skin, null)
    assert.match(s.logged.join('\n'), /could not get the skin of the account Dinnerbone for Beta \(unreachable: no network in tests\)/)
    s.answers.set('Dinnerbone', { ok: true, skin: skinOf('Dinnerbone') })
    assert.deepEqual(await s.seed(), { seeded: false, applied: ['skin'] })
    assert.equal(s.config().bot.skin?.account, 'Dinnerbone')
    assert.deepEqual(await s.seed(), { seeded: false, applied: [] })
    assert.deepEqual(s.asked, ['Dinnerbone', 'Dinnerbone'])
  })

  it('a member that ran before identities were kept keeps its config; only a change asked for since is taken over', async (t) => {
    const s = setup(t)
    const store = new ConfigStore(s.dataDir)
    store.update((c) => {
      c.bot.name = 'Beta'
      c.bot.systemPrompt = 'As it always spoke.'
    })
    s.identity({ id: 'beta', name: 'Beta' })
    assert.deepEqual(await s.seed(), { seeded: false, applied: [] })
    assert.equal(s.config().bot.systemPrompt, 'As it always spoke.')
    s.identity({ id: 'beta', name: 'Beta', pending: { job: 'Mines.' } })
    assert.deepEqual(await s.seed(), { seeded: false, applied: ['job'] })
    assert.deepEqual([s.config().bot.job, s.config().bot.systemPrompt], ['Mines.', 'As it always spoke.'])
  })

  it('a data directory without identity.json is left alone, and a leader that cannot be read gives a member with no model set up', async (t) => {
    const s = setup(t)
    assert.deepEqual(await s.seed(), { seeded: false, applied: [] })
    assert.equal(fs.existsSync(path.join(s.dataDir, 'config.json')), false)
    assert.equal(readIdentity(s.dataDir), undefined)
    fs.rmSync(path.join(s.leaderDir, 'config.json'))
    s.identity({ id: 'beta', name: 'Beta' })
    assert.deepEqual(await s.seed(), { seeded: true, applied: [] })
    assert.deepEqual([s.config().bot.name, s.config().providers], ['Beta', []])
    assert.match(s.logged.join('\n'), /gives no config to start Beta from/)
  })
})
