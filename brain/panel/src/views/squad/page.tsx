'use client'

// The Squad page: all of the bots at once, whichever one is shown.
//   Each bot: what it is doing, its open jobs, bringing it into the game or taking it out, stopping it.
//   The jobs the leader gave out, the latest word on each; what is claimed; what ended lately.
//   A line to the leader: that is who gives the others their work.

import { useState } from 'react'
import { PlayerHead } from '@/components/sprites'
import { ActButton, Badge, Empty } from '@/components/ui'
import { N_, useTranslation } from '@/i18n'
import { act, api } from '@/lib/api'
import { botHref } from '@/lib/bot'
import { useClock } from '@/lib/clock'
import { serverNow } from '@/lib/data'
import { duration } from '@/lib/format'
import { type SquadBot, type SquadJob, type SquadView, addressOf, doingOf, isBusy, jobsOf, refreshSquad, skinOf, useSquad } from '@/lib/squad'
import { toast } from '@/lib/toast'
import type { PageProps } from '../types'

const stop = (bot: SquadBot, reason: string) => api('POST', '/work/stop', { reason }, addressOf(bot))

function BotCard({ bot, squad }: { bot: SquadBot; squad: SquadView }) {
  const { _ } = useTranslation()
  const doing = doingOf(bot)
  const jobs = jobsOf(squad, bot)
  const outside = bot.doing.state === 'offline'
  return (
    <section className={`card squad-bot ${bot.role}`} aria-label={bot.name}>
      <div className="squad-bot-head">
        <PlayerHead name={bot.name} skin={skinOf(bot)} scale={5} />
        <div className="fill">
          <h3>
            <a href={botHref(addressOf(bot), '#now')}>{bot.name}</a>
            {bot.role === 'leader' ? <Badge text={_('Leader')} /> : null}
          </h3>
          <span className={`state ${doing.tone}`} title={doing.hint}>
            {doing.text}
          </span>
          {bot.role === 'member' ? (
            <p className="muted squad-bot-jobs">{jobs.length === 0 ? _('No open jobs') : jobs.map((j) => j.codename).join(_(', '))}</p>
          ) : null}
        </div>
      </div>
      <div className="row">
        <ActButton
          className="small danger"
          disabled={!isBusy(bot)}
          run={() => stop(bot, _('The owner clicked "Stop everything" on the panel'))}
          ok={_('{{name}} stopped', { name: bot.name })}
          after={() => void refreshSquad()}
        >
          {_('Stop')}
        </ActButton>
        <ActButton
          className="small quiet"
          disabled={!bot.running}
          run={() => {
            if (outside) return api('POST', '/bot/spawn', {}, addressOf(bot))
            return confirm(_('Take {{name}} offline? The task it is doing will be interrupted.', { name: bot.name }))
              ? api('POST', '/bot/despawn', {}, addressOf(bot))
              : undefined
          }}
          ok={outside ? _('Brought it online') : _('Took it offline')}
          after={() => void refreshSquad()}
        >
          {outside ? _('Bring online') : _('Take offline')}
        </ActButton>
      </div>
    </section>
  )
}

/** What the member's last word on a job is. */
const WORDS: Record<string, string> = {
  progress: N_('Progress'),
  question: N_('Question'),
  done: N_('Result'),
  failed: N_('Why it failed'),
  trouble: N_('Trouble'),
}
const ENDINGS: Record<string, { tone: string; text: string }> = {
  done: { tone: 'ok', text: N_('Done') },
  failed: { tone: 'bad', text: N_('Failed') },
  canceled: { tone: '', text: N_('Canceled') },
}

const MINUTE_MS = 60_000
/** How long ago, to the minute. */
function Ago({ at, className }: { at: number; className: string }) {
  const { _ } = useTranslation()
  useClock()
  const minutes = Math.floor(Math.max(0, serverNow() - at) / MINUTE_MS)
  const text = minutes < 1 ? _('just now') : minutes < 60 ? _('{{m}} min ago', { m: minutes }) : _('{{time}} ago', { time: duration(minutes * MINUTE_MS) })
  return <span className={className}>{text}</span>
}

