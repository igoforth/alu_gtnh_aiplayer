'use client'

// The steps of a sign-in that a command-line program on the brain's machine runs (Claude Code, the Antigravity CLI):
// the program gives a page to open, that page ends on a code, and the owner pastes the code here for the program.

import { useState } from 'react'
import { ActButton, withLink } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { useBusy } from './forms'
import type { CliLogin } from './types'

export function External({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

/**
 * `route`: the account's API route, whose login/complete and login/cancel answer with the account's new status.
 * `open` is the first step's sentence with LINK where `page`, the link's words, goes.
 */
export function CodeSignIn<Status>({
  login,
  route,
  take,
  open,
  page,
  paste,
  hint,
}: {
  login: CliLogin
  route: string
  take: (next: Status) => void
  open: string
  page: string
  paste: string
  hint: string
}) {
  const { _ } = useTranslation()
  const [pasted, setPasted] = useState('')
  const [busy, run] = useBusy()
  if (login.state === 'finishing') return <p className="muted">{_('Finishing the sign-in…')}</p>
  const finish = async () => {
    const next = await run(() => api<Status>('POST', `${route}/login/complete`, { code: pasted }))
    if (next) {
      setPasted('')
      take(next)
    }
  }
  return (
    <div className="stack">
      <ol>
        <li>{withLink(open, <External href={login.url ?? ''}>{page}</External>)}</li>
        <li>
          {paste}
          <div className="row">
            <input
              className="fill mono"
              type="text"
              autoComplete="off"
              spellCheck={false}
              aria-label={_('The authorization code')}
              value={pasted}
              onChange={(ev) => setPasted(ev.currentTarget.value)}
            />
            <button type="button" className="primary" disabled={busy || pasted.trim() === ''} onClick={() => void finish()}>
              {_('Finish sign-in')}
            </button>
          </div>
        </li>
      </ol>
      <p className="hint">{hint}</p>
      <div className="row">
        <ActButton run={() => api<Status>('POST', `${route}/login/cancel`, {})} after={(next) => next && take(next)}>
          {_('Cancel')}
        </ActButton>
      </div>
    </div>
  )
}
