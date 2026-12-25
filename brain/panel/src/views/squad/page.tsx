'use client'

// The Squad page: all of the bots at once, whichever one is shown.
//   Each bot: what it is doing, stopping it, and bringing it into the game or taking it out. A member the game server
//   keeps is started and sent out instead: that starts and ends its brain.
//   A new member, when the game server runs the squad: its name, and what it does, how it speaks and what it wears.
//   A line to the leader: that is who tells the others what to do.

import { type MouseEventHandler, type ReactNode, type SubmitEvent, useState } from 'react'
import { PlayerHead } from '@/components/sprites'
import { Fields, FormCard, useBusy, useFields } from '@/components/form'
import { ActButton, Badge, Empty } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { botHref, botLink } from '@/lib/bot'
import {
  type BotDoing,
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

interface FrameProps {
  name: string
  skin?: ReturnType<typeof skinOf>
  /** To its own "Now" page. */
  link?: { href: string; onClick: MouseEventHandler }
  role: SquadBot['role']
  doing: BotDoing
  job: string | undefined
  children: ReactNode
}

/** A bot's card: its face, what it is doing and its job, with its buttons under them. */
function BotFrame({ name, skin, link, role, doing, job, children }: FrameProps) {
  const { _ } = useTranslation()
  return (
    <section className={`card flex flex-col justify-between ${role}`} aria-label={name}>
      <div className="flex gap-3">
        <PlayerHead name={name} skin={skin} scale={5} />
        <div className="fill">
          <h3 className="flex items-center gap-2 text-[15px]">
            {link ? <a {...link}>{name}</a> : name}
            {role === 'leader' ? <Badge text={_('Leader')} /> : null}
          </h3>
          <span className={`state ${doing.tone}`} title={doing.hint}>
            {doing.text}
          </span>
          {job ? <p className="mt-1.5 text-muted text-xs wrap-anywhere">{job}</p> : null}
        </div>
      </div>
      <div className="row">{children}</div>
    </section>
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
    <BotFrame
      name={bot.name}
      skin={skinOf(bot)}
      link={{ href: botHref(addressOf(bot), '#now'), onClick: botLink(addressOf(bot), '#now') }}
      role={bot.role}
      doing={doing}
      job={member?.job}
    >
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
    </BotFrame>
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
  return (
    <BotFrame name={member.name} role="member" doing={processOf(member)} job={member.job}>
      <ProcessButton member={member} full={full} />
    </BotFrame>
  )
}

const BLANK = { name: '', job: '', style: '', skin: '' }

/** A new member: the game server keeps it from now on, and starts it at once. */
function NewMember({ full }: { full: boolean }) {
  const { _ } = useTranslation()
  const form = useFields(BLANK)
  const [v, , clear] = form
  const [busy, run] = useBusy()
  const create = async (ev: SubmitEvent) => {
    ev.preventDefault()
    const made = await run(() => api('POST', '/squad/start', { create: v }), _('{{name}} is created and starting', { name: v.name.trim() }))
    if (!made) return
    clear()
    void refreshSquad()
  }
  return (
    <FormCard
      title={_('New member')}
      busy={busy || full || v.name.trim() === ''}
      submitLabel={_('Create and start')}
      aside={full ? <span className="muted">{_('As many members are running as the game server allows at once')}</span> : null}
      onSubmit={create}
    >
      <p className="muted">
        {_(
          'A bot of its own in the game, with its own memory and to-do list. It starts with the models, owners, language and limits of the leader, which you can change on its own pages afterwards.',
        )}
      </p>
      <Fields
        form={form}
        ids="sq-"
        fields={[
          {
            name: 'name',
            label: _('Name'),
            hint: _('Its player name in the game: 1–16 characters, no spaces.'),
            maxLength: 16,
            required: true,
            spellCheck: false,
          },
          {
            name: 'skin',
            label: _('Skin'),
            hint: _('The name of a Minecraft account whose skin it wears. Empty: the default skin.'),
            maxLength: 16,
            spellCheck: false,
          },
          {
            control: 'textarea',
            name: 'job',
            label: _('Job'),
            hint: _('What it mainly does in the squad, in a sentence or two. It reads this every turn.'),
            maxLength: 600,
            wide: true,
          },
          {
            control: 'textarea',
            name: 'style',
            label: _('Speaking style'),
            hint: _('Who it is and how it talks. Empty: the default style.'),
            maxLength: 2000,
            wide: true,
          },
        ]}
      />
    </FormCard>
  )
}

/** Something to tell the leader: the same as writing to it on its own page. */
function TellLeader({ leader }: { leader: SquadBot }) {
  const { _ } = useTranslation()
  const [text, setText] = useState('')
  const [busy, run] = useBusy()
  const send = async (ev: SubmitEvent) => {
    ev.preventDefault()
    const said = text.trim()
    if (said && (await run(() => api('POST', '/command', { text: said }, addressOf(leader)), _('Sent to {{name}}', { name: leader.name })))) setText('')
  }
  return (
    <form className="card flex gap-2" onSubmit={(ev) => void send(ev)}>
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
