// What a squad of bots shares (docs/SQUAD.md): who is in it, what each is doing, who is called into the game, and where
// each one's panel is. One SQLite file that every brain of the squad opens; each brain is its own process. What the bots
// tell each other goes through the game, as whispers and chat, not through here.

import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue } from 'node:sqlite'
import { isRecord } from '../util.ts'
import { ensureDir } from './files.ts'

export type SquadRole = 'leader' | 'member'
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

/** The change was refused; the message is for the model. */
export class SquadRefused extends Error {}

/** A brain that has shown no sign of life for this long counts as not running. */
export const SQUAD_GONE_MS = 60_000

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
        // A bot of that name with another data directory that is gone: this one takes over its place
        this.run('DELETE FROM member WHERE name = ? AND id <> ?', wanted, this.id)
        this.rename(wanted)
      } catch (e) {
        this.name = wanted
        throw e
      }
      this.run('INSERT INTO member (id, name, role, seen_at, doing) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET role = excluded.role, seen_at = excluded.seen_at', this.id, this.name, this.role, now, '{"state":"idle"}')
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

  /** The bot has a new name: it is still the same bot. */
  private rename(name: string): void {
    if (name === this.name) return
    this.run('UPDATE member SET name = ? WHERE id = ?', name, this.id)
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
