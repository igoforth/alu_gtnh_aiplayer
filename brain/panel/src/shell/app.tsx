'use client'

// The frame once logged in: the status area and the navigation on the left, the chosen page on the right. A bot that
// leads a squad has all of its bots in the status area.
// On a narrow screen: a one-line status on top (its sheet has the rest) with the squad's bots in a bar above it, the
// page, and the navigation at the bottom.

import { type ComponentType, useCallback, useState } from 'react'
import { useTranslation } from '@/i18n'
import { act, api } from '@/lib/api'
import { usePanel } from '@/lib/data'
import { useKeyboardRoom, useNarrow } from '@/lib/narrow'
import { useSquad } from '@/lib/squad'
import { BuildPage } from '@/views/build/page'
import { ChatPage } from '@/views/chat/page'
import { KnowledgePage } from '@/views/knowledge/page'
import { NowPage } from '@/views/now/page'
import { SettingsPage } from '@/views/settings/page'
import { SquadPage } from '@/views/squad/page'
import { TodoPage } from '@/views/todo/page'
import type { PageProps } from '@/views/types'
import { StatusBar, useDismiss } from './bar'
import { PageIcon } from './icons'
import { Roster } from './roster'
import { BOT_PAGES, PAGES, type PageId, type Route } from './route'
import { SideFoot, SideStatus } from './side'

const VIEWS: Record<PageId, ComponentType<PageProps>> = {
  now: NowPage,
  chat: ChatPage,
  todo: TodoPage,
  knowledge: KnowledgePage,
  build: BuildPage,
  settings: SettingsPage,
  squad: SquadPage,
}

/** The counts beside "Todo" (unfinished items) and "Knowledge" (unread feedback). */
function NavCount({ page }: { page: PageId }) {
  const { _ } = useTranslation()
  const s = usePanel()
  if (page === 'todo') {
    const todo = s.todo?.counts
    const left = todo ? (todo.open ?? 0) + (todo.waiting ?? 0) : 0
    return (
      <span
        id="nav-todo-count"
        className="count soft"
        hidden={!(left > 0)}
        title={
          todo
            ? _('Unfinished on the todo list: {{open}} not started, {{waiting}} waiting on someone', { open: todo.open ?? 0, waiting: todo.waiting ?? 0 })
            : _('Unfinished items on the todo list (not started, or waiting on someone)')
        }
      >
        {left > 0 ? String(left) : ''}
      </span>
    )
  }
  if (page === 'knowledge') {
    const unread = s.overview?.feedback?.unread ?? 0
    return (
      <span id="nav-feedback-count" className="count" title={_('Unread entries in the feedback book')} hidden={!(unread > 0)}>
        {unread > 0 ? String(unread) : ''}
      </span>
    )
  }
  return null
}

