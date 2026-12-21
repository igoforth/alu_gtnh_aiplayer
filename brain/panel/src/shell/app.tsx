'use client'

// The frame once logged in: the status area and the navigation on the left, the chosen page on the right.

import type { ComponentType } from 'react'
import { useTranslation } from '@/i18n'
import { act, api } from '@/lib/api'
import { usePanel } from '@/lib/data'
import { BuildPage } from '@/views/build/page'
import { ChatPage } from '@/views/chat/page'
import { KnowledgePage } from '@/views/knowledge/page'
import { NowPage } from '@/views/now/page'
import { SettingsPage } from '@/views/settings/page'
import { TodoPage } from '@/views/todo/page'
import type { PageProps } from '@/views/types'
import { PAGES, PAGE_IDS, type PageId, type Route } from './route'
import { SideFoot, SideStatus } from './side'

const VIEWS: Record<PageId, ComponentType<PageProps>> = {
  now: NowPage,
  chat: ChatPage,
  todo: TodoPage,
  knowledge: KnowledgePage,
  build: BuildPage,
  settings: SettingsPage,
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
  return (
    <div id="app" className={`app${s.lostAt !== null ? ' stale' : ''}`} data-env={tone}>
      <aside id="side" className="side" aria-label={_("The AI player's status and navigation")}>
        <div id="side-status" className="side-status" aria-live="polite">
          <SideStatus />
        </div>
        <nav id="nav" className="nav" aria-label={_('Pages')}>
          {PAGE_IDS.map((page) => (
            <button
              key={page}
              type="button"
              data-page={page}
              aria-current={page === route.page ? 'page' : 'false'}
              onClick={() => {
                location.hash = `#${page}`
              }}
            >
              <span className="nav-mark" aria-hidden="true" />
              <span>{t(PAGES[page])}</span>
              <NavCount page={page} />
            </button>
          ))}
        </nav>
        <div className="side-bottom">
          <div id="side-foot">
            <SideFoot />
          </div>
          <button
            id="logout"
            type="button"
            className="quiet small"
            onClick={async () => {
              await act(() => api('POST', '/logout', {}))
              onLogout()
            }}
          >
            {_('Log out')}
          </button>
        </div>
      </aside>
      <main id="main" className="main">
        <View key={route.page} sub={route.sub} />
      </main>
    </div>
  )
}
