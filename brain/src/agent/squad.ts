// A bot's place in its squad (docs/SQUAD.md): tells the other brains what this bot is doing, answers the leader's call into
// the game, says which whispers come from squad-mates and how often they may wake this bot, and writes the few lines about
// the squad in "Current state". What the bots tell each other goes through the game, not through here.
// Each brain looks at the shared file once a second.

import { N_, _, t } from '../i18n/agent.ts'
import { SQUAD_GONE_MS } from '../store/squad.ts'
import type { Doing, SquadMember, SquadStore } from '../store/squad.ts'
import type { SquadAccess } from '../tools/types.ts'
import { errorText } from '../util.ts'
import { agoText } from './events.ts'

/** How this bot comes into the game and leaves it (main.ts). */
export interface SquadBody {
  /** Called in, or sent out, by the leader. */
  set(online: boolean): Promise<void>
}

export interface SquadDeps {
  store: SquadStore
  botName(): string
  /** What this bot is doing now. */
  doing(): Doing
  /** The bot's own body, seen from outside the conversation. */
  body: SquadBody
  /** A line for the activity log. */
  log(text: string, detail?: string): void
  now(): number
  /** How often to look at the shared file (tests make it shorter). */
  pollMs?: number
}

const POLL_MS = 1000
/** An unchanged "what it is doing" is written again this often, as a sign of life. */
const BEAT_MS = 10_000
/** A call into the game that failed is tried again after this long. */
const CALL_RETRY_MS = 30_000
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
  private busy = false
  private lastBeat = 0
  private lastDoing = ''
  private nextCall = 0
  /** The last error from the shared file, so that the same one is logged once. */
  private lastError = ''
  /** When each squad-mate's whispers woke this bot, within the last hour. */
  private readonly woke = new Map<string, number[]>()

  constructor(deps: SquadDeps) {
    this.deps = deps
    this.store = deps.store
  }

  start(): void {
    this.timer = setInterval(() => void this.poll(), this.deps.pollMs ?? POLL_MS)
    this.timer.unref?.()
    void this.poll()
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

  private async poll(): Promise<void> {
    if (this.busy) return
    this.busy = true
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
      await this.answerCall(now)
      this.lastError = ''
    } catch (e) {
      const error = errorText(e)
      if (error !== this.lastError) this.deps.log(_("Could not read the squad's shared file; trying again every second: {{error}}", { error }))
      this.lastError = error
    } finally {
      this.busy = false
    }
  }

  private async answerCall(now: number): Promise<void> {
    const come = this.store.called()
    if (come === undefined || now < this.nextCall) return
    try {
      await this.deps.body.set(come)
      this.store.answered(come)
      this.nextCall = 0
      this.deps.log(come ? _('Came into the game: the leader of the squad called.') : _('Left the game: the leader of the squad sent it out.'))
    } catch (e) {
      this.nextCall = now + CALL_RETRY_MS
      this.deps.log(_('The leader of the squad called, but coming in or leaving failed; trying again in {{seconds}} seconds: {{error}}', { seconds: CALL_RETRY_MS / 1000, error: errorText(e) }))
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
  stateText(): string {
    const now = this.deps.now()
    const self = this.store.self().toLowerCase()
    const others = this.store.members().filter((m) => m.name.toLowerCase() !== self)
    if (others.length === 0) return _('Your squad: no one else has joined yet.')
    return [
      _('Your squad:'),
      ...others.map((m) => {
        const line = { name: m.name, doing: this.memberText(m, now) }
        return m.role === 'leader' ? _('- {{name}}, the leader: {{doing}}', line) : _('- {{name}}: {{doing}}', line)
      }),
    ].join('\n')
  }

  /** What the tools use. */
  access(): SquadAccess {
    return {
      summon: (name, come) => {
        const member = this.store.summon(name, come, this.deps.now())
        this.deps.log(come ? _('Called {{name}} into the game.', { name: member.name }) : _('Sent {{name}} out of the game.', { name: member.name }))
        return come ? `${member.name} is called and should be in the game within a few seconds; the state you are shown says when. Until it is in, it hears no whisper.` : `${member.name} is told to leave.`
      },
      mate: (name) => this.mate(name),
    }
  }
}
