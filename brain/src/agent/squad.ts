// A bot's place in its squad (docs/SQUAD.md): tells the other brains what this bot is doing, says which whispers come
// from squad-mates and how often they may wake this bot, and writes the few lines about the squad in "Current state".
// What the bots tell each other goes through the game, not through here.
// Each brain looks at the shared file once a second.

import { N_, _, t } from '../i18n/agent.ts'
import { SQUAD_GONE_MS } from '../store/squad.ts'
import type { Doing, SquadMember, SquadStore } from '../store/squad.ts'
import type { SquadAccess } from '../tools/types.ts'
import { errorText } from '../util.ts'
import { agoText } from './events.ts'

export interface SquadDeps {
  store: SquadStore
  botName(): string
  /** What this bot is doing now. */
  doing(): Doing
  /** A line for the activity log. */
  log(text: string, detail?: string): void
  now(): number
  /** How often to look at the shared file (tests make it shorter). */
  pollMs?: number
}

const POLL_MS = 1000
/** An unchanged "what it is doing" is written again this often, as a sign of life. */
const BEAT_MS = 10_000
/**
 * Whispers from one squad-mate wake this bot at most this often per hour. Beyond that they still arrive, as background:
 * two models being polite to each other would otherwise go on, at the owner's cost, with no one watching.
 */
export const MATE_WAKES_PER_HOUR = 20
const HOUR_MS = 3_600_000

const DOING: Record<Doing['state'], string> = {
  idle: N_('idle'),
  thinking: N_('thinking'),
  task: N_('its body is on a task ({{detail}})'),
  routine: N_('running a routine ({{detail}})'),
  offline: N_('its body is offline'),
  stuck: N_('its model interface is failing ({{detail}})'),
}

export class Squad {
  readonly store: SquadStore
  private readonly deps: SquadDeps
  private timer: NodeJS.Timeout | undefined
  private lastBeat = 0
  private lastDoing = ''
  /** The last error from the shared file, so that the same one is logged once. */
  private lastError = ''
  /** When each squad-mate's whispers woke this bot, within the last hour. */
  private readonly woke = new Map<string, number[]>()

  constructor(deps: SquadDeps) {
    this.deps = deps
    this.store = deps.store
  }

  start(): void {
    this.timer = setInterval(() => this.poll(), this.deps.pollMs ?? POLL_MS)
    this.timer.unref?.()
    this.poll()
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    try {
      this.store.leave()
    } catch {
      /* the others notice by themselves after SQUAD_GONE_MS */
    }
  }

  /** Another bot of the squad by that name, spelled as the squad has it. */
  mate(name: string): string | undefined {
    const key = name.trim().toLowerCase()
    if (key.length === 0 || key === this.store.self().toLowerCase()) return undefined
    return this.store.members().find((m) => m.name.toLowerCase() === key)?.name
  }

  /** Whether a whisper that this squad-mate sends now wakes this bot, and counts it if so. */
  wakes(from: string): boolean {
    const key = from.toLowerCase()
    const now = this.deps.now()
    const recent = (this.woke.get(key) ?? []).filter((at) => now - at < HOUR_MS)
    const wake = recent.length < MATE_WAKES_PER_HOUR
    if (wake) recent.push(now)
    this.woke.set(key, recent)
    return wake
  }

  /** Clears the idle chatter counters once real player or in-game task activity occurs on this bot. */
  resetWakes(): void {
    this.woke.clear()
  }

  private poll(): void {
    try {
      const now = this.deps.now()
      const name = this.deps.botName()
      const doing = this.deps.doing()
      const key = JSON.stringify([name, doing])
      if (key !== this.lastDoing || now - this.lastBeat >= BEAT_MS) {
        this.store.beat(name, doing, now)
        this.lastDoing = key
        this.lastBeat = now
      }
      this.lastError = ''
    } catch (e) {
      const error = errorText(e)
      if (error !== this.lastError) this.deps.log(_("Could not read the squad's shared file; trying again every second: {{error}}", { error }))
      this.lastError = error
    }
  }

  // ── For the model ──

  private memberText(m: SquadMember, now: number): string {
    if (now - m.seenAt >= SQUAD_GONE_MS) {
      return m.seenAt === 0 ? _('its brain is not running') : _('its brain is not running (last seen {{ago}} ago)', { ago: agoText(now - m.seenAt) })
    }
    return t(DOING[m.doing.state], { detail: m.doing.detail ?? '?' })
  }

  /** The squad's part of "Current state": the others, and what each is doing. */
  stateText(line: 'talk' | 'work' = 'talk'): string {
    const now = this.deps.now()
    const self = this.store.self().toLowerCase()
    const others = this.store.members().filter((m) => m.name.toLowerCase() !== self)
    if (others.length === 0) return line === 'work' ? '' : _('Your squad: no one else has joined yet.')
    const running = others.filter((m) => now - m.seenAt < SQUAD_GONE_MS)
    const stopped = others.filter((m) => now - m.seenAt >= SQUAD_GONE_MS)
    if (line === 'work' && running.length === 0) return ''
    const activeLines = running.map((m) => {
      const entry = { name: m.name, doing: this.memberText(m, now) }
      return m.role === 'leader' ? _('- {{name}}, the leader: {{doing}}', entry) : _('- {{name}}: {{doing}}', entry)
    })
    if (line === 'work') return [_('Your squad:'), ...activeLines].join('\n')
    const stoppedNames = stopped.map((m) => (m.role === 'leader' ? _('{{name}} (the leader)', { name: m.name }) : m.name)).join(_(', '))
    if (running.length === 0) return _('Your squad: not running ({{names}}).', { names: stoppedNames })
    return [
      _('Your squad:'),
      ...activeLines,
      ...(stopped.length > 0 ? [_('- Not running: {{names}}', { names: stoppedNames })] : []),
    ].join('\n')
  }

  /** What the tools use. */
  access(): SquadAccess {
    return {
      log: (text) => this.deps.log(text),
      mate: (name) => this.mate(name),
    }
  }
}
