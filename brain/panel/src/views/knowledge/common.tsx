'use client'

// Small pieces the Knowledge page's panes share.

import { useEffect } from 'react'
import { useTranslation } from '@/i18n'
import { usePanel, worldLabel } from '@/lib/data'

/** What a pane shows the first time it is opened, until its data comes. */
export function Loading() {
  const { _ } = useTranslation()
  return <p className="muted loading">{_('Loading…')}</p>
}

/** Under a store kept per world (memory, base methods, the todo list): which world's this is. Nothing when the game's mod does not report its world. */
export function WorldNote() {
  const { _ } = useTranslation()
  const world = worldLabel(usePanel().status)
  if (world === null) return null
  return <p className="hint">{_('Kept for this world, {{world}}. Another world the server loads has its own.', { world })}</p>
}

/** Loads a pane's data each time it is visited (`visit` changes with the address). */
export function useVisit(load: () => Promise<void>, visit: number): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: every visit to the tab loads it again, as entering the page did
  useEffect(() => {
    void load()
  }, [visit])
}