export function App({ route, tone, onLogout }: { route: Route; tone: string; onLogout: () => void }) {
  const { _, t } = useTranslation()
  const s = usePanel()
  const View = VIEWS[route.page]
  const narrow = useNarrow()
  useKeyboardRoom(narrow)
  const [open, setOpen] = useState(false)
  const close = useCallback(() => setOpen(false), [])
  const squad = useSquad()
  const side = useDismiss(narrow && open, close)
  const bottom = (
    <div className="mt-auto flex flex-col gap-1 pt-2 border-t border-t-line narrow:flex-row narrow:items-center narrow:justify-between narrow:mt-0">
      <div id="side-foot">
        <SideFoot />
      </div>
      <button
        id="logout"
        type="button"
        className="quiet small self-start pl-0"
        onClick={async () => {
          await act(() => api('POST', '/logout', {}))
          onLogout()
        }}
      >
        {_('Log out')}
      </button>
    </div>
  )
  return (
    <div
      id="app"
      className={`app grid grid-cols-[var(--side)_minmax(0,1fr)] h-screen narrow:grid-cols-[minmax(0,1fr)] narrow:h-[var(--visible-height,100dvh)] ${squad ? 'with-squad narrow:grid-rows-[auto_auto_minmax(0,1fr)_auto]' : 'narrow:grid-rows-[auto_minmax(0,1fr)_auto]'}${s.lostAt !== null ? ' stale' : ''}`}
      data-env={tone}
    >
      {squad && narrow ? <Roster squad={squad} route={route} /> : null}
      <aside
        id="side"
        ref={side}
        className={`side flex flex-col gap-3 pt-3.5 pb-2.5 px-3 bg-panel border-r border-r-line overflow-y-auto min-h-0 in-[.app[data-env=prod]]:[box-shadow:inset_3px_0_0_#e5484d] narrow:contents ${narrow && open ? 'open' : ''}`}
        aria-label={_("The AI player's status and navigation")}
      >
        {narrow ? <StatusBar open={open} onToggle={() => setOpen(!open)} /> : null}
        <div
          id="side-status"
          className="side-status flex flex-col gap-2.5 narrow:row-start-2 narrow:in-[.with-squad]:row-start-3 narrow:[grid-column:1] narrow:self-start narrow:z-20 narrow:max-h-full narrow:overflow-y-auto narrow:[overscroll-behavior:contain] narrow:p-3 narrow:bg-panel narrow:border-b narrow:border-b-line-strong narrow:[box-shadow:0_18px_40px_rgb(0_0_0_/_0.55)]"
          aria-live="polite"
          hidden={narrow && !open}
        >
          {narrow && !open ? null : <SideStatus sheet={narrow} route={route} />}
          {narrow && open ? bottom : null}
        </div>
        <nav
          id="nav"
          className={`nav flex flex-col gap-px border-t border-t-line pt-2.5 narrow:flex-row narrow:gap-0 narrow:bg-panel narrow:p-[0_env(safe-area-inset-right)_env(safe-area-inset-bottom)_env(safe-area-inset-left)] narrow:in-[:root[data-keyboard]]:hidden ${squad ? 'narrow:row-4' : 'narrow:row-3'}`}
          aria-label={_('Pages')}
        >
          {BOT_PAGES.map((page) => (
            <button
              key={page}
              type="button"
              className="flex items-center gap-2.25 border-0 bg-transparent text-left py-1.75 px-2 rounded-md text-muted text-base hover:bg-raised hover:text-text aria-[current=page]:bg-raised aria-[current=page]:text-text aria-[current=page]:font-semibold narrow:flex-[1_1_0] narrow:relative narrow:flex-col narrow:justify-center narrow:min-w-0 narrow:min-h-13.5 narrow:py-0 narrow:px-0.5 narrow:gap-0.5 narrow:rounded-none narrow:text-[11px] narrow:leading-[1.2] narrow:not-hover:aria-[current=page]:bg-transparent narrow:not-hover:aria-[current=page]:text-accent max-[359px]:px-0 max-[359px]:text-[9.5px] max-[359px]:tracking-[-0.02em]"
              data-page={page}
              aria-current={page === route.page ? 'page' : 'false'}
              onClick={() => {
                close()
                location.hash = `#${page}`
              }}
            >
              <span className="w-0.75 h-3.5 rounded-[2px] bg-transparent in-[.nav_button[aria-current=page]]:bg-accent narrow:hidden" aria-hidden="true" />
              {narrow ? <PageIcon page={page} /> : null}
              <span className="narrow:truncate narrow:max-w-full">{t(PAGES[page])}</span>
              <NavCount page={page} />
            </button>
          ))}
        </nav>
        {narrow ? null : bottom}
      </aside>
      <main
        id="main"
        className={`main min-w-0 min-h-0 overflow-y-auto narrow:col-1 narrow:flex narrow:flex-col narrow:p-[0_env(safe-area-inset-right)_0_env(safe-area-inset-left)] ${squad ? 'narrow:row-3' : 'narrow:row-2'}`}
      >
        <View key={route.page} sub={route.sub} />
      </main>
    </div>
  )
}
