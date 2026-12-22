// A bot's place in its squad (docs/SQUAD.md): takes what the other brains sent (store/squad.ts) and hands it to the right
// line, tells them what this bot is doing, and writes the few lines about the squad in "Current state".
// Each brain looks at the shared file once a second. What it finds is handed on as a "squad" event.

import { N_, _, t } from '../i18n/agent.ts'
import { SQUAD_GONE_MS, jobLabel } from '../store/squad.ts'
import type { Claim, Doing, Job, SquadMember, SquadMessage, SquadStore } from '../store/squad.ts'
import type { LineName, SquadAccess } from '../tools/types.ts'
import { errorText, firstLine } from '../util.ts'
import { agoText } from './events.ts'
import type { AgentEvent } from './events.ts'

export type SquadEvent = Extract<AgentEvent, { type: 'squad' }>

/** How this bot comes into the game and leaves it (main.ts). */
export interface SquadBody {
  /** undefined: not known right now. */
  online(): boolean | undefined
  /** It went offline by itself for want of anything to do, and may come back by itself. */
  away(): boolean
  comeBack(): Promise<void>
  /** Called in, or sent out, by the leader. */
  set(online: boolean): Promise<void>
}

export interface SquadDeps {
  store: SquadStore
  botName(): string
  /** What this bot is doing now. */
  doing(): Doing
  deliver(ev: SquadEvent): void
  /** The bot's own body, seen from outside the conversation. */
  body: SquadBody
  /** The leader canceled a job and wants the body stopped as well. */
  stopBody(reason: string): Promise<void>
  /** A line for the activity log. */
  log(text: string, detail?: string): void
  now(): number
  /** How often to look at the shared file (tests make it shorter). */
  pollMs?: number
}

const POLL_MS = 1000
/** An unchanged "what it is doing" is written again this often, as a sign of life. */
const BEAT_MS = 10_000
/** A model outage is passed on to the leader at most this often. */
const TROUBLE_GAP_MS = 30 * 60_000
/** A brain that is down for a restart is back well within this; after it the leader is told. */
const LOST_AFTER_MS = 2 * 60_000
/** A call into the game that failed is tried again after this long. */
const CALL_RETRY_MS = 30_000
const JOB_START_CHARS = 100
const JOB_OWN_CHARS = 300
const WORD_CHARS = 160
const ENDED_SHOWN = 5

