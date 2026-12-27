import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it as base } from 'vitest'
import { ConfigStore } from '../src/store/config.ts'
import { mapped, mergeProviders } from '../src/store/providers.ts'
import type { StoredProvider } from '../src/store/config.ts'
import { tmpDir } from './helpers.ts'

const it = base.extend('tmp', () => tmpDir())

const model = (id: string, name: string, effort: string, label = '') => ({ id, name, label, vision: true, options: { effort } })
const claudeCode = (id: string, models: ReturnType<typeof model>[]): StoredProvider => ({ id, label: 'Claude Code', kind: 'claude-code', baseUrl: '', apiKey: '', models }) as StoredProvider
const api = (id: string, apiKey: string, models: ReturnType<typeof model>[]): StoredProvider =>
  ({ id, label: 'Claude API', kind: 'anthropic-messages', baseUrl: 'https://api.anthropic.com', apiKey, models }) as StoredProvider

/** A bot's data directory with this config.json, opened as a member of the squad in shared. */
function bot(root: string, name: string, config: Record<string, unknown>): ConfigStore {
  const dir = path.join(root, name)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ version: 3, ...config }), { mode: 0o600 })
  return new ConfigStore(dir, { providersDir: path.join(root, 'shared') })
}
const onDisk = (root: string, ...parts: string[]) => JSON.parse(fs.readFileSync(path.join(root, ...parts), 'utf8'))

describe('bringing bots\' own providers together', () => {
  it('The same service becomes one provider and the same model one model; what differs is added beside it', () => {
    const leader = [claudeCode('p1', [model('m1', 'claude-opus-5-6', 'medium'), model('m2', 'claude-opus-5-6', 'low')])]
    // The same service under another id, one model the same under another id, and one the leader does not have
    const member = [claudeCode('p9', [model('m1', 'claude-opus-5-6', 'low', 'my low'), model('m3', 'claude-sonnet-5-6', 'medium')])]
    const first = mergeProviders([], leader)
    assert.equal(first.changed, true)
    const second = mergeProviders(first.providers, member)
    assert.equal(second.providers.length, 1)
    assert.deepEqual(second.providers[0]!.models.map((m) => [m.id, m.name, m.options?.effort]), [['m1', 'claude-opus-5-6', 'medium'], ['m2', 'claude-opus-5-6', 'low'], ['m3', 'claude-sonnet-5-6', 'medium']])
    // What the member had chosen is the same model, under the name it has now
    assert.deepEqual(mapped(second.map, 'p9', 'm1'), { providerId: 'p1', modelId: 'm2' })
    assert.deepEqual(mapped(second.map, 'p9', 'm3'), { providerId: 'p1', modelId: 'm3' })
    // Bringing the same in again changes nothing
    assert.equal(mergeProviders(second.providers, member).changed, false)
  })

  it('A model id that is taken by another model gets one of its own, and another key is another provider', () => {
    const shared = [api('p1', 'key-a', [model('m1', 'claude-opus-5-6', 'medium')])]
    const sameKey = mergeProviders(shared, [api('p1', 'key-a', [model('m1', 'claude-opus-5-6', 'high')])])
    assert.deepEqual(sameKey.providers[0]!.models.map((m) => m.id), ['m1', 'm1_2'])
    assert.deepEqual(mapped(sameKey.map, 'p1', 'm1'), { providerId: 'p1', modelId: 'm1_2' })
    const otherKey = mergeProviders(shared, [api('p1', 'key-b', [model('m1', 'claude-opus-5-6', 'medium')])])
    assert.deepEqual(otherKey.providers.map((p) => [p.id, p.apiKey]), [['p1', 'key-a'], ['p1_2', 'key-b']])
    assert.deepEqual(mapped(otherKey.map, 'p1', 'm1'), { providerId: 'p1_2', modelId: 'm1' })
  })
})

