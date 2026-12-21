'use client'

import { useTranslation } from '@/i18n'
import type { PageProps } from '../types'

export function SettingsPage(_props: PageProps) {
  const { _ } = useTranslation()
  return <section id="page-settings" className="page" aria-label={_('Settings')} />
}
