'use client'

// The Build page: what building uses.
//   Drafts                 buildings it designed by writing programs, still only on the brain's side; publish one to the game when it looks right
//   Schematics             the .schematic files on the game server (needs the game connection): view, upload, delete, materials
//   Images                 pictures you give it for pixel art or as a reference
//   Multiblock structures  how each tier of a multiblock machine is built (the game's hologram projector)
// Drafts and schematics share one viewer: a 3D preview you can drag to turn and the four sketches the brain draws.
// A sub-tab is mounted the first time it is shown and stays (hidden) while another one is shown, as the old page kept them.

import { useEffect, useState } from 'react'
import { SubTabs } from '@/components/ui'
import { N_, useTranslation } from '@/i18n'
import type { PageProps } from '../types'
import { BlueprintsPane } from './blueprints'
import { DraftsPane } from './drafts'
import { ImagesPane } from './images'
import { StructuresPane } from './structures'
import { useViewerState } from './viewer'

const TABS = [
  { id: 'drafts', label: N_('Drafts') },
  { id: 'blueprints', label: N_('Schematics') },
  { id: 'images', label: N_('Images') },
  { id: 'structures', label: N_('Multiblock structures') },
] as const
type TabId = (typeof TABS)[number]['id']

const isTab = (id: string | undefined): id is TabId => TABS.some((tab) => tab.id === id)

/** The sub-tab shown last: #build without one goes back to it. */
let current: TabId = 'drafts'

export function BuildPage({ sub }: PageProps) {
  const { _, t } = useTranslation()
  const tab = isTab(sub) ? sub : current
  useEffect(() => {
    current = tab
  }, [tab])
  // Sub-tabs mount the first time they are shown
  const [visited, setVisited] = useState<ReadonlySet<TabId>>(() => new Set([tab]))
  if (!visited.has(tab)) setVisited(new Set([...visited, tab]))
  const viewer = useViewerState()

  const pane = (id: TabId) => {
    const active = id === tab
    if (id === 'drafts') return <DraftsPane active={active} visit={sub} viewer={viewer} />
    if (id === 'blueprints') return <BlueprintsPane active={active} visit={sub} viewer={viewer} />
    if (id === 'images') return <ImagesPane active={active} visit={sub} />
    return <StructuresPane active={active} visit={sub} />
  }

  return (
    <section id="page-build" className="page" aria-label={_('Build')}>
      <h1 className="page-title">{_('Build')}</h1>
      <SubTabs
        tabs={TABS.map((x) => ({ id: x.id, label: t(x.label) }))}
        current={tab}
        onPick={(id) => {
          location.hash = `#build/${id}`
        }}
      />
      {TABS.map((x) => (
        <div key={x.id} data-tab={x.id} hidden={x.id !== tab}>
          {visited.has(x.id) ? pane(x.id) : null}
        </div>
      ))}
    </section>
  )
}
