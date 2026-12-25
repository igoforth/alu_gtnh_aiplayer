'use client'

// The bots of the squad, as a list in the side bar, the leader first. The one shown has its whole player card in its
// place in the list; each other is a small row, a link that shows that bot (lib/bot.ts) on the same page as now. On a
// narrow screen they are a bar above everything else, all of them links with only the face, the name and the state's
// color, so that they fit.

import type { MouseEventHandler, ReactNode } from 'react'
import { PlayerHead } from '@/components/sprites'
import { useTranslation } from '@/i18n'
import { botHref, botLink } from '@/lib/bot'
import {
  type BotDoing,
  type SquadBot,
  type SquadIdentity,
  type SquadView,
  addressOf,
  doingOf,
  identityOf,
  isShown,
  processOf,
  skinOf,
  unjoined,
} from '@/lib/squad'
import type { Route } from './route'

/** A bot's row: a link with its face, its name, what it is and what it is doing. */
function RosterRow({ name, skin, small, doing, role, className, ...link }: RowProps) {
  return (
    <li className={className}>
      <a
        className="flex items-center gap-2.5 py-1.5 px-2 rounded-md hover:bg-raised aria-[current]:bg-accent-bg narrow:flex-col narrow:gap-0.5 narrow:pt-1.25 narrow:px-0.5 narrow:pb-1 narrow:in-[.member]:[box-shadow:inset_0_-2px_0_var(--line-strong)]"
        title={doing.hint}
        {...link}
      >
        <span className="flex-none [&_canvas]:block">
          <PlayerHead name={name} skin={skin} scale={small ? 4 : 3} />
        </span>
        <span className="flex-1 min-w-0 flex items-center gap-2 narrow:flex-row narrow:items-center narrow:justify-center narrow:gap-1.25 narrow:max-w-full">
          <span className="flex-none max-w-[60%] flex items-center gap-1.75 font-semibold leading-[1.35] narrow:flex-[0_1_auto] narrow:max-w-none narrow:min-w-0 narrow:text-xs">
            <span className="overflow-hidden text-ellipsis">{name}</span>
            {role}
          </span>
          <Doing doing={doing} />
        </span>
      </a>
    </li>
  )
}

interface RowProps {
  name: string
  skin?: ReturnType<typeof skinOf>
  small: boolean
  doing: BotDoing
  role?: ReactNode
  className: string
  href: string
  onClick?: MouseEventHandler
  'aria-current'?: 'true' | undefined
}

// Still read out on a narrow screen: what is hidden there is only out of sight
const OUT_OF_SIGHT = 'narrow:absolute narrow:w-px narrow:h-px narrow:overflow-hidden narrow:[clip-path:inset(50%)]'

const Doing = ({ doing }: { doing: BotDoing }) => (
  <span className={`state min-w-0 narrow:-order-1 ${doing.tone}`}>
    <span className={`overflow-hidden text-ellipsis ${OUT_OF_SIGHT}`}>{doing.text}</span>
  </span>
)

function RosterBot({ bot, member, hash, card }: { bot: SquadBot; member: SquadIdentity | undefined; hash: string; card: ReactNode }) {
  const { _ } = useTranslation()
  const doing = member && !bot.running ? processOf(member) : doingOf(bot)
  const role = bot.role === 'leader' ? <span className={`text-2xs font-medium text-faint ${OUT_OF_SIGHT}`}>{_('Leader')}</span> : null
  if (card !== null && isShown(bot)) {
    return (
      <li className={`${bot.role} shown flex flex-col gap-2 py-2.5 px-2 bg-raised [box-shadow:inset_3px_0_0_var(--accent)]`} aria-current="true">
        {card}
        <div className="flex items-center gap-2 min-w-0 order-1 text-md" title={doing.hint}>
          {role}
          <Doing doing={doing} />
        </div>
      </li>
    )
  }
  return (
    <RosterRow
      name={bot.name}
      skin={skinOf(bot)}
      small={card === null}
      doing={doing}
      role={role}
      className={bot.role}
      href={botHref(addressOf(bot), hash)}
      onClick={botLink(addressOf(bot), hash)}
      aria-current={isShown(bot) ? 'true' : undefined}
    />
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
      <a
        className="flex items-baseline justify-between gap-2 py-1.25 px-2 rounded-md font-[650] leading-[1.4] whitespace-nowrap hover:bg-raised aria-[current]:bg-accent-bg narrow:flex-col narrow:items-start narrow:justify-center narrow:gap-0 narrow:py-1 narrow:px-1.5 narrow:text-md"
        href="#squad"
        aria-current={onSquad ? 'page' : undefined}
      >
        <span>{_('Squad')}</span>
      </a>
      <ul className="flex flex-col min-w-0 m-0 p-0 list-none narrow:flex-1 narrow:flex-row narrow:gap-1">
        {squad.members.map((bot) => (
          <RosterBot key={bot.id} bot={bot} member={identityOf(squad, bot)} hash={hash} card={card} />
        ))}
        {/* A member the game server keeps whose brain has not joined yet: there is no bot to show, so it leads to the Squad page, where it is started */}
        {unjoined(squad).map((member) => (
          <RosterRow key={member.id} className="member kept" name={member.name} small={card === null} doing={processOf(member)} href="#squad" />
        ))}
      </ul>
    </nav>
  )
}
