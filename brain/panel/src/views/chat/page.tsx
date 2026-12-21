'use client'

import { useTranslation } from '@/i18n'
import type { PageProps } from '../types'

export function ChatPage(_props: PageProps) {
  const { _ } = useTranslation()
  return <section id="page-chat" className="page page-chat" aria-label={_('Chat')} />
}
