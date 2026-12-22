'use client'

// The bots of the squad, as a list in the side bar, the leader first. The one shown has its whole player card in its
// place in the list; each other is a small row, a link that shows that bot (lib/bot.ts) on the same page as now. On a
// narrow screen they are a bar above everything else, all of them links with only the face, the name and the state's
// color, so that they fit.

import type { ReactNode } from 'react'
import { PlayerHead } from '@/components/sprites'
import { useTranslation } from '@/i18n'
import { botHref } from '@/lib/bot'
import { type SquadBot, type SquadView, addressOf, doingOf, isShown, skinOf } from '@/lib/squad'
import type { Route } from './route'

function RosterBot({ bot, hash, card }: { bot: SquadBot; hash: string; card: ReactNode }) {
  const { _ } = useTranslation()
  const doing = doingOf(bot)
  const role = bot.role === 'leader' ? <span className="roster-role">{_('Leader')}</span> : null
  const now = (
    <span className={`state ${doing.tone}`}>
      <span className="roster-doing">{doing.text}</span>
    </span>
  )
  if (card !== null && isShown(bot)) {
    return (
      <li className={`${bot.role} shown`} aria-current="true">
        {card}
        <div className="roster-now" title={doing.hint}>
          {role}
          {now}
        </div>
      </li>
    )
  }
  return (
    <li className={bot.role}>
      <a className="roster-bot" href={botHref(addressOf(bot), hash)} aria-current={isShown(bot) ? 'true' : undefined} title={doing.hint}>
        <span className="roster-head">
          <PlayerHead name={bot.name} skin={skinOf(bot)} scale={card === null ? 4 : 3} />
        </span>
        <span className="roster-text">
          <span className="roster-name">
            <span>{bot.name}</span>
            {role}
          </span>
          {now}
        </span>
      </a>
    </li>
  )
}

export function Roster({ squad, route, card = null }: { squad: SquadView; route: Route; card?: ReactNode }) {
  const { _ } = useTranslation()
  const onSquad = route.page === 'squad'
  // From the squad's own page a bot opens on "Now": the squad page is the same for all of them
  const hash = onSquad ? '#now' : `#${route.sub ? `${route.page}/${route.sub}` : route.page}`
  return (
    <nav className="roster" aria-label={_('The squad')}>
      <a className="roster-squad" href="#squad" aria-current={onSquad ? 'page' : undefined}>
        <span>{_('Squad')}</span>
      </a>
      <ul>
        {squad.members.map((bot) => (
          <RosterBot key={bot.id} bot={bot} hash={hash} card={card} />
        ))}
      </ul>
    </nav>
  )
}
