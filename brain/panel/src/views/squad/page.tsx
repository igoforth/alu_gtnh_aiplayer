'use client'

// The Squad page: all of the bots at once, whichever one is shown.
//   Each bot: what it is doing, stopping it, and bringing it into the game or taking it out. A member the game server
//   keeps is started and sent out instead: that starts and ends its brain.
//   A new member, when the game server runs the squad: its name, and what it does, how it speaks and what it wears.
//   A line to the leader: that is who tells the others what to do.

import { useState } from 'react'
import { PlayerHead } from '@/components/sprites'
import { ActButton, Badge, Empty, Field } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { act, api } from '@/lib/api'
import { botHref } from '@/lib/bot'
import {
  type SquadBot,
  type SquadIdentity,
  type SquadView,
  addressOf,
  doingOf,
  hasProcess,
  identityOf,
  isBusy,
  processOf,
  refreshSquad,
  skinOf,
  unjoined,
  useSquad,
} from '@/lib/squad'
import { toast } from '@/lib/toast'
import type { PageProps } from '../types'

const stop = (bot: SquadBot, reason: string) => api('POST', '/work/stop', { reason }, addressOf(bot))

/** Starts a kept member's brain, or sends the member out: its body leaves the game and its brain ends. */
function ProcessButton({ member, full }: { member: SquadIdentity; full: boolean }) {
  const { _ } = useTranslation()
  if (hasProcess(member)) {
    return (
      <ActButton
        className="small quiet"
        disabled={member.state === 'stopping'}
        title={_('Its body leaves the game and its brain ends. Its memory and settings are kept.')}
        run={() =>
          confirm(_('Send {{name}} out? The task it is doing will be interrupted, and its brain ends.', { name: member.name }))
            ? api('POST', '/squad/stop', { id: member.id })
            : undefined
        }
        ok={_('Sent {{name}} out', { name: member.name })}
        after={() => void refreshSquad()}
      >
        {_('Send out')}
      </ActButton>
    )
  }
  return (
    <ActButton
      className="small quiet"
      disabled={full}
      title={full ? _('As many members are running as the game server allows at once') : _('The game server starts its brain, and it comes into the game')}
      run={() => api('POST', '/squad/start', { id: member.id })}
      ok={_('Starting {{name}}', { name: member.name })}
      after={() => void refreshSquad()}
    >
      {_('Start')}
    </ActButton>
  )
}

function BotCard({ bot, squad }: { bot: SquadBot; squad: SquadView }) {
  const { _ } = useTranslation()
  const member = identityOf(squad, bot)
  // A member whose brain is not running: the game server knows whether it is starting, stopped or failing
  const doing = member && !bot.running ? processOf(member) : doingOf(bot)
  const outside = bot.doing.state === 'offline'
  const full = squad.managed !== undefined && squad.managed.running >= squad.managed.max
  return (
    <section className={`card squad-bot flex flex-col justify-between ${bot.role}`} aria-label={bot.name}>
      <div className="flex gap-3">
        <PlayerHead name={bot.name} skin={skinOf(bot)} scale={5} />
        <div className="fill">
          <h3>
            <a href={botHref(addressOf(bot), '#now')}>{bot.name}</a>
            {bot.role === 'leader' ? <Badge text={_('Leader')} /> : null}
          </h3>
          <span className={`state ${doing.tone}`} title={doing.hint}>
            {doing.text}
          </span>
          {member?.job ? <p className="mt-1.5 text-muted text-xs wrap-anywhere">{member.job}</p> : null}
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
        {member ? <ProcessButton member={member} full={full} /> : <OnlineButton bot={bot} outside={outside} />}
      </div>
    </section>
  )
}

/** Brings a bot's body into the game or takes it out; its brain goes on running either way. */
function OnlineButton({ bot, outside }: { bot: SquadBot; outside: boolean }) {
  const { _ } = useTranslation()
  return (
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
  )
}

