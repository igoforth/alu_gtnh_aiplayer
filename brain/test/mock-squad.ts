// The body's side of a managed squad, for tests: squad.list, squad.start and squad.stop as docs/PROTOCOL.md has them,
// with the cap, the errors and the squad.changed event. It starts no process: an identity only changes state, at once
// (settle: false leaves it at "starting" or "stopping" until the test moves it on).

import type { SquadCustomization, SquadIdentity, SquadIdentityState, SquadListResult, SquadStartResult, SquadStopResult } from '../src/bridge/protocol.ts'
import { SQUAD_JOB_MAX_CHARS, SQUAD_STYLE_MAX_CHARS } from '../src/bridge/protocol.ts'

type Json = Record<string, unknown>

/** How many members run at once, whatever the configuration says. */
export const MOCK_SQUAD_MAX = 6
/** How many identities are kept. */
export const MOCK_SQUAD_STORED_MAX = 24

const COUNTED: readonly SquadIdentityState[] = ['starting', 'running', 'restarting', 'stopping']
const NAME_RE = /^[^\s/§]{1,16}$/
const ACCOUNT_RE = /^[A-Za-z0-9_]{1,16}$/

export interface MockSquadOptions {
  /** Makes the error the surrounding mock answers with. */
  fail(code: string, message: string): Error
  /** Sends an event. */
  emit(event: string, data: Json): void
  now?: () => number
}

export class MockSquad {
  /** What `maxSubordinates` in the mod's configuration lowers the cap to. */
  max = MOCK_SQUAD_MAX
  /** The runtime (the brain's files, Node) is still being prepared: starting answers busy. */
  preparing = false
  /** Whether a started or stopped identity reaches "running" or "stopped" by itself. */
  settle = true
  /** People who have played on the server: their names are not given to a bot. */
  readonly humans = new Set<string>()
  readonly identities: SquadIdentity[] = []
  /** What squad.start's `set` asked to change, as the mod writes it to identity.json for the member's next start. */
  readonly pending = new Map<string, SquadCustomization>()
  private readonly opts: MockSquadOptions

  constructor(opts: MockSquadOptions) {
    this.opts = opts
  }

  /** An identity that is already stored, as after earlier starts. */
  add(name: string, more: Partial<SquadIdentity> = {}): SquadIdentity {
    const identity: SquadIdentity = { id: this.slug(name), name, state: 'stopped', createdAt: this.now(), ...more }
    this.identities.push(identity)
    return identity
  }

  running(): number {
    return this.identities.filter((i) => COUNTED.includes(i.state)).length
  }

  /** Moves an identity on, as the supervisor does when its process comes up, ends or keeps failing. */
  set(id: string, state: SquadIdentityState, more: { reason?: string; error?: string; botOnline?: boolean } = {}): void {
    const identity = this.byId(id)
    identity.state = state
    if (more.error !== undefined) identity.error = more.error
    else delete identity.error
    identity.botOnline = more.botOnline ?? state === 'running'
    this.opts.emit('squad.changed', { id: identity.id, name: identity.name, state, ...(more.reason !== undefined ? { reason: more.reason } : {}) })
  }

  /** The three methods by name; role: who the caller is, when the mock knows. */
  handle(method: 'squad.list' | 'squad.start' | 'squad.stop', p: Json, role?: string): unknown {
    if (role !== undefined && role !== 'leader') throw this.opts.fail('denied', `${method} is only for the leader's brain`)
    if (method === 'squad.list') return this.list()
    if (method === 'squad.start') return this.start(p)
    return this.stop(p)
  }

  /** For a fake game that answers by method name. */
  handlers(): Record<string, (p: Json) => unknown> {
    return {
      'squad.list': (p) => this.handle('squad.list', p),
      'squad.start': (p) => this.handle('squad.start', p),
      'squad.stop': (p) => this.handle('squad.stop', p),
    }
  }

  private list(): SquadListResult {
    return { max: this.max, running: this.running(), identities: this.identities.map((i) => ({ ...i })) }
  }