const start = (text: string, max: number): string => {
  const line = text.replace(/\s+/g, ' ')
  return line.length > max ? `${line.slice(0, max)}…` : line
}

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
  private lastTrouble = 0
  private nextCall = 0
  /** Members with open jobs whose brain has gone quiet: when that was first seen, and whether the leader was told. */
  private readonly lost = new Map<string, { since: number; told: boolean }>()
  /** The last error from the shared file, so that the same one is logged once. */
  private lastError = ''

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

  /** Jobs this bot still has to work on: a member's open ones that are not waiting for the leader's answer. */
  toDo(): { id: number; text: string }[] {
    if (this.store.role !== 'member') return []
    return this.store
      .openJobs()
      .filter((j) => !j.waiting)
      .map((j) => ({ id: j.id, text: `"${j.codename}": ${j.text}` }))
  }

  hasOpenJobs(): boolean {
    return this.store.role === 'member' && this.store.openJobs().length > 0
  }

  /** The work line cannot go on (the program noticed, not the model): the leader hears of it for every open job. */
  trouble(text: string): void {
    const now = this.deps.now()
    if (this.store.role !== 'member' || now - this.lastTrouble < TROUBLE_GAP_MS) return
    const jobs = this.store.openJobs()
    if (jobs.length > 0) this.lastTrouble = now
    for (const job of jobs) this.store.report(job.id, 'trouble', text, now)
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
      const waiting = this.store.waiting()
      if (waiting.some((m) => m.wake) && this.deps.body.online() === false && this.deps.body.away()) await this.deps.body.comeBack()
      // A member outside the game cannot work: what it is sent waits until it is in. The leader hears of everything at once
      if (this.store.role === 'leader' || this.deps.body.online() !== false) {
        for (const m of waiting) {
          if (!this.timer) return
          await this.take(m)
        }
      }
      if (this.store.role === 'leader') this.checkLost(now)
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

  private async take(m: SquadMessage): Promise<void> {
    if (m.stop) await this.deps.stopBody(m.text)
    // After stopping the body: only something that came later than the stop sets the work line going again
    const time = m.stop ? this.deps.now() + 1 : m.at
    this.deps.deliver({ type: 'squad', time, kind: m.kind, job: m.job, codename: m.codename, from: m.from, line: this.store.role === 'member' ? 'work' : m.line, wake: m.wake, text: m.text, ...(m.stop ? { stopped: true } : {}) })
    this.store.taken(m.id, this.deps.now())
  }

  /** A member's brain went away with jobs open: nothing would ever come back, so the leader is told, once. */
  private checkLost(now: number): void {
    const jobs = this.store.openJobs()
    for (const m of this.store.members()) {
      const key = m.name.toLowerCase()
      const own = jobs.filter((j) => j.to.toLowerCase() === key)
      if (own.length === 0 || now - m.seenAt < SQUAD_GONE_MS) {
        this.lost.delete(key)
        continue
      }
      const gone = this.lost.get(key) ?? { since: now, told: false }
      this.lost.set(key, gone)
      if (gone.told || now - gone.since < LOST_AFTER_MS) continue
      gone.told = true
      this.deps.deliver({ type: 'squad', time: now, kind: 'lost', job: own[0]!.id, codename: own[0]!.codename, from: m.name, line: own[0]!.line, wake: true, text: own.map((j) => `#${jobLabel(j)}`).join(', ') })
    }
  }

  // ── For the model ──

  private memberText(m: SquadMember, now: number): string {
    if (now - m.seenAt >= SQUAD_GONE_MS) {
      return m.seenAt === 0 ? _('its brain is not running') : _('its brain is not running (last seen {{ago}} ago)', { ago: agoText(now - m.seenAt) })
    }
    return t(DOING[m.doing.state], { detail: m.doing.detail ?? '?' })
  }

  /** The latest word on a job, or that it waits for an answer; empty when there is none. */
  private wordText(j: Job, now: number, max: number): string {
    if (!j.last) return ''
    const word = { ago: agoText(now - j.last.at), text: start(j.last.text, max) }
    if (j.waiting && j.last.kind === 'question') return _('it is waiting for your answer (asked {{ago}} ago): {{text}}', word)
    return _('last word ({{ago}} ago): {{text}}', word)
  }

  private claimsText(claims: readonly Claim[]): string {
    return claims.map((c) => _('{{what}} ({{who}})', { what: c.what, who: c.by })).join(_('; '))
  }

  /** The squad's part of "Current state". */
  stateText(): string {
    const now = this.deps.now()
    const lines: string[] = []
    const others = this.store.claims().filter((c) => c.by.toLowerCase() !== this.store.self().toLowerCase())
    if (this.store.role === 'leader') {
      const members = this.store.members().filter((m) => m.role === 'member')
      const jobs = this.store.openJobs()
      if (members.length === 0) return _('Your squad: no member has joined yet.')
      lines.push(_('Your squad:'))
      for (const m of members) {
        const own = jobs.filter((j) => j.to.toLowerCase() === m.name.toLowerCase())
        const doing = this.memberText(m, now)
        lines.push(own.length === 0 ? _('- {{name}}: {{doing}}; no open job', { name: m.name, doing }) : _('- {{name}}: {{doing}}', { name: m.name, doing }))
        for (const j of own) {
          const word = this.wordText(j, now, WORD_CHARS)
          const head = _('job #{{id}} (given {{ago}} ago): {{text}}', { id: jobLabel(j), ago: agoText(now - j.at), text: start(j.text, JOB_START_CHARS) })
          lines.push(`  ${word ? _('{{job}} — {{word}}', { job: head, word }) : head}`)
        }
      }
    } else {
      const jobs = this.store.openJobs()
      lines.push(jobs.length === 0 ? _('Jobs from your leader: none open.') : _('Jobs from your leader, open:'))
      for (const j of jobs) {
        const job = _('#{{id}} (given {{ago}} ago): {{text}}', { id: jobLabel(j), ago: agoText(now - j.at), text: start(j.text, JOB_OWN_CHARS) })
        lines.push(`- ${j.waiting ? _('{{job}} — waiting for the answer to your question', { job }) : job}`)
      }
    }
    if (others.length > 0) lines.push(_('Claimed by others in the squad: {{claims}}', { claims: this.claimsText(others) }))
    return lines.join('\n')
  }

  /** What the tools of one line use. */
  access(line: LineName): SquadAccess {
    const now = (): number => this.deps.now()
    const quiet = 'It arrives as background and wakes no one: there have been many questions and answers about this job in the last hour. Ending the job, or a new job, still gets through.'
    return {
      summon: (name, come) => {
        const member = this.store.summon(name, come, now())
        this.deps.log(come ? _('Called {{name}} into the game.', { name: member.name }) : _('Sent {{name}} out of the game.', { name: member.name }))
        return come ? `${member.name} is called and should be in the game within a few seconds; the state you are shown says when. A job can be given to it already.` : `${member.name} is told to leave; its open jobs are kept.`
      },
      assign: (to, codename, text) => {
        const job = this.store.assign(to, codename, text, line, now())
        const member = this.store.members().find((m) => m.name.toLowerCase() === job.to.toLowerCase())
        const gone = member !== undefined && now() - member.seenAt >= SQUAD_GONE_MS
        this.deps.log(_('Gave {{name}} job #{{id}}: {{text}}', { name: job.to, id: jobLabel(job), text: firstLine(text, 120) }), text)
        return `Job #${jobLabel(job)} given to ${job.to}. ${gone ? 'Its brain is not running right now: the job is kept, and it gets it when it is back.' : member?.doing.state === 'offline' ? 'It is not in the game: it gets the job once it is (summon).' : 'What it asks and its result come to you as events.'}`
      },
      tell: (id, text) => {
        const { job, wake } = this.store.tell(id, text, line, now())
        this.deps.log(_('To {{name}} about job #{{id}}: {{text}}', { name: job.to, id: jobLabel(job), text: firstLine(text, 120) }), text)
        return `Sent to ${job.to} about job #${id}.${job.waiting ? ' It was waiting for an answer from you; this is what it gets.' : ''}${wake ? '' : ` ${quiet}`}`
      },
      cancel: (id, reason, stop) => {
        const job = this.store.cancel(id, reason, stop, line, now())
        this.deps.log(_('Took back job #{{id}} from {{name}}: {{text}}', { name: job.to, id: jobLabel(job), text: firstLine(reason || job.text, 120) }))
        return `Job #${id} is canceled and ${job.to} is told${stop ? '; its body is stopped as soon as its brain reads this (within a second or two while it is running)' : '; it winds down by itself'}. What it had already done stays done, and what it claimed for the job is released.`
      },
      report: (id, kind, text) => {
        const { job, wake } = this.store.report(id, kind, text, now())
        this.deps.log(_('To the leader about job #{{id}} ({{kind}}): {{text}}', { id: jobLabel(job), kind, text: firstLine(text, 120) }), text)
        if (kind === 'done' || kind === 'failed') return `Job #${id} is ended as ${kind}; the leader gets your text, and what you claimed for the job is released.`
        if (kind === 'progress') return 'Noted. The leader sees it the next time it is woken; it does not wake it.'
        return `Sent as a question about job #${id}. The answer comes back as a message about the job. You are not reminded of this job while it waits.${wake ? '' : ` ${quiet}`}`
      },
      status: (id) => this.statusText(id),
      claim: (what, opts) => {
        const c = this.store.claim(what, opts, now())
        return `Claimed: "${c.what}"${c.job !== undefined ? ` for job #${c.job} (released when it ends)` : ' (until you release it)'}. The rest of the squad sees it.`
      },
      release: (what) => {
        const c = this.store.release(what)
        return `Released: "${c.what}"${c.by.toLowerCase() !== this.store.self().toLowerCase() ? ` (it was ${c.by}'s)` : ''}.`
      },
    }
  }

  private jobText(j: Job, now: number): string {
    const lines = [`Job #${jobLabel(j)}, ${j.to}, ${j.state}, given ${agoText(now - j.at)} ago${j.endedAt !== undefined ? `, ended ${agoText(now - j.endedAt)} ago` : ''}:`, j.text]
    if (j.last) lines.push(`Latest from ${j.to} (${j.last.kind}, ${agoText(now - j.last.at)} ago)${j.waiting ? ', waiting for an answer' : ''}: ${j.last.text}`)
    return lines.join('\n')
  }

  /** The whole of squad_status. */
  private statusText(id?: number): string {
    const now = this.deps.now()
    if (id !== undefined) {
      const job = this.store.job(id)
      return job ? this.jobText(job, now) : `There is no job #${id}.`
    }
    const self = this.store.self().toLowerCase()
    const out = ['Squad:']
    for (const m of this.store.members()) out.push(`- ${m.name}${m.name.toLowerCase() === self ? ' (you)' : ''}, ${m.role}: ${this.memberText(m, now)}`)
    const open = this.store.openJobs()
    out.push(open.length === 0 ? 'No open job.' : `Open jobs (${open.length}):`, ...open.map((j) => this.jobText(j, now)))
    const ended = this.store.endedJobs(ENDED_SHOWN)
    if (ended.length > 0) out.push('Ended last:', ...ended.map((j) => `- #${jobLabel(j)} ${j.to} ${j.state} ${agoText(now - (j.endedAt ?? j.at))} ago: ${start(j.text, JOB_START_CHARS)}${j.last ? ` → ${start(j.last.text, WORD_CHARS)}` : ''}`))
    const claims = this.store.claims()
    out.push(claims.length === 0 ? 'Nothing is claimed.' : 'Claimed:', ...claims.map((c) => `- ${c.what}: ${c.by}${c.job !== undefined ? `, job #${c.job}` : ''}, for ${agoText(now - c.at)}${c.note ? ` (${c.note})` : ''}`))
    return out.join('\n')
  }
}
