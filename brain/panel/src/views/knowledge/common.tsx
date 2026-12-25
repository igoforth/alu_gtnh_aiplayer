'use client'

// Small pieces the Knowledge page's panes share.

import { useTranslation } from '@/i18n'
import { ApiError } from '@/lib/api'
import { usePanel, worldLabel } from '@/lib/data'

/** A 401: the shell is showing the login, so the pane says nothing about it. */
export const sessionLost = (e: unknown): boolean => e instanceof ApiError && e.status === 401

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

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
