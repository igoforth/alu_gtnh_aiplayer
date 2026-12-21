'use client'

import { useTranslation } from '@/i18n'
import type { PageProps } from '../types'

export function TodoPage(_props: PageProps) {
  const { _ } = useTranslation()
  return <section id="page-todo" className="page page-todo" aria-label={_('Todo')} />
}
