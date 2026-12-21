'use client'

import { useTranslation } from '@/i18n'
import type { PageProps } from '../types'

export function KnowledgePage(_props: PageProps) {
  const { _ } = useTranslation()
  return <section id="page-knowledge" className="page" aria-label={_('Knowledge')} />
}
