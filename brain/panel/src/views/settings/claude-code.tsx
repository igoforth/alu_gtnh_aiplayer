'use client'

// Settings → Models, on a provider of the Claude Code kind: the sign-in of Claude Code on the machine the brain runs
// on, with a Claude subscription. The brain starts Claude Code's own sign-in, which gives a page to open; that page
// ends on a code, which the owner pastes here and Claude Code takes. Claude Code keeps the login; no token ever comes
// to this page.

import { useEffect } from 'react'
import { ActButton, Kv, LINK } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { createStore } from '@/lib/store'
import { toast } from '@/lib/toast'
import { CodeSignIn } from './code-sign-in'
import { useBusy } from './forms'
import type { ClaudeCodeStatus } from './types'

/** The account as the brain last gave it: Claude Code's, so every provider card of this kind shows the same. */
export const claudeCodeStore = createStore<ClaudeCodeStatus | null>(null)

export async function loadClaudeCode(): Promise<void> {
  try {
    claudeCodeStore.set(await api<ClaudeCodeStatus>('GET', '/claude-code'))
  } catch {
    /* shown as still loading; the next visit asks again */
  }
}

/** The account box on a Claude Code provider's card. */
export function ClaudeCodeAccountBox({ shown = true }: { shown?: boolean }) {
  const { _ } = useTranslation()
  const status = claudeCodeStore.use()
  const [busy, run] = useBusy()
  useEffect(() => {
    if (shown) void loadClaudeCode()
  }, [shown])
  if (!status) return <p className="muted loading">{_('Loading…')}</p>

  const take = (next: ClaudeCodeStatus | undefined) => {
    if (next) claudeCodeStore.set(next)
  }
  const start = () => void run(() => api<ClaudeCodeStatus>('POST', '/claude-code/login', {})).then(take)
  const signOut = (
    <ActButton
      className="small danger"
      run={() =>
        confirm(
          _(
            'Sign out of Claude Code? This signs it out on the machine the brain runs on, and every bot of this server stops being able to call models of this kind until you sign in again.',
          ),
        )
          ? api<ClaudeCodeStatus & { signedOut: boolean }>('POST', '/claude-code/logout', {})
          : undefined
      }
      after={(next) => {
        take(next)
        if (next && !next.signedOut) toast(_('Claude Code did not sign out.'), true)
      }}
    >
      {_('Sign out')}
    </ActButton>
  )
  if (status.login && status.login.state !== 'failed') {
    return (
      <CodeSignIn
        login={status.login}
        route="/claude-code"
        take={take}
        open={_('{{link}} in your browser, sign in with the account that has the Claude subscription, and approve.', { link: LINK })}
        page={_('Open the Claude sign-in page')}
        paste={_('The page then shows an authorization code. Copy it and paste it here:')}
        hint={_('The code is only good for this attempt. It goes to Claude Code on the machine the brain runs on, which keeps the login.')}
      />
    )
  }
  if (status.signedIn && status.onPlan) {
    const who = status.email
      ? _('Signed in as {{email}}', { email: status.email })
      : status.method === 'oauth_token'
        ? _('Signed in with a token set for the server (CLAUDE_CODE_OAUTH_TOKEN)')
        : _('Signed in')
    return (
      <div className="stack">
        <Kv
          pairs={[
            [_('Sign-in'), <span key="v">{who}</span>],
            ...(status.plan ? [[_('Plan'), <span key="v">{status.plan}</span>] as [string, React.ReactNode]] : []),
          ]}
        />
        {status.method === 'oauth_token' ? null : <div className="row">{signOut}</div>}
      </div>
    )
  }
  return (
    <div className="stack">
      {status.login?.state === 'failed' ? (
        <div className="notice warn" role="alert">
          <p>{_('The sign-in failed: {{detail}}', { detail: status.login.error ?? '' })}</p>
        </div>
      ) : null}
      {status.signedIn ? (
        <p className="warn">
          {_(
            'Claude Code is signed in in another way ({{method}}), which does not draw on a Claude subscription. This kind uses only a subscription: sign in with it.',
            { method: status.method },
          )}
        </p>
      ) : null}
      <p className="hint">
        {status.installed
          ? _(
              'Requests count against the limits of your own Claude subscription. What the bot thinks with is sent to Anthropic: its instructions, memory and manuals, what players say in chat, and what it sees and does in the game.',
            )
          : _('Claude Code is not on the machine the brain runs on yet. Signing in downloads it first (about 160 MB), which takes a few minutes.')}
      </p>
      <div className="row">
        <button type="button" className="primary" disabled={busy} onClick={start}>
          {_('Sign in with Claude')}
        </button>
        {status.signedIn ? signOut : null}
      </div>
    </div>
  )
}
