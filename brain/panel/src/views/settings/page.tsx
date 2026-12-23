'use client'

// The Settings page: a place visited now and then. Its tabs:
//   models     which model each line uses; the providers (API type, address, key) and the models under them
//   player     this world (name, rules); this server (time zone); it in the game; automatic presence; name, aliases,
//              owners, when it answers; the languages; the persona prompt
//   limits     steps per turn, daily tokens, history compaction, memory, tool results, routine time limits
//   game       the bridge's port and token file
//   panel      the panel password
//   records    the conversation history it remembers (compact, clear), today's usage, reminders
// A tab is drawn the first time it is shown and stays (hidden) while another is, so what it holds survives a switch.

import { useEffect, useState } from 'react'
import { SubTabs } from '@/components/ui'
import { N_, useTranslation } from '@/i18n'
import type { PageProps } from '../types'
import { GameTab } from './game'
import { LimitsTab } from './limits'
import { ModelsTab } from './models'
import { PasswordTab } from './password'
import { PlayerTab } from './player'
import { RecordsTab } from './records'

const TABS = [
  { id: 'models', label: N_('Models') },
  { id: 'player', label: N_('Player') },
  { id: 'limits', label: N_('Limits') },
  { id: 'game', label: N_('Game connection') },
  { id: 'panel', label: N_('Panel password') },
  { id: 'records', label: N_('History and reminders') },
] as const
type TabId = (typeof TABS)[number]['id']

const isTab = (id: string | undefined): id is TabId => TABS.some((tab) => tab.id === id)

/** The tab shown last: #settings without a tab opens it again. */
let lastTab: TabId = 'models'

function TabBody({ id, shown }: { id: TabId; shown: boolean }) {
  switch (id) {
    case 'models':
      return <ModelsTab shown={shown} />
    case 'player':
      return <PlayerTab shown={shown} />
    case 'limits':
      return <LimitsTab shown={shown} />
    case 'game':
      return <GameTab shown={shown} />
    case 'panel':
      return <PasswordTab />
    case 'records':
      return <RecordsTab />
  }
}

export function SettingsPage({ sub }: PageProps) {
  const { _, t } = useTranslation()
  const current = isTab(sub) ? sub : lastTab
  useEffect(() => {
    lastTab = current
  }, [current])
  // The tabs shown so far on this visit (updated while rendering: the tab asked for is drawn in the same pass)
  const [drawn, setDrawn] = useState<ReadonlySet<TabId>>(() => new Set([current]))
  if (!drawn.has(current)) setDrawn(new Set([...drawn, current]))
  return (
    <section id="page-settings" className="page" aria-label={_('Settings')}>
      <h1 className="page-title">{_('Settings')}</h1>
      <SubTabs
        tabs={TABS.map((tab) => ({ id: tab.id, label: t(tab.label) }))}
        current={current}
        onPick={(id) => {
          location.hash = `#settings/${id}`
        }}
      />
      {TABS.map((tab) => (
        <div key={tab.id} data-tab={tab.id} hidden={tab.id !== current}>
          {drawn.has(tab.id) ? <TabBody id={tab.id} shown={tab.id === current} /> : null}
        </div>
      ))}
    </section>
  )
}
