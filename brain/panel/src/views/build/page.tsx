'use client'

import { useTranslation } from '@/i18n'
import type { PageProps } from '../types'

export function BuildPage(_props: PageProps) {
  const { _ } = useTranslation()
  return <section id="page-build" className="page" aria-label={_('Build')} />
}
