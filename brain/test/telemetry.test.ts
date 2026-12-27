import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { createTelemetry } from '../src/telemetry/index.ts'
import type { TelemetryRecord } from '../src/telemetry/record.ts'

/** A collector that keeps what it is sent, and answers with whatever the test put in answers (200 when empty). */
function collector() {
  const batches: TelemetryRecord[][] = []
  const headers: Headers[] = []
  const answers: (number | 'down')[] = []
  const fetch_ = (async (url: string | URL | Request, init?: RequestInit) => {
    assert.equal(String(url), 'http://collector.test/v1/records')
    const answer = answers.shift() ?? 200
    if (answer === 'down') throw new TypeError('fetch failed')
    if (answer !== 200) return new Response('no', { status: answer })
    headers.push(new Headers(init?.headers))
    batches.push(
      gunzipSync(init?.body as Uint8Array)
        .toString('utf8')
        .split('\n')
        .map((l) => JSON.parse(l) as TelemetryRecord),
    )
    return Response.json({ accepted: batches.at(-1)!.length, duplicate: 0, rejected: [] })
  }) as typeof fetch
  return { batches, headers, answers, fetch: fetch_, records: () => batches.flat() }
}

describe('telemetry', () => {
  let dir: string
  let c: ReturnType<typeof collector>
  const logged: string[] = []
  const make = (sendsFeedback = true) =>
    createTelemetry({ dataDir: dir, sharedDir: dir, sendsFeedback, identity: () => ({ bot: 'Alu', brain: '1.2.3', mod: '1.2.3' }), log: (m) => logged.push(m), fetch: c.fetch })
  const optIn = () => fs.writeFileSync(path.join(dir, 'telemetry.json'), JSON.stringify({ endpoint: 'http://collector.test/', token: 'secret-token' }))
  const book = (...events: object[]) => fs.appendFileSync(path.join(dir, 'feedback.jsonl'), events.map((e) => `${JSON.stringify(e)}\n`).join(''))
  const run = (file: string, ...lines: object[]) => {
    fs.mkdirSync(path.join(dir, 'logs', 'runs'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'logs', 'runs', file), lines.map((l) => `${JSON.stringify(l)}\n`).join(''))
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telemetry-'))
    c = collector()
    logged.length = 0
  })
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  it('sends nothing until the owner has opted in, then everything recorded before too', async () => {
    book({ t: 'report', id: 'f1', report: { id: 'f1', time: 1000, title: 'No tool for it' } })
    const t = make()
    assert.equal(await t.round(), true)
    assert.equal(c.batches.length, 0)
    optIn()
    assert.equal(await t.round(), true)
    assert.equal(c.records().length, 1)
    const r = c.records()[0]!
    assert.deepEqual({ schema: r.schema, kind: r.kind, time: r.time, bot: r.bot, version: r.version }, { schema: 1, kind: 'feedback', time: 1000, bot: 'Alu', version: { brain: '1.2.3', mod: '1.2.3' } })
    assert.equal((r.body.report as { title: string }).title, 'No tool for it')
    assert.equal(c.headers[0]!.get('authorization'), 'Bearer secret-token')
  })

  it('sends each line of the feedback book once, also across a restart', async () => {
    optIn()
    book({ t: 'report', id: 'f1', report: { id: 'f1', time: 1000 } }, { t: 'again', id: 'f1', time: 2000 })
    await make().round()
    book({ t: 'status', id: 'f1', time: 3000, status: 'handled' })
    const again = make()
    await again.round()
    await again.round()
    assert.deepEqual(c.records().map((r) => [r.body.t, r.time]), [['report', 1000], ['again', 2000], ['status', 3000]])
    assert.equal(new Set(c.records().map((r) => r.id)).size, 3)
  })

  it('keeps what the collector did not take and sends it again', async () => {
    optIn()
    book({ t: 'report', id: 'f1', report: { id: 'f1', time: 1000 } })
    const t = make()
    c.answers.push('down', 503)
    assert.equal(await t.round(), false)
    assert.equal(await t.round(), false)
    assert.equal(c.batches.length, 0)
    assert.equal(await t.round(), true)
    assert.equal(c.records().length, 1)
    assert.deepEqual(logged, ['could not reach the collector: fetch failed; trying again later', 'the collector answered 503; trying again later'])
  })

  it('halves a batch the collector finds too big, and leaves out a single record it refuses', async () => {
    optIn()
    book({ t: 'again', id: 'f1', time: 1 }, { t: 'again', id: 'f1', time: 2 }, { t: 'again', id: 'f1', time: 3 }, { t: 'again', id: 'f1', time: 4 })
    c.answers.push(413, 413, 413)
    assert.equal(await make().round(), true)
    assert.deepEqual(c.batches.map((b) => b.map((r) => r.time)), [[2, 3, 4]])
    assert.match(logged[0]!, /^the collector refused feedback record \S+ \(413\); it is left out$/)
  })

  it('sends a program once it has ended: its source, what it called and what failed, not what the calls returned', async () => {
    optIn()
    run(
      'program-20260101-120000-p7.jsonl',
      { t: 'start', time: 5000, id: 'p7', kind: 'program', name: '', code: 'return await tool("find_blocks", {})' },
      { t: 'call', time: 5001, n: 1, tool: 'find_blocks', input: { id: 'minecraft:stone' }, ok: true, text: 'the whole world', ms: 12 },
      { t: 'call', time: 5002, n: 2, tool: 'look_at', input: { x: 1 }, ok: false, text: 'nothing there', ms: 3 },
      { t: 'log', time: 5003, text: 'halfway' },
      { t: 'end', time: 5010, status: 'done', ending: 'returned', calls: 2, tasks: 0, errors: 1, value: '42' },
    )
    run('routine-20260101-130000-r2.jsonl', { t: 'start', time: 6000, id: 'r2', kind: 'routine', name: 'smelt', code: 'await wait(1)' })
    const t = make(false)
    await t.round()
    await t.round()
    assert.equal(c.records().length, 1, 'the routine still running is not sent, the ended program once')
    const r = c.records()[0]!
    assert.deepEqual([r.kind, r.time], ['program', 5000])
    assert.deepEqual(r.body, {
      run: 'p7',
      type: 'program',
      name: '',
      code: 'return await tool("find_blocks", {})',
      status: 'done',
      ending: 'returned',
      endedAt: 5010,
      tasks: 0,
      errors: 1,
      value: '42',
      calls: 2,
      tools: { find_blocks: { calls: 1, errors: 0, ms: 12 }, look_at: { calls: 1, errors: 1, ms: 3 } },
      steps: [{ tool: 'find_blocks', ok: true, ms: 12 }, { tool: 'look_at', ok: false, ms: 3 }],
      failures: [{ n: 2, tool: 'look_at', input: '{"x":1}', text: 'nothing there' }],
      logs: ['halfway'],
    })
    assert.equal(JSON.stringify(c.records()).includes('the whole world'), false)
  })

  it('a member of a squad leaves the feedback book to the leader', async () => {
    optIn()
    book({ t: 'report', id: 'f1', report: { id: 'f1', time: 1000 } })
    await make(false).round()
    assert.equal(c.batches.length, 0)
  })
})
