'use client'

// Small pieces the Knowledge page's panes share.

import { useEffect } from 'react'
import { useTranslation } from '@/i18n'

/** What a pane shows the first time it is opened, until its data comes. */
export function Loading() {
  const { _ } = useTranslation()
  return <p className="muted loading">{_('Loading…')}</p>
}

/** Loads a pane's data each time it is visited (`visit` changes with the address). */
export function useVisit(load: () => Promise<void>, visit: number): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: every visit to the tab loads it again, as entering the page did
  useEffect(() => {
    void load()
  }, [visit])
}
