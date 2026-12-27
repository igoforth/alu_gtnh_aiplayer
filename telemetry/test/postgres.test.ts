// The store against a real Postgres. Runs only when TELEMETRY_TEST_DATABASE_URL names a database that holds nothing
// worth keeping: the test drops the collector's tables in it first.

import assert from 'node:assert/strict'
import postgres from 'postgres'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { PostgresStore } from '../src/postgres-store.ts'
import type { StoredRecord } from '../src/records.ts'
import { hashToken } from '../src/store.ts'

const url = process.env.TELEMETRY_TEST_DATABASE_URL

describe.skipIf(!url)('the Postgres store', () => {
  let store: PostgresStore
  let sql: postgres.Sql
  const record = (id: string, time: number, body: Record<string, unknown> = {}): StoredRecord => ({ id, kind: 'program', time, bot: 'Alu', brain: '1.2.3', mod: null, schema: 1, body })

  beforeAll(async () => {
    sql = postgres(url!, { onnotice: () => {} })
    await sql`drop table if exists events, installs, schema_migrations cascade`
    store = new PostgresStore(url!)
    await store.migrate(() => {})
    await store.migrate(() => {})
  })
  afterAll(async () => {
    await store.close()
    await sql.end()
  })

  it('knows an install by its token until it is disabled', async () => {
    const made = await store.register('test')
    assert.equal((await store.installOf(hashToken(made.token)))?.id, made.install)
    assert.equal(await store.installOf(hashToken('other')), undefined)
    await store.disable(made.install, false)
    assert.equal(await store.installOf(hashToken(made.token)), undefined)
  })

  it('keeps records once, in the month they are dated, with their bodies whole', async () => {
    const { install } = await store.register('test')
    const december = Date.UTC(2026, 11, 31, 23, 59)
    const january = Date.UTC(2027, 0, 1, 0, 1)
    const body = { code: 'return "é\u0000"', nested: { n: [1, 2] } }
    assert.equal(await store.add(install, [record('aaaaaaaa1', december, body), record('aaaaaaaa2', january)]), 2)
    assert.equal(await store.add(install, [record('aaaaaaaa1', december, body), record('aaaaaaaa3', january)]), 1)
    const rows = await sql`select id, tableoid::regclass::text as part, body, bot, brain_version, mod_version from events where install = ${install}::uuid order by id`
    assert.deepEqual(rows.map((r) => [r.id, r.part]), [['aaaaaaaa1', 'events_y2026m12'], ['aaaaaaaa2', 'events_y2027m01'], ['aaaaaaaa3', 'events_y2027m01']])
    assert.deepEqual(rows[0]!.body, { code: 'return "é\ufffd"', nested: { n: [1, 2] } })
    assert.deepEqual([rows[0]!.bot, rows[0]!.brain_version, rows[0]!.mod_version], ['Alu', '1.2.3', null])
    assert.ok((await store.installs()).find((i) => i.id === install)?.last_seen)
  })

  it('erases what an install sent when asked to', async () => {
    const { install } = await store.register('leaving')
    await store.add(install, [record('aaaaaaaa1', Date.UTC(2026, 5, 1))])
    assert.equal(await store.disable(install, true), 1)
    assert.equal((await sql`select 1 from events where install = ${install}::uuid`).length, 0)
  })
})
