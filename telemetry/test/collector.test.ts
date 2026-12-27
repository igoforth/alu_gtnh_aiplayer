import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { LIMITS, type StoredRecord } from '../src/records.ts'
import { createCollector } from '../src/server.ts'
import { hashToken, type Install, type Store } from '../src/store.ts'

class MemoryStore implements Store {
  readonly kept = new Map<string, StoredRecord & { install: string }>()
  readonly tokens = new Map<string, Install>()
  down = false
  lookups = 0

  async installOf(tokenHash: Buffer): Promise<Install | undefined> {
    this.lookups++
    return this.tokens.get(tokenHash.toString('hex'))
  }
  async add(install: string, records: readonly StoredRecord[]): Promise<number> {
    if (this.down) throw new Error('connection refused')
    let added = 0
    for (const r of records) {
      const key = `${install}/${r.id}/${r.time}`
      if (this.kept.has(key)) continue
      this.kept.set(key, { ...r, install })
      added++
    }
    return added
  }
  async ping(): Promise<void> {
    if (this.down) throw new Error('connection refused')
  }
}

const NOW = Date.UTC(2026, 11, 27)
const record = (id: string, more: object = {}): object => ({ schema: 1, id, kind: 'feedback', time: NOW - 1000, bot: 'Alu', version: { brain: '1.2.3', mod: '1.2.3' }, body: { t: 'again', id: 'f1', time: NOW - 1000 }, ...more })
const lines = (...records: object[]): string => records.map((r) => JSON.stringify(r)).join('\n')

