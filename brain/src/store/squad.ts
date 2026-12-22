// What a squad of bots shares (docs/SQUAD.md): who is in it, the jobs the leader gave out, the messages about them, and
// what each bot has claimed. One SQLite file that every brain of the squad opens; each brain is its own process.
//
// Messages are kept until the brain they are for has taken them, so an order given while a member's brain is down, or a
// result sent while the leader's is, arrives when it is back. The leader is addressed as "the leader", not by name: a
// renamed or replaced leader still gets what is sent to it.

import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { isRecord } from '../util.ts'
import { ensureDir } from './files.ts'

export type SquadRole = 'leader' | 'member'
export type JobState = 'open' | 'done' | 'failed' | 'canceled'
/** assigned, told, canceled go to the member; the rest go to the leader. */
export type SquadMessageKind = 'assigned' | 'told' | 'canceled' | 'progress' | 'question' | 'done' | 'failed' | 'trouble'
export type SquadLine = 'talk' | 'work'

/** What a bot is doing, as its own brain sees it. detail: the task, the routine, or the error. */
export interface Doing {
  state: 'idle' | 'thinking' | 'task' | 'routine' | 'offline' | 'stuck'
  detail?: string
}

export interface SquadMember {
  /** Which bot it is, whatever it is called. */
  id: string
  name: string
  role: SquadRole
  /** When its brain last showed a sign of life (epoch ms). */
  seenAt: number
  doing: Doing
}

export interface Job {
  id: number
  /** What the leader called it: the bots use this name for it when they speak in chat. */
  codename: string
  /** The member it was given to. */
  to: string
  /** Which line of the leader gave it: what comes back goes to that line. */
  line: SquadLine
  text: string
  state: JobState
  at: number
  /** The latest word from the member. A question stays "waiting" until the leader writes back. */
  last?: { kind: SquadMessageKind; text: string; at: number }
  waiting: boolean
  endedAt?: number
}

export interface SquadMessage {
  id: number
  kind: SquadMessageKind
  job: number
  codename: string
  from: string
  line: SquadLine
  text: string
  at: number
  /** false: delivered as background only. */
  wake: boolean
  /** canceled: also stop everything the member's body is doing. */
  stop: boolean
}

export interface Claim {
  what: string
  by: string
  /** The job it is for: it is released when that job ends. */
  job?: number
  note?: string
  at: number
}

/** A job as the model reads it, after a "#": its number and its codename. */
export const jobLabel = (j: { id: number; codename: string }): string => `${j.id} "${j.codename}"`

/** The change was refused; the message is for the model. */
export class SquadRefused extends Error {}

export const JOB_TEXT_MAX_CHARS = 4000
export const CODENAME_MAX_CHARS = 40
export const JOBS_OPEN_MAX = 20
export const CLAIMS_MAX = 50
/** A brain that has shown no sign of life for this long counts as not running. */
export const SQUAD_GONE_MS = 60_000
/**
 * Questions and answers about one job wake the other side at most this often per hour. Beyond that they still arrive, as
 * background: two models being polite to each other would otherwise go on, at the owner's cost, with no one watching.
 */
export const JOB_WAKES_PER_HOUR = 20
const HOUR_MS = 3_600_000
/** Messages already taken are kept this long. */
const KEPT_MS = 7 * 24 * HOUR_MS

type Row = Record<string, unknown>

function parseDoing(text: unknown): Doing {
  try {
    const raw: unknown = JSON.parse(String(text))
    if (isRecord(raw) && typeof raw.state === 'string') return { state: raw.state as Doing['state'], ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}) }
  } catch {
    /* an unreadable value reads as idle */
  }
  return { state: 'idle' }
}

function toJob(r: Row): Job {
  return {
    id: Number(r.id),
    codename: String(r.codename),
    to: String(r.member),
    line: r.line === 'talk' ? 'talk' : 'work',
    text: String(r.text),
    state: r.state as JobState,
    at: Number(r.at),
    ...(r.last_kind !== null ? { last: { kind: r.last_kind as SquadMessageKind, text: String(r.last_text), at: Number(r.last_at) } } : {}),
    waiting: r.waiting === 1,
    ...(r.ended_at !== null ? { endedAt: Number(r.ended_at) } : {}),
  }
}

