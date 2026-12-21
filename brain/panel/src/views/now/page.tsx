'use client'

import { useTranslation } from '@/i18n'
import type { PageProps } from '../types'

export function NowPage(_props: PageProps) {
  const { _ } = useTranslation()
  return <section id="page-now" className="page page-now" aria-label={_('Now')} />
}