  private start(p: Json): SquadStartResult {
    const create = p.create as Json | undefined
    let identity: SquadIdentity
    if (create !== undefined) {
      const name = typeof create.name === 'string' ? create.name.trim() : ''
      if (!NAME_RE.test(name)) throw this.opts.fail('bad_request', 'create.name must be 1 to 16 characters with no spaces, slashes or §')
      const custom = this.customization(create)
      if (this.humans.has(name.toLowerCase())) throw this.opts.fail('denied', `${name} is the name of a player who has played here`)
      if (this.identities.some((i) => i.name.toLowerCase() === name.toLowerCase())) throw this.opts.fail('denied', `an identity named ${name} already exists`)
      if (this.identities.length >= MOCK_SQUAD_STORED_MAX) throw this.opts.fail('denied', `${MOCK_SQUAD_STORED_MAX} identities are stored already, the most there can be`)
      this.reserve()
      identity = this.add(name, custom)
    } else {
      if (typeof p.id !== 'string') throw this.opts.fail('bad_request', 'id or create is required')
      identity = this.byId(p.id)
      const set = p.set === undefined ? {} : this.customization(p.set as Json)
      // One that runs already answers with its state
      if (COUNTED.includes(identity.state) && identity.state !== 'stopping') return { id: identity.id, name: identity.name, state: identity.state }
      this.reserve()
      if (Object.keys(set).length > 0) {
        Object.assign(identity, set)
        this.pending.set(identity.id, { ...this.pending.get(identity.id), ...set })
      }
    }
    identity.lastStartedAt = this.now()
    this.set(identity.id, 'starting', { botOnline: false })
    if (this.settle) this.set(identity.id, 'running')
    return { id: identity.id, name: identity.name, state: 'starting' }
  }

  private stop(p: Json): SquadStopResult {
    if (typeof p.id !== 'string') throw this.opts.fail('bad_request', 'id is required')
    const identity = this.byId(p.id)
    if (identity.state === 'stopped' || identity.state === 'failed') return { id: identity.id, state: identity.state }
    this.set(identity.id, 'stopping', { botOnline: false })
    if (this.settle) this.set(identity.id, 'stopped', { reason: 'stopped by the leader' })
    return { id: identity.id, state: 'stopping' }
  }

  /** The only place that lets another process start. */
  private reserve(): void {
    if (this.preparing) throw this.opts.fail('busy', 'the runtime for brains is still being prepared')
    const cap = Math.min(this.max, MOCK_SQUAD_MAX)
    if (this.running() >= cap) throw this.opts.fail('denied', `the squad already runs ${this.running()} members, the most allowed (${cap})`)
  }

  private customization(raw: Json): SquadCustomization {
    const out: SquadCustomization = {}
    for (const [key, max] of [['job', SQUAD_JOB_MAX_CHARS], ['style', SQUAD_STYLE_MAX_CHARS]] as const) {
      const value = raw[key]
      if (value === undefined) continue
      if (typeof value !== 'string' || value.length > max) throw this.opts.fail('bad_request', `${key} must be text of at most ${max} characters`)
      out[key] = value
    }
    if (raw.skin !== undefined) {
      if (typeof raw.skin !== 'string' || (raw.skin !== '' && !ACCOUNT_RE.test(raw.skin))) throw this.opts.fail('bad_request', 'skin must be the name of a Minecraft account')
      out.skin = raw.skin
    }
    return out
  }

  private byId(id: string): SquadIdentity {
    const identity = this.identities.find((i) => i.id === id)
    if (!identity) throw this.opts.fail('not_found', `no identity with id ${id}`)
    return identity
  }

  private slug(name: string): string {
    const base = name.toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 28) || 'bot'
    let id = base
    for (let n = 2; this.identities.some((i) => i.id === id); n++) id = `${base}-${n}`
    return id
  }

  private now(): number {
    return (this.opts.now ?? Date.now)()
  }
}