function JobRow({ job, leader }: { job: SquadJob; leader: string }) {
  const { _, t } = useTranslation()
  const ending = ENDINGS[job.state]
  return (
    <li className="squad-job">
      <details>
        <summary>
          <span className="squad-job-name">{job.codename}</span>
          <span className="muted">{job.to}</span>
          {job.waiting ? <Badge tone="warn" text={_('Waiting for {{name}} to answer', { name: leader })} /> : null}
          {ending ? <Badge tone={ending.tone} text={t(ending.text)} /> : null}
          <Ago at={job.endedAt ?? job.at} className="muted squad-job-when" />
        </summary>
        <p className="squad-job-text">{job.text}</p>
      </details>
      {job.last ? (
        <p className={`squad-job-last${job.last.kind === 'question' && job.waiting ? ' warn' : ''}`}>
          <span className="label">{t(WORDS[job.last.kind] ?? job.last.kind)}</span> {job.last.text}
        </p>
      ) : null}
    </li>
  )
}

/** Something to tell the leader: the same as writing to it on its own page. */
function TellLeader({ leader }: { leader: SquadBot }) {
  const { _ } = useTranslation()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <form
      className="card quick-say"
      onSubmit={async (ev) => {
        ev.preventDefault()
        const said = text.trim()
        if (!said) return
        setBusy(true)
        const sent = await act(() => api('POST', '/command', { text: said }, addressOf(leader)), _('Sent to {{name}}', { name: leader.name }))
        setBusy(false)
        if (sent) setText('')
      }}
    >
      <input
        type="text"
        maxLength={2000}
        aria-label={_('An order for {{name}}', { name: leader.name })}
        placeholder={_('Tell {{name}} what you want done; it hands out the work', { name: leader.name })}
        value={text}
        onChange={(ev) => setText(ev.target.value)}
      />
      <button type="submit" className="primary" disabled={busy}>
        {_('Send')}
      </button>
    </form>
  )
}

export function SquadPage(_props: PageProps) {
  const { _ } = useTranslation()
  const squad = useSquad()
  const leader = squad?.members.find((m) => m.role === 'leader')
  if (!squad || !leader) {
    return (
      <section id="page-squad" className="page" aria-label={_('Squad')}>
        <Empty title={_('No squad to show')} hint={_('Only the panel of a bot that leads a squad shows it.')} />
      </section>
    )
  }
  const busy = squad.members.filter(isBusy)
  return (
    <section id="page-squad" className="page page-squad" aria-label={_('Squad')}>
      <div className="row">
        <h1 className="page-title fill">{_('Squad')}</h1>
        <ActButton
          className={`stop-all${busy.length > 0 ? ' armed' : ''}`}
          disabled={busy.length === 0}
          title={_('Stop everything every bot of the squad is doing')}
          run={async () => {
            const reason = _('The owner clicked "Stop everything" on the panel')
            const results = await Promise.allSettled(busy.map((bot) => stop(bot, reason)))
            const failed = busy.filter((_bot, n) => results[n]?.status === 'rejected').map((bot) => bot.name)
            if (failed.length > 0) throw new Error(_('Could not stop {{names}}; the others stopped', { names: failed.join(_(', ')) }))
            toast(_('Everyone stopped'))
          }}
          after={() => void refreshSquad()}
        >
          {_('Stop everyone')}
        </ActButton>
      </div>
      <div className="squad-bots">
        {squad.members.map((bot) => (
          <BotCard key={bot.id} bot={bot} squad={squad} />
        ))}
      </div>
      <TellLeader leader={leader} />
      <section className="card">
        <h2>{_('Open jobs')}</h2>
        {squad.jobs.length === 0 ? (
          <p className="muted">{_('None. {{name}} gives out jobs when you ask for something the others can do.', { name: leader.name })}</p>
        ) : (
          <ul className="squad-jobs">
            {squad.jobs.map((j) => (
              <JobRow key={j.id} job={j} leader={leader.name} />
            ))}
          </ul>
        )}
      </section>
      {squad.claims.length > 0 ? (
        <section className="card">
          <h2>{_('In use')}</h2>
          <ul className="squad-jobs">
            {squad.claims.map((c) => (
              <li key={c.what} className="squad-claim">
                <span className="squad-job-name">{c.what}</span>
                <span className="muted">{c.note ? _('{{name}}: {{note}}', { name: c.by, note: c.note }) : c.by}</span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {squad.ended.length > 0 ? (
        <section className="card">
          <h2>{_('Ended lately')}</h2>
          <ul className="squad-jobs">
            {squad.ended.map((j) => (
              <JobRow key={j.id} job={j} leader={leader.name} />
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  )
}