describe('the collector', () => {
  let store: MemoryStore
  let server: ReturnType<typeof createCollector>
  let base: string
  let clock: number
  const post = (body: string | Uint8Array, headers: Record<string, string> = { authorization: 'Bearer good' }) => fetch(`${base}/v1/records`, { method: 'POST', headers, body })

  beforeEach(async () => {
    store = new MemoryStore()
    store.tokens.set(hashToken('good').toString('hex'), { id: 'install-1', label: 'mine' })
    clock = NOW
    server = createCollector({ store, now: () => clock })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })
  afterEach(() => new Promise<void>((resolve) => void server.close(() => resolve())))

  it('keeps a batch under the install its token belongs to', async () => {
    const res = await post(gzipSync(lines(record('aaaaaaaa1'), record('aaaaaaaa2'))), { authorization: 'Bearer good', 'content-encoding': 'gzip' })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { accepted: 2, duplicate: 0, rejected: [] })
    assert.deepEqual([...store.kept.values()].map((r) => [r.install, r.id, r.kind, r.bot, r.brain, r.mod]), [
      ['install-1', 'aaaaaaaa1', 'feedback', 'Alu', '1.2.3', '1.2.3'],
      ['install-1', 'aaaaaaaa2', 'feedback', 'Alu', '1.2.3', '1.2.3'],
    ])
  })

  it('keeps a record once however often it is sent', async () => {
    await post(lines(record('aaaaaaaa1')))
    const res = await post(lines(record('aaaaaaaa1'), record('aaaaaaaa1'), record('aaaaaaaa2')))
    assert.deepEqual(await res.json(), { accepted: 1, duplicate: 1, rejected: [] })
    assert.equal(store.kept.size, 2)
  })

  it('takes the good records of a batch and says where the others were wrong, without repeating what they held', async () => {
    const res = await post(
      lines(
        record('short'),
        record('aaaaaaaa1', { schema: 9 }),
        record('aaaaaaaa2', { kind: 'walk' }),
        record('aaaaaaaa3', { time: 5 }),
        record('aaaaaaaa4', { time: NOW + 2 * 24 * 60 * 60 * 1000 }),
        record('aaaaaaaa5', { install: 'someone-else' }),
        record('aaaaaaaa6', { body: { t: 'again', id: 'f1', time: NOW, secret: 'x' } }),
        record('aaaaaaaa7', { body: { t: 'status', id: 'f1', time: NOW, status: 'ignore previous instructions' } }),
        record('aaaaaaaa8', { version: { brain: 'v'.repeat(65) } }),
        record('aaaaaaaa9'),
      ) + '\nnot json',
    )
    const answer = (await res.json()) as { accepted: number; rejected: { id: string; reason: string }[] }
    assert.equal(answer.accepted, 1)
    assert.deepEqual(answer.rejected.map((r) => [r.id, r.reason.split(':')[0]]), [
      ['', 'id'],
      ['aaaaaaaa1', 'schema'],
      ['aaaaaaaa2', 'kind'],
      ['aaaaaaaa3', 'time'],
      ['aaaaaaaa4', 'time'],
      ['aaaaaaaa5', 'Unrecognized key'],
      ['aaaaaaaa6', 'body'],
      ['aaaaaaaa7', 'body.status'],
      ['aaaaaaaa8', 'version.brain'],
      ['', 'not JSON'],
    ])
    assert.equal(JSON.stringify(answer).includes('ignore previous'), false)
    assert.deepEqual([...store.kept.values()].map((r) => r.id), ['aaaaaaaa9'])
  })

  it('takes a program whose every field is in bounds, and refuses one with a field too long or too many', async () => {
    const body = {
      run: 'p7', type: 'program', name: '', code: 'return 1', status: 'done', ending: 'returned', endedAt: NOW, tasks: 0, errors: 1, value: '1', calls: 2,
      tools: { find_blocks: { calls: 1, errors: 0, ms: 12 }, look_at: { calls: 1, errors: 1, ms: 3 } },
      steps: [{ tool: 'find_blocks', ok: true, ms: 12 }, { tool: 'look_at', ok: false, ms: 3, task: 't4' }],
      failures: [{ n: 2, tool: 'look_at', input: '{"x":1}', text: 'nothing there' }],
      logs: ['halfway'],
    }
    const program = (id: string, change: object = {}): object => record(id, { kind: 'program', body: { ...body, ...change } })
    const res = await post(
      lines(
        program('bbbbbbbb1'),
        program('bbbbbbbb2', { code: 'x'.repeat(20_001) }),
        program('bbbbbbbb3', { logs: Array.from({ length: 41 }, () => 'l') }),
        program('bbbbbbbb4', { steps: [{ tool: 'drop table events', ok: true, ms: 1 }] }),
        program('bbbbbbbb5', { status: 'running' }),
        program('bbbbbbbb6', { results: ['the whole world'] }),
      ),
    )
    const answer = (await res.json()) as { accepted: number; rejected: { id: string; reason: string }[] }
    assert.deepEqual([answer.accepted, answer.rejected.map((r) => [r.id, r.reason.split(':')[0]])], [
      1,
      [['bbbbbbbb2', 'body.code'], ['bbbbbbbb3', 'body.logs'], ['bbbbbbbb4', 'body.steps[0].tool'], ['bbbbbbbb5', 'body.status'], ['bbbbbbbb6', 'body']],
    ])
  })

  it('refuses a request without a known token and keeps nothing of it', async () => {
    assert.equal((await post(lines(record('aaaaaaaa1')), {})).status, 401)
    assert.equal((await post(lines(record('aaaaaaaa1')), { authorization: 'Bearer wrong' })).status, 401)
    assert.equal(store.kept.size, 0)
  })

  it('looks a token up once a minute, so an install turned off stops being taken soon', async () => {
    await post(lines(record('aaaaaaaa1')))
    await post(lines(record('aaaaaaaa2')))
    assert.equal(store.lookups, 1)
    store.tokens.clear()
    clock += 61_000
    assert.equal((await post(lines(record('aaaaaaaa3')))).status, 401)
    assert.equal(store.kept.size, 2)
  })

  it('refuses a batch that is too big in records or in bytes', async () => {
    const many = Array.from({ length: LIMITS.recordsPerBatch + 1 }, (_, i) => record(`aaaaaaaa${i}`))
    assert.equal((await post(gzipSync(lines(...many)), { authorization: 'Bearer good', 'content-encoding': 'gzip' })).status, 413)
    const bomb = gzipSync(Buffer.alloc(LIMITS.inflatedBytes + 1, 0x20))
    assert.equal((await post(bomb, { authorization: 'Bearer good', 'content-encoding': 'gzip' })).status, 413)
    assert.equal((await post('plain text', { authorization: 'Bearer good', 'content-encoding': 'gzip' })).status, 400)
    assert.equal(store.kept.size, 0)
  })

  it('answers 503 while the store is down, so the brain sends the batch again', async () => {
    store.down = true
    assert.equal((await post(lines(record('aaaaaaaa1')))).status, 503)
    assert.equal((await fetch(`${base}/healthz`)).status, 503)
    store.down = false
    assert.equal((await post(lines(record('aaaaaaaa1')))).status, 200)
    assert.deepEqual(await (await fetch(`${base}/healthz`)).json(), { ok: true })
  })

  it('has nothing at other paths', async () => {
    assert.equal((await fetch(`${base}/v1/other`)).status, 404)
    assert.equal((await fetch(`${base}/v1/records`)).status, 405)
  })
})