export class SquadStore {
  readonly role: SquadRole
  private readonly db: DatabaseSync
  /** Which bot this is, whatever it is called. */
  private readonly id: string
  private name: string

  constructor(dir: string, self: { id: string; name: string; role: SquadRole }) {
    ensureDir(dir)
    this.role = self.role
    this.id = self.id
    this.name = self.name
    this.db = new DatabaseSync(path.join(dir, 'squad.db'))
    this.db.exec('PRAGMA busy_timeout = 3000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS member (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE COLLATE NOCASE, role TEXT NOT NULL, seen_at INTEGER NOT NULL, doing TEXT NOT NULL, call INTEGER);
      CREATE TABLE IF NOT EXISTS job (
        id INTEGER PRIMARY KEY AUTOINCREMENT, codename TEXT NOT NULL COLLATE NOCASE, member TEXT NOT NULL COLLATE NOCASE, line TEXT NOT NULL, text TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'open', at INTEGER NOT NULL, last_kind TEXT, last_text TEXT, last_at INTEGER,
        waiting INTEGER NOT NULL DEFAULT 0, ended_at INTEGER);
      CREATE TABLE IF NOT EXISTS message (
        id INTEGER PRIMARY KEY AUTOINCREMENT, member TEXT COLLATE NOCASE, kind TEXT NOT NULL, job INTEGER NOT NULL, sender TEXT NOT NULL,
        line TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, wake INTEGER NOT NULL, stop INTEGER NOT NULL DEFAULT 0, taken_at INTEGER);
      CREATE INDEX IF NOT EXISTS message_waiting ON message (member) WHERE taken_at IS NULL;
      CREATE TABLE IF NOT EXISTS claim (what TEXT PRIMARY KEY COLLATE NOCASE, by TEXT NOT NULL COLLATE NOCASE, job INTEGER, note TEXT, at INTEGER NOT NULL);
    `)
    // Where the member's panel is, for the leader's (panel/gateway.ts). A file from before this has no such columns
    this.write(() => {
      const has = new Set(this.rows('PRAGMA table_info(member)').map((r) => String(r.name)))
      for (const column of ['panel_url', 'panel_key']) if (!has.has(column)) this.db.exec(`ALTER TABLE member ADD COLUMN ${column} TEXT`)
    })
  }

  close(): void {
    this.db.close()
  }

  /**
   * Takes its place in the squad. A second leader, or a second brain for the same bot, is refused while the first one is
   * running. A bot renamed while its brain was down is still the same bot: it is known by its id.
   */
  join(now: number): void {
    this.write(() => {
      const wanted = this.name
      const before = this.rows('SELECT * FROM member WHERE id = ?', this.id)[0]
      if (before) this.name = String(before.name)
      try {
        const running = (r: Row | undefined): r is Row => r !== undefined && now - Number(r.seen_at) < SQUAD_GONE_MS
        if (this.role === 'leader') {
          const other = this.rows("SELECT * FROM member WHERE role = 'leader' AND id <> ?", this.id)[0]
          if (running(other)) throw new SquadRefused(`the squad already has a leader, ${String(other.name)}, and its brain is running`)
          this.run("DELETE FROM member WHERE role = 'leader' AND id <> ?", this.id)
        }
        const same = this.rows('SELECT * FROM member WHERE name = ? AND id <> ?', wanted, this.id)[0]
        if (running(same)) throw new SquadRefused(`another brain for ${wanted} is already running in the squad, as its ${String(same.role)}`)
        // A bot of that name with another data directory that is gone: this one takes over its place and its jobs
        this.run('DELETE FROM member WHERE name = ? AND id <> ?', wanted, this.id)
        this.rename(wanted)
      } catch (e) {
        this.name = wanted
        throw e
      }
      this.run('INSERT INTO member (id, name, role, seen_at, doing) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET role = excluded.role, seen_at = excluded.seen_at', this.id, this.name, this.role, now, '{"state":"idle"}')
      this.run('DELETE FROM message WHERE taken_at < ?', now - KEPT_MS)
    })
  }

  /** A sign of life, and what it is doing. */
  beat(name: string, doing: Doing, now: number): void {
    this.write(() => {
      if (this.rows('SELECT 1 FROM member WHERE name = ? AND id <> ?', name, this.id).length > 0) throw new SquadRefused(`another bot of the squad is already called ${name}`)
      this.rename(name)
      this.run('UPDATE member SET seen_at = ?, doing = ? WHERE id = ?', now, JSON.stringify(doing), this.id)
    })
  }

  /** The bot has a new name: its jobs, its messages and its claims go with it. */
  private rename(name: string): void {
    if (name === this.name) return
    this.run('UPDATE member SET name = ? WHERE id = ?', name, this.id)
    this.run('UPDATE job SET member = ? WHERE member = ?', name, this.name)
    this.run('UPDATE message SET member = ? WHERE member = ?', name, this.name)
    this.run('UPDATE claim SET by = ? WHERE by = ?', name, this.name)
    this.name = name
  }

  /** Says goodbye: the others see at once that this brain is not running. */
  leave(): void {
    this.run('UPDATE member SET seen_at = 0 WHERE id = ?', this.id)
  }

  members(): SquadMember[] {
    return this.rows("SELECT * FROM member ORDER BY role = 'leader' DESC, name").map((r) => ({ id: String(r.id), name: String(r.name), role: r.role as SquadRole, seenAt: Number(r.seen_at), doing: parseDoing(r.doing) }))
  }

  self(): string {
    return this.name
  }

  // ── The panels ──

  /** Where this bot's panel is and the key that opens it, for the leader's panel. */
  openDoor(url: string, key: string): void {
    this.run('UPDATE member SET panel_url = ?, panel_key = ? WHERE id = ?', url, key, this.id)
  }

  /** A member by its id, with the way into its panel; no door while its brain is not running. */
  memberDoor(id: string, now: number): { name: string; door?: { url: string; key: string } } | undefined {
    const row = this.rows("SELECT * FROM member WHERE id = ? AND role = 'member'", id)[0]
    if (!row) return undefined
    const open = now - Number(row.seen_at) < SQUAD_GONE_MS && typeof row.panel_url === 'string' && typeof row.panel_key === 'string'
    return { name: String(row.name), ...(open ? { door: { url: String(row.panel_url), key: String(row.panel_key) } } : {}) }
  }

  job(id: number): Job | undefined {
    const row = this.rows('SELECT * FROM job WHERE id = ?', id)[0]
    return row ? toJob(row) : undefined
  }

  /** Open jobs, oldest first: all of them for the leader, its own for a member. */
  openJobs(): Job[] {
    const mine = this.role === 'member' ? 'AND member = ?' : ''
    return this.rows(`SELECT * FROM job WHERE state = 'open' ${mine} ORDER BY id`, ...(mine ? [this.name] : [])).map(toJob)
  }

  /** Jobs that ended, latest first. */
  endedJobs(limit: number): Job[] {
    const mine = this.role === 'member' ? 'AND member = ?' : ''
    return this.rows(`SELECT * FROM job WHERE state <> 'open' ${mine} ORDER BY ended_at DESC, id DESC LIMIT ?`, ...(mine ? [this.name] : []), limit).map(toJob)
  }

  // ── Coming into the game and leaving it ──

  /** The leader calls a member into the game (true) or sends it out. Refused while its brain is down: a call kept for later would come as a surprise. */
  summon(name: string, come: boolean, now: number): SquadMember {
    return this.write(() => {
      const member = this.memberNamed(name)
      if (now - member.seenAt >= SQUAD_GONE_MS) throw new SquadRefused(`${member.name}'s brain is not running, and only your owner can start it`)
      this.run('UPDATE member SET call = ? WHERE name = ?', Number(come), member.name)
      return member
    })
  }

  /** What the leader last asked of this bot and it has not done yet: to come (true), to leave (false). */
  called(): boolean | undefined {
    const call = this.rows('SELECT call FROM member WHERE id = ?', this.id)[0]?.call
    return typeof call === 'number' ? call === 1 : undefined
  }

  /** The call was carried out; one that came meanwhile and says otherwise stays. */
  answered(come: boolean): void {
    this.run('UPDATE member SET call = NULL WHERE id = ? AND call = ?', this.id, Number(come))
  }

  // ── The leader ──

  private memberNamed(name: string): SquadMember {
    const members = this.members().filter((m) => m.role === 'member')
    const member = members.find((m) => m.name.toLowerCase() === name.trim().toLowerCase())
    if (!member) throw new SquadRefused(`there is no member named "${name}" (${members.length > 0 ? `members: ${members.map((m) => m.name).join(', ')}` : 'no one has joined yet'})`)
    return member
  }

  assign(to: string, codename: string, text: string, line: SquadLine, now: number): Job {
    return this.write(() => {
      const member = this.memberNamed(to)
      const open = this.openJobs().filter((j) => j.to.toLowerCase() === member.name.toLowerCase()).length
      if (open >= JOBS_OPEN_MAX) throw new SquadRefused(`${member.name} already has ${open} open jobs, the most one member can have`)
      const taken = this.rows("SELECT * FROM job WHERE state = 'open' AND codename = ?", codename)[0]
      if (taken) throw new SquadRefused(`the open job #${Number(taken.id)} is already called "${String(taken.codename)}": pick another codename`)
      const { lastInsertRowid } = this.run('INSERT INTO job (codename, member, line, text, at) VALUES (?, ?, ?, ?, ?)', codename, member.name, line, text, now)
      const id = Number(lastInsertRowid)
      this.send(member.name, 'assigned', id, line, text, now)
      return this.job(id)!
    })
  }

  /** The leader writes to the member about an open job: an answer, a change, one more thing. Returns whether it wakes the member. */
  tell(id: number, text: string, line: SquadLine, now: number): { job: Job; wake: boolean } {
    return this.write(() => {
      const job = this.openJob(id)
      const wake = this.mayWake(id, now)
      this.run('UPDATE job SET waiting = 0, line = ? WHERE id = ?', line, id)
      this.send(job.to, 'told', id, line, text, now, wake)
      return { job, wake }
    })
  }

  cancel(id: number, reason: string, stop: boolean, line: SquadLine, now: number): Job {
    return this.write(() => {
      const job = this.openJob(id)
      this.end(id, 'canceled', now)
      // The member has not seen the job yet: then there is nothing to tell it, now or later
      const unseen = this.rows("SELECT 1 FROM message WHERE job = ? AND kind = 'assigned' AND taken_at IS NULL", id).length > 0
      if (unseen) this.run('DELETE FROM message WHERE job = ? AND taken_at IS NULL', id)
      else this.send(job.to, 'canceled', id, line, reason, now, true, stop)
      return job
    })
  }

  // ── A member ──

  report(id: number, kind: 'progress' | 'question' | 'done' | 'failed' | 'trouble', text: string, now: number): { job: Job; wake: boolean } {
    return this.write(() => {
      const job = this.openJob(id)
      if (job.to.toLowerCase() !== this.name.toLowerCase()) throw new SquadRefused(`job #${id} is ${job.to}'s, not yours`)
      const wake = kind === 'question' ? this.mayWake(id, now) : kind !== 'progress'
      this.run('UPDATE job SET last_kind = ?, last_text = ?, last_at = ?, waiting = ? WHERE id = ?', kind, text, now, kind === 'question' ? 1 : Number(job.waiting), id)
      if (kind === 'done' || kind === 'failed') this.end(id, kind, now)
      this.send(null, kind, id, job.line, text, now, wake)
      return { job: this.job(id)!, wake }
    })
  }

  // ── Claims ──

  claims(): Claim[] {
    return this.rows('SELECT * FROM claim ORDER BY at').map((r) => ({
      what: String(r.what),
      by: String(r.by),
      ...(r.job !== null ? { job: Number(r.job) } : {}),
      ...(r.note !== null ? { note: String(r.note) } : {}),
      at: Number(r.at),
    }))
  }

  claim(what: string, opts: { job?: number; note?: string }, now: number): Claim {
    return this.write(() => {
      const held = this.claims().find((c) => c.what.toLowerCase() === what.toLowerCase())
      if (held && held.by.toLowerCase() !== this.name.toLowerCase()) throw new SquadRefused(`"${held.what}" is claimed by ${held.by}${held.job !== undefined ? ` for job #${held.job}` : ''}${held.note ? ` (${held.note})` : ''}`)
      if (!held && this.claims().length >= CLAIMS_MAX) throw new SquadRefused(`there are already ${CLAIMS_MAX} claims, the most the squad can hold: release some first`)
      if (opts.job !== undefined) this.openJob(opts.job)
      this.run(
        'INSERT INTO claim VALUES (?, ?, ?, ?, ?) ON CONFLICT (what) DO UPDATE SET job = excluded.job, note = excluded.note',
        what,
        this.name,
        opts.job ?? null,
        opts.note ?? null,
        held?.at ?? now,
      )
      return this.claims().find((c) => c.what.toLowerCase() === what.toLowerCase())!
    })
  }

  /** The leader may release anyone's claim (its holder may be gone); a member only its own. */
  release(what: string): Claim {
    return this.write(() => {
      const held = this.claims().find((c) => c.what.toLowerCase() === what.toLowerCase())
      if (!held) throw new SquadRefused(`nothing called "${what}" is claimed`)
      if (this.role !== 'leader' && held.by.toLowerCase() !== this.name.toLowerCase()) throw new SquadRefused(`"${held.what}" is ${held.by}'s claim, not yours`)
      this.run('DELETE FROM claim WHERE what = ?', what)
      return held
    })
  }

  // ── Messages ──

  /** What has arrived for this bot and was not taken yet, oldest first. */
  waiting(): SquadMessage[] {
    const waiting = 'SELECT message.*, job.codename FROM message JOIN job ON job.id = message.job WHERE message.taken_at IS NULL AND message.member'
    const rows = this.role === 'leader' ? this.rows(`${waiting} IS NULL ORDER BY message.id`) : this.rows(`${waiting} = ? ORDER BY message.id`, this.name)
    return rows.map((r) => ({
      id: Number(r.id),
      kind: r.kind as SquadMessageKind,
      job: Number(r.job),
      codename: String(r.codename),
      from: String(r.sender),
      line: r.line === 'talk' ? 'talk' : 'work',
      text: String(r.text),
      at: Number(r.at),
      wake: r.wake === 1,
      stop: r.stop === 1,
    }))
  }

  taken(id: number, now: number): void {
    this.run('UPDATE message SET taken_at = ? WHERE id = ?', now, id)
  }

  // ── Inside ──

  private openJob(id: number): Job {
    const job = this.job(id)
    if (!job) throw new SquadRefused(`there is no job #${id}`)
    if (job.state !== 'open') throw new SquadRefused(`job #${id} is already ${job.state}`)
    return job
  }

  private end(id: number, state: JobState, now: number): void {
    this.run('UPDATE job SET state = ?, waiting = 0, ended_at = ? WHERE id = ?', state, now, id)
    this.run('DELETE FROM claim WHERE job = ?', id)
  }

  private mayWake(job: number, now: number): boolean {
    const row = this.rows("SELECT count(*) AS n FROM message WHERE job = ? AND wake = 1 AND kind IN ('told', 'question') AND at > ?", job, now - HOUR_MS)[0]
    return Number(row?.n ?? 0) < JOB_WAKES_PER_HOUR
  }

  /** member null: to the leader. */
  private send(member: string | null, kind: SquadMessageKind, job: number, line: SquadLine, text: string, now: number, wake = true, stop = false): void {
    this.run('INSERT INTO message (member, kind, job, sender, line, text, at, wake, stop) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', member, kind, job, this.name, line, text, now, Number(wake), Number(stop))
  }

  private rows(sql: string, ...args: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...args)
  }

  private run(sql: string, ...args: SQLInputValue[]) {
    return this.db.prepare(sql).run(...args)
  }

  /** One change, all or nothing, with no other brain writing in between. */
  private write<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const out = fn()
      this.db.exec('COMMIT')
      return out
    } catch (e) {
      this.db.exec('ROLLBACK')
      throw e
    }
  }
}