describe('a squad keeps its providers once', () => {
  it('Each bot brings its own in the first time, keeps what it had chosen, and no longer holds them itself', ({ tmp }) => {
    const leader = bot(tmp.dir, 'leader', {
      providers: [claudeCode('p1', [model('m1', 'claude-opus-5-6', 'medium'), model('m2', 'claude-opus-5-6', 'low')])],
      activeProviderId: 'p1', activeModelId: 'm1', talkProviderId: 'p1', talkModelId: 'm2',
    })
    const member = bot(tmp.dir, 'beta', {
      providers: [claudeCode('p9', [model('m1', 'claude-opus-5-6', 'low'), model('m3', 'claude-sonnet-5-6', 'medium')])],
      activeProviderId: 'p9', activeModelId: 'm3', talkProviderId: 'p9', talkModelId: 'm1',
    })
    assert.deepEqual(onDisk(tmp.dir, 'shared', 'providers.json').providers[0].models.map((m: { id: string }) => m.id), ['m1', 'm2', 'm3'])
    assert.equal(fs.statSync(path.join(tmp.dir, 'shared', 'providers.json')).mode & 0o777, 0o600)
    assert.equal(member.lineSelection('work')!.model.name, 'claude-sonnet-5-6')
    assert.deepEqual([member.lineSelection('talk')!.model.name, member.lineSelection('talk')!.model.options?.effort], ['claude-opus-5-6', 'low'])
    assert.equal(leader.lineSelection('work')!.model.options?.effort, 'medium')
    // Its own file holds what it chose and no providers; the file as it was is kept beside it
    const own = onDisk(tmp.dir, 'beta', 'config.json')
    assert.equal('providers' in own, false)
    assert.deepEqual([own.activeProviderId, own.activeModelId, own.talkModelId], ['p1', 'm3', 'm2'])
    assert.equal(onDisk(tmp.dir, 'beta', 'config.json.own-providers.bak').providers[0].id, 'p9')
    // Started again, it is as it was
    const again = new ConfigStore(path.join(tmp.dir, 'beta'), { providersDir: path.join(tmp.dir, 'shared') })
    assert.equal(again.lineSelection('work')!.model.name, 'claude-sonnet-5-6')
    assert.equal(again.get().providers[0]!.models.length, 3)
  })

  it('A provider changed on one bot reaches the others, and each keeps choosing for itself', ({ tmp }) => {
    const providers = [claudeCode('p1', [model('m1', 'claude-opus-5-6', 'medium')])]
    const a = bot(tmp.dir, 'leader', { providers, activeProviderId: 'p1', activeModelId: 'm1' })
    const b = bot(tmp.dir, 'beta', { providers, activeProviderId: 'p1', activeModelId: 'm1' })
    let told = 0
    b.onChange(() => told++)
    assert.equal(b.refreshProviders(), false)
    a.update((c) => {
      c.providers[0]!.models.push(model('m2', 'claude-sonnet-5-6', 'high') as never)
      c.activeModelId = 'm2'
    })
    assert.equal(b.refreshProviders(), true)
    assert.equal(told, 1)
    assert.deepEqual(b.get().providers[0]!.models.map((m) => m.id), ['m1', 'm2'])
    // What a chose is its own: b still uses what b chose
    assert.equal(a.lineSelection('work')!.model.id, 'm2')
    assert.equal(b.lineSelection('work')!.model.id, 'm1')
    // A change b makes starts from what a wrote, and does not undo it
    b.update((c) => {
      c.activeModelId = 'm2'
    })
    assert.deepEqual(onDisk(tmp.dir, 'shared', 'providers.json').providers[0].models.length, 2)
    assert.equal(b.lineSelection('work')!.model.id, 'm2')
  })

  it('A bot in no squad keeps its providers in its own file, as before', ({ tmp }) => {
    fs.writeFileSync(path.join(tmp.dir, 'config.json'), JSON.stringify({ version: 3, providers: [claudeCode('p1', [model('m1', 'claude-opus-5-6', 'medium')])], activeProviderId: 'p1', activeModelId: 'm1' }), { mode: 0o600 })
    const alone = new ConfigStore(tmp.dir)
    alone.update((c) => {
      c.bot.job = 'miner'
    })
    assert.equal(onDisk(tmp.dir, 'config.json').providers.length, 1)
    assert.equal(fs.existsSync(path.join(tmp.dir, 'providers.json')), false)
  })
})
