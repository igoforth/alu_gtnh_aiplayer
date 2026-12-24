'use client'

// The bots of the squad, as a list in the side bar, the leader first. The one shown has its whole player card in its
// place in the list; each other is a small row, a link that shows that bot (lib/bot.ts) on the same page as now. On a
// narrow screen they are a bar above everything else, all of them links with only the face, the name and the state's
// color, so that they fit.

import type { ReactNode } from 'react'
import { PlayerHead } from '@/components/sprites'
import { useTranslation } from '@/i18n'
import { botHref } from '@/lib/bot'
import { type SquadBot, type SquadIdentity, type SquadView, addressOf, doingOf, identityOf, isShown, processOf, skinOf, unjoined } from '@/lib/squad'
import type { Route } from './route'

function RosterBot({ bot, member, hash, card }: { bot: SquadBot; member: SquadIdentity | undefined; hash: string; card: ReactNode }) {
  const { _ } = useTranslation()
  const doing = member && !bot.running ? processOf(member) : doingOf(bot)
  const role = bot.role === 'leader' ? <span className="roster-role text-2xs font-medium text-faint">{_('Leader')}</span> : null
  const now = (
    <span className={`state ${doing.tone}`}>
      <span className="roster-doing overflow-hidden text-ellipsis">{doing.text}</span>
    </span>
  )
  if (card !== null && isShown(bot)) {
    return (
      <li className={`${bot.role} shown`} aria-current="true">
        {card}
        <div className="flex items-center gap-2 min-w-0 order-1 text-md" title={doing.hint}>
          {role}
          {now}
        </div>
      </li>
    )
  }
  return (
    <li className={bot.role}>
      <a className="roster-bot" href={botHref(addressOf(bot), hash)} aria-current={isShown(bot) ? 'true' : undefined} title={doing.hint}>
        <span className="roster-head flex-none">
          <PlayerHead name={bot.name} skin={skinOf(bot)} scale={card === null ? 4 : 3} />
        </span>
        <span className="flex-1 min-w-0 flex items-center gap-2 narrow:flex-row narrow:items-center narrow:justify-center narrow:gap-1.25 narrow:max-w-full">
          <span className="roster-name flex-none max-w-[60%] flex items-center gap-1.75 font-semibold leading-[1.35] narrow:flex-[0_1_auto] narrow:max-w-none narrow:min-w-0 narrow:text-xs">
            <span>{bot.name}</span>
            {role}
          </span>
          {now}
        </span>
      </a>
    </li>
  )
}

/** A member the game server keeps whose brain has not joined yet: there is no bot to show, so it leads to the Squad page, where it is started. */
function RosterKept({ member, small }: { member: SquadIdentity; small: boolean }) {
  const state = processOf(member)
  return (
    <li className="member kept">
      <a className="roster-bot" href="#squad" title={state.hint}>
        <span className="roster-head flex-none">
          <PlayerHead name={member.name} scale={small ? 4 : 3} />
        </span>
        <span className="flex-1 min-w-0 flex items-center gap-2 narrow:flex-row narrow:items-center narrow:justify-center narrow:gap-1.25 narrow:max-w-full">
          <span className="roster-name flex-none max-w-[60%] flex items-center gap-1.75 font-semibold leading-[1.35] narrow:flex-[0_1_auto] narrow:max-w-none narrow:min-w-0 narrow:text-xs">
            <span>{member.name}</span>
          </span>
          <span className={`state ${state.tone}`}>
            <span className="roster-doing overflow-hidden text-ellipsis">{state.text}</span>
          </span>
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
    <nav
      className="roster narrow:[grid-row:1] narrow:col-span-full narrow:flex narrow:gap-1.5 narrow:min-w-0 narrow:bg-code narrow:border-b narrow:border-b-line-strong narrow:overflow-x-auto narrow:pt-[max(4px,env(safe-area-inset-top))] narrow:pb-1 narrow:pr-[max(8px,env(safe-area-inset-right))] narrow:pl-[max(8px,env(safe-area-inset-left))]"
      aria-label={_('The squad')}
    >
      <a className="roster-squad" href="#squad" aria-current={onSquad ? 'page' : undefined}>
        <span>{_('Squad')}</span>
      </a>
      <ul>
        {squad.members.map((bot) => (
          <RosterBot key={bot.id} bot={bot} member={identityOf(squad, bot)} hash={hash} card={card} />
        ))}
        {unjoined(squad).map((member) => (
          <RosterKept key={member.id} member={member} small={card === null} />
        ))}
      </ul>
    </nav>
  )
}
