'use client'

// The Squad page: all of the bots at once, whichever one is shown.
//   Each bot: what it is doing, bringing it into the game or taking it out, stopping it.
//   A line to the leader: that is who tells the others what to do.

import { useState } from 'react'
import { PlayerHead } from '@/components/sprites'
import { ActButton, Badge, Empty } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { act, api } from '@/lib/api'
import { botHref } from '@/lib/bot'
import { type SquadBot, addressOf, doingOf, isBusy, refreshSquad, skinOf, useSquad } from '@/lib/squad'
import { toast } from '@/lib/toast'
import type { PageProps } from '../types'

const stop = (bot: SquadBot, reason: string) => api('POST', '/work/stop', { reason }, addressOf(bot))

function BotCard({ bot }: { bot: SquadBot }) {
  const { _ } = useTranslation()
  const doing = doingOf(bot)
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
          <BotCard key={bot.id} bot={bot} />
        ))}
      </div>
      <TellLeader leader={leader} />
    </section>
  )
}
