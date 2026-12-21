'use client'

// "Knowledge": what it remembers, what it follows, and what it wants to tell you.
//   Memory        the notes it keeps (key → a paragraph), shown to it every turn; you can edit them directly (memory.tsx)
//   Base methods  how this base makes things: what you taught it and what it decided itself (methods.tsx)
//   Production    the production analyses it calculated (production.tsx)
//   Manuals       instructions it opens only before a kind of work: the defaults ship with the program; you can edit
//                 them and write new ones, and it writes some itself (manuals.tsx)
//   Guide         the in-game guide bundled with the modpack, read-only (guide.tsx)
//   Feedback book problems it noted down by itself while working; mark them seen and handled (feedback.tsx)

import { type ReactNode, useEffect, useLayoutEffect, useState, useSyncExternalStore } from 'react'
import { SubTabs } from '@/components/ui'
import { N_, useTranslation } from '@/i18n'
import { panelStore } from '@/lib/data'
import type { PageProps } from '../types'
import { FeedbackPane, feedbackUnread } from './feedback'
import { GuidePane } from './guide'
import { ManualsPane } from './manuals'
import { MemoryPane } from './memory'
import { MethodsPane } from './methods'
import { ProductionPane } from './production'

const TABS = [
  { id: 'memory', label: N_('Memory') },
  { id: 'methods', label: N_('Base methods') },
  { id: 'production', label: N_('Production planning') },
  { id: 'manuals', label: N_('Manuals') },
  { id: 'guide', label: N_('Guide') },
  { id: 'feedback', label: N_('Feedback book') },
] as const
type TabId = (typeof TABS)[number]['id']
const isTab = (id: string | undefined): id is TabId => TABS.some((tab) => tab.id === id)

/** The sub-tab shown last: coming back to "Knowledge" without one in the address lands on it. */
let lastTab: TabId = 'memory'

interface Entry {
  sub: string | undefined
  tab: TabId
  /** What the address gives after the sub-tab's colon: #knowledge/guide:<a guide page>, #knowledge/production:<an analysis>. */
  arg: string | undefined
  /** Bumped each time the address changes: a pane loads again on every visit, as it did when the page was entered. */
  visit: number
}

/** Which sub-tab an address opens. */
function enter(sub: string | undefined, visit: number): Entry {
  const colon = sub?.indexOf(':') ?? -1
  const named = sub !== undefined && colon >= 0 ? sub.slice(0, colon) : sub
  let arg: string | undefined
  try {
    arg = sub !== undefined && colon >= 0 ? decodeURIComponent(sub.slice(colon + 1)) : undefined
  } catch {
    arg = undefined
  }
  // The number beside "Knowledge" in the navigation counts unseen feedback: when there is some, "Knowledge" opens the feedback book
  const unread = panelStore.get().overview?.feedback?.unread ?? 0
  const tab = isTab(named) ? named : unread > 0 ? 'feedback' : lastTab
  return { sub, tab, arg, visit }
}

/** The overview alone, so this page re-renders with it (every four seconds), not with every status poll. */
const useOverview = () =>
  useSyncExternalStore(
    panelStore.subscribe,
    () => panelStore.get().overview,
    () => null,
  )

export function KnowledgePage({ sub }: PageProps) {
  const { _, t } = useTranslation()
  const [entry, setEntry] = useState(() => enter(sub, 0))
  if (entry.sub !== sub) setEntry(enter(sub, entry.visit + 1))
  useEffect(() => {
    lastTab = entry.tab
  }, [entry.tab])

  // The count beside "Feedback book": the overview's on every poll, the feedback book's own when it loads
  const overview = useOverview()
  useLayoutEffect(() => {
    feedbackUnread.set(overview?.feedback?.unread ?? 0)
  }, [overview])
  const unread = feedbackUnread.use()

  const panes: Record<TabId, () => ReactNode> = {
    memory: () => <MemoryPane visit={entry.visit} />,
    methods: () => <MethodsPane visit={entry.visit} />,
    production: () => <ProductionPane visit={entry.visit} selectedId={entry.arg} />,
    manuals: () => <ManualsPane visit={entry.visit} />,
    guide: () => <GuidePane visit={entry.visit} arg={entry.arg} />,
    feedback: () => <FeedbackPane visit={entry.visit} />,
  }

  return (
    <section id="page-knowledge" className="page" aria-label={_('Knowledge')}>
      <h1 className="page-title">{_('Knowledge')}</h1>
      <SubTabs
        tabs={TABS.map((tab) => ({
          id: tab.id,
          // The unseen count carries its own title, so it goes in the label rather than SubTabs' plain count
          label:
            tab.id === 'feedback' && unread > 0 ? (
              <>
                {t(tab.label)}
                <span className="count" title={_('Entries not seen yet')}>
                  {String(unread)}
                </span>
              </>
            ) : (
              t(tab.label)
            ),
        }))}
        current={entry.tab}
        onPick={(id) => {
          location.hash = `#knowledge/${id}`
        }}
      />
      {TABS.map((tab) => (
        <div key={tab.id} data-tab={tab.id} hidden={tab.id !== entry.tab}>
          {tab.id === entry.tab ? panes[tab.id]() : null}
        </div>
      ))}
    </section>
  )
}