/** A member the game server keeps whose brain has not joined the squad yet: only that it exists, and starting it. */
function KeptCard({ member, full }: { member: SquadIdentity; full: boolean }) {
  const state = processOf(member)
  return (
    <section className="card squad-bot flex flex-col justify-between member" aria-label={member.name}>
      <div className="flex gap-3">
        <PlayerHead name={member.name} scale={5} />
        <div className="fill">
          <h3>{member.name}</h3>
          <span className={`state ${state.tone}`} title={state.hint}>
            {state.text}
          </span>
          {member.job ? <p className="mt-1.5 text-muted text-xs wrap-anywhere">{member.job}</p> : null}
        </div>
      </div>
      <div className="row">
        <ProcessButton member={member} full={full} />
      </div>
    </section>
  )
}

const BLANK = { name: '', job: '', style: '', skin: '' }

/** A new member: the game server keeps it from now on, and starts it at once. */
function NewMember({ full }: { full: boolean }) {
  const { _ } = useTranslation()
  const [v, setV] = useState(BLANK)
  const [busy, setBusy] = useState(false)
  const edit = (patch: Partial<typeof BLANK>) => setV((was) => ({ ...was, ...patch }))
  return (
    <form
      className="card"
      onSubmit={async (ev) => {
        ev.preventDefault()
        setBusy(true)
        const made = await act(() => api('POST', '/squad/start', { create: v }), _('{{name}} is created and starting', { name: v.name.trim() }))
        setBusy(false)
        if (!made) return
        setV(BLANK)
        void refreshSquad()
      }}
    >
      <h2>{_('New member')}</h2>
      <p className="muted">
        {_(
          'A bot of its own in the game, with its own memory and to-do list. It starts with the models, owners, language and limits of the leader, which you can change on its own pages afterwards.',
        )}
      </p>
      <div className="fields">
        <Field label={_('Name')} htmlFor="sq-name" hint={_('Its player name in the game: 1–16 characters, no spaces.')}>
          <input id="sq-name" type="text" maxLength={16} value={v.name} onChange={(ev) => edit({ name: ev.currentTarget.value })} required spellCheck={false} />
        </Field>
        <Field label={_('Skin')} htmlFor="sq-skin" hint={_('The name of a Minecraft account whose skin it wears. Empty: the default skin.')}>
          <input id="sq-skin" type="text" maxLength={16} value={v.skin} onChange={(ev) => edit({ skin: ev.currentTarget.value })} spellCheck={false} />
        </Field>
        <div className="field-wide">
          <Field label={_('Job')} htmlFor="sq-job" hint={_('What it mainly does in the squad, in a sentence or two. It reads this every turn.')}>
            <textarea id="sq-job" maxLength={600} value={v.job} onChange={(ev) => edit({ job: ev.currentTarget.value })} />
          </Field>
        </div>
        <div className="field-wide">
          <Field label={_('Speaking style')} htmlFor="sq-style" hint={_('Who it is and how it talks. Empty: the default style.')}>
            <textarea id="sq-style" maxLength={2000} value={v.style} onChange={(ev) => edit({ style: ev.currentTarget.value })} />
          </Field>
        </div>
      </div>
      <div className="row">
        <button type="submit" className="primary" disabled={busy || full || v.name.trim() === ''}>
          {_('Create and start')}
        </button>
        {full ? <span className="muted">{_('As many members are running as the game server allows at once')}</span> : null}
      </div>
    </form>
  )
}

/** Something to tell the leader: the same as writing to it on its own page. */
function TellLeader({ leader }: { leader: SquadBot }) {
  const { _ } = useTranslation()
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  return (
    <form
      className="card flex gap-2"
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
  const managed = squad.managed
  const full = managed !== undefined && managed.running >= managed.max
  return (
    <section id="page-squad" className="page flex flex-col gap-3.5" aria-label={_('Squad')}>
      <div className="row">
        <h1 className="page-title fill">{_('Squad')}</h1>
        {managed ? <span className="muted">{_('{{running}} of at most {{max}} members running', { running: managed.running, max: managed.max })}</span> : null}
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
      <div className="grid grid-cols-[repeat(auto-fit,minmax(230px,1fr))] gap-3.5">
        {squad.members.map((bot) => (
          <BotCard key={bot.id} bot={bot} squad={squad} />
        ))}
        {unjoined(squad).map((member) => (
          <KeptCard key={member.id} member={member} full={full} />
        ))}
      </div>
      {managed ? <NewMember full={full} /> : null}
      <TellLeader leader={leader} />
    </section>
  )
}
