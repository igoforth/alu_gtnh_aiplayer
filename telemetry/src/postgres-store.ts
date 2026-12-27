import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import postgres from 'postgres'
import type { StoredRecord } from './records.ts'
import { hashToken, type Install, type Store } from './store.ts'

const MIGRATIONS = path.join(import.meta.dirname, '..', 'db', 'migrations')

/** events_y2026m12, and the bounds of that month. */
function month(time: number): { name: string; from: string; to: string } {
  const d = new Date(time)
  const y = d.getUTCFullYear()
  const m = d.getUTCMonth()
  const iso = (year: number, mon: number): string => new Date(Date.UTC(year, mon, 1)).toISOString()
  return { name: `events_y${y}m${String(m + 1).padStart(2, '0')}`, from: iso(y, m), to: iso(y, m + 1) }
}

export class PostgresStore implements Store {
  private readonly sql: postgres.Sql
  private readonly months = new Set<string>()

  constructor(url: string) {
    this.sql = postgres(url, { max: 8, onnotice: () => {} })
  }

  async close(): Promise<void> {
    await this.sql.end({ timeout: 5 })
  }

  async ping(): Promise<void> {
    await this.sql`select 1`
  }

  async installOf(tokenHash: Buffer): Promise<Install | undefined> {
    const rows = await this.sql<Install[]>`select id, label from installs where token_hash = ${tokenHash} and not disabled`
    return rows[0]
  }

  async add(install: string, records: readonly StoredRecord[]): Promise<number> {
    if (records.length === 0) return 0
    for (const r of records) await this.ensureMonth(r.time)
    // jsonb has no NUL character; a body that carries one keeps a replacement character in its place
    const rows = JSON.stringify(records).replaceAll('\\u0000', '\\ufffd')
    const added = await this.sql`
      insert into events (install, id, kind, time, bot, brain_version, mod_version, schema, body)
      select ${install}::uuid, r.id, r.kind, to_timestamp(r.time / 1000.0), r.bot, r.brain, r.mod, r.schema, r.body
      from jsonb_to_recordset(${rows}::text::jsonb) as r(id text, kind text, time double precision, bot text, brain text, mod text, schema integer, body jsonb)
      on conflict do nothing
      returning 1`
    await this.sql`update installs set last_seen = now() where id = ${install}::uuid`
    return added.length
  }

  private async ensureMonth(time: number): Promise<void> {
    const m = month(time)
    if (this.months.has(m.name)) return
    await this.sql.unsafe(`create table if not exists ${m.name} partition of events for values from ('${m.from}') to ('${m.to}')`)
    this.months.add(m.name)
  }

  /** Applies the migrations that have not run yet, in name order, each in its own transaction. */
  async migrate(log: (message: string) => void): Promise<void> {
    await this.sql`create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())`
    const done = new Set((await this.sql<{ name: string }[]>`select name from schema_migrations`).map((r) => r.name))
    for (const name of fs.readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
      if (done.has(name)) continue
      await this.sql.begin(async (tx) => {
        await tx.unsafe(fs.readFileSync(path.join(MIGRATIONS, name), 'utf8'))
        await tx`insert into schema_migrations (name) values (${name})`
      })
      log(`applied ${name}`)
    }
  }

  /** A new install and the only copy of its token. */
  async register(label: string): Promise<{ install: string; token: string }> {
    const install = randomUUID()
    const token = randomBytes(32).toString('base64url')
    await this.sql`insert into installs (id, token_hash, label) values (${install}::uuid, ${hashToken(token)}, ${label})`
    return { install, token }
  }

  async installs(): Promise<{ id: string; label: string; created_at: Date; last_seen: Date | null; disabled: boolean }[]> {
    return this.sql`select id, label, created_at, last_seen, disabled from installs order by created_at`
  }

  /** Stops taking an install's records; with erase, also removes everything it sent. */
  async disable(install: string, erase: boolean): Promise<number> {
    await this.sql`update installs set disabled = true where id = ${install}::uuid`
    if (!erase) return 0
    return (await this.sql`delete from events where install = ${install}::uuid`).count
  }

  async counts(): Promise<{ kind: string; records: number; installs: number; first: Date; last: Date }[]> {
    return this.sql`select kind, count(*)::int as records, count(distinct install)::int as installs, min(time) as first, max(time) as last from events group by kind order by kind`
  }
}
