'use client'

// The bots of the squad, in a bar above everything else: the leader first, then its members, each with its face and what
// it is doing. Each is a link that shows that bot (lib/bot.ts), on the same page as now. On a narrow screen only the
// faces, the names and the state's color are left, so that all of them fit.

import { PlayerHead } from '@/components/sprites'
import { useTranslation } from '@/i18n'
import { botHref } from '@/lib/bot'
import { type SquadBot, type SquadView, addressOf, doingOf, isShown, jobsOf, skinOf } from '@/lib/squad'
import type { Route } from './route'

function RosterBot({ bot, squad, hash }: { bot: SquadBot; squad: SquadView; hash: string }) {
  const { _ } = useTranslation()
  const doing = doingOf(bot)
  const jobs = jobsOf(squad, bot)
  const asking = jobs.some((j) => j.waiting)
  return (
    <li className={bot.role}>
      <a className="roster-bot" href={botHref(addressOf(bot), hash)} aria-current={isShown(bot) ? 'true' : undefined} title={doing.hint}>
        <span className="roster-head">
          <PlayerHead name={bot.name} skin={skinOf(bot)} scale={4} />
          {asking ? (
            <span className="roster-ask" aria-hidden="true">
              ?
            </span>
          ) : null}
        </span>
        <span className="roster-text">
          <span className="roster-name">
            <span>{bot.name}</span>
            {bot.role === 'leader' ? <span className="roster-role">{_('Leader')}</span> : null}
            {asking ? <span className="badge warn">{_('Has a question')}</span> : null}
          </span>
          <span className={`state ${doing.tone}`}>
            <span className="roster-doing">{jobs.length > 0 ? _('{{doing}} · {{job}}', { doing: doing.text, job: jobs[0]?.codename ?? '' }) : doing.text}</span>
          </span>
        </span>
      </a>
    </li>
  )
}

export function Roster({ squad, route }: { squad: SquadView; route: Route }) {
  const { _ } = useTranslation()
  const onSquad = route.page === 'squad'
  // From the squad's own page a bot opens on "Now": the squad page is the same for all of them
  const hash = onSquad ? '#now' : `#${route.sub ? `${route.page}/${route.sub}` : route.page}`
  const open = squad.jobs.length
  return (
    <nav className="roster" aria-label={_('The squad')}>
      <a className="roster-squad" href="#squad" aria-current={onSquad ? 'page' : undefined}>
        <span>{_('Squad')}</span>
        <span className="muted">{open === 0 ? _('No open jobs') : open === 1 ? _('1 open job') : _('{{n}} open jobs', { n: open })}</span>
      </a>
      <ul>
        {squad.members.map((bot) => (
          <RosterBot key={bot.id} bot={bot} squad={squad} hash={hash} />
        ))}
      </ul>
    </nav>
  )
}
