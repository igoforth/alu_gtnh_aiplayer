'use client'

// Small pieces the Knowledge page's panes share.

import { useTranslation } from '@/i18n'
import { ApiError } from '@/lib/api'

/** A 401: the shell is showing the login, so the pane says nothing about it. */
export const sessionLost = (e: unknown): boolean => e instanceof ApiError && e.status === 401

export const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e))

/** What a pane shows the first time it is opened, until its data comes. */
export function Loading() {
  const { _ } = useTranslation()
  return <p className="muted loading">{_('Loading…')}</p>
}
