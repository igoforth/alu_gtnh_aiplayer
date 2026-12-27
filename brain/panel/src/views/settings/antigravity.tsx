'use client'

// Settings → Models, on a provider of the Antigravity kind: the sign-in of Google's Antigravity CLI on the machine the
// brain runs on. The brain starts the CLI's own sign-in, which gives a page to open; Google's page ends on a code,
// which the owner pastes here and the CLI takes. The CLI keeps the login; no token ever comes to this page.

import { useEffect, useState } from 'react'
import { ActButton, Kv, LINK, withLink } from '@/components/ui'
import { useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { createStore } from '@/lib/store'
import { toast } from '@/lib/toast'
import { useBusy } from './forms'
import type { AntigravityLimit, AntigravityLogin, AntigravityStatus } from './types'

const TERMS_URL = 'https://antigravity.google/terms'
const INSTALL_URL = 'https://antigravity.google/docs/getting-started?tab=cli'

/** The account as the brain last gave it: the CLI's, so every provider card of this kind shows the same. */
export const antigravityStore = createStore<AntigravityStatus | null>(null)

export async function loadAntigravity(): Promise<void> {
  try {
    antigravityStore.set(await api<AntigravityStatus>('GET', '/antigravity'))
  } catch {
    /* shown as still loading; the next visit asks again */
  }
}

function External({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

/** What the owner should know before signing in. */
function Notice() {
  const { _ } = useTranslation()
  return (
    <div className="notice">
      <p>
        <strong>{_('Before you use your Google AI plan here')}</strong>
      </p>
      <ul>
        <li>
          {_(
            'What is sent to Google: everything the bot thinks with. Its instructions, its memory and manuals, what players say in chat (with their names), and what it sees and does in the game. Google may use it to improve its products unless you turn that off in Antigravity’s settings.',
          )}
        </li>
        <li>{_('Requests count against the limits of your own Google AI plan, the same ones Antigravity itself draws on. This program charges nothing for it.')}</li>
        <li>
          {withLink(
            _(
              'Google’s {{terms}} apply to you. They allow running the unmodified Antigravity CLI from another program, and forbid “repurposing the Antigravity harness to act as a raw model proxy for an external agent loop or inference backend”. This bot runs the CLI as its model, with the bot’s own instructions and tools; whether Google counts that as allowed is not settled. The terms say a violation may suspend your Antigravity access, with an appeal, and does not affect the rest of your Google account.',
              { terms: LINK },
            ),
            <External href={TERMS_URL}>{_('Antigravity Additional Terms of Service')}</External>,
          )}
        </li>
      </ul>
    </div>
  )
}

/** The steps of a sign-in under way. */
function LoginSteps({ login }: { login: AntigravityLogin }) {
  const { _ } = useTranslation()
  const [pasted, setPasted] = useState('')
  const [busy, run] = useBusy()
  if (login.state === 'finishing') return <p className="muted">{_('Finishing the sign-in…')}</p>
  const finish = async () => {
    const next = await run(() => api<AntigravityStatus>('POST', '/antigravity/login/complete', { code: pasted }))
    if (next) {
      setPasted('')
      antigravityStore.set(next)
    }
  }
  return (
    <div className="stack">
      <ol>
        <li>
          {withLink(_('{{link}} in your browser, choose the Google account that has the plan, and approve.', { link: LINK }), <External href={login.url ?? ''}>{_('Open the Google sign-in page')}</External>)}
        </li>
        <li>
          {_('Google’s page then shows an authorization code. Copy it and paste it here:')}
          <div className="row">
            <input
              id="antigravity-code"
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
      <p className="hint">{_('The code is only good for this attempt. It goes to the Antigravity CLI on the machine the brain runs on, which keeps the login.')}</p>
      <div className="row">
        <ActButton run={() => api<AntigravityStatus>('POST', '/antigravity/login/cancel', {})} after={(next) => next && antigravityStore.set(next)}>
          {_('Cancel')}
        </ActButton>
      </div>
    </div>
  )
}

/** What is left of the plan's limits, one line for each group of models. */
function Limits({ limits }: { limits: AntigravityLimit[] }) {
  const { _ } = useTranslation()
  const groups = [...new Set(limits.map((limit) => limit.group))]
  return (
    <div>
      {groups.map((group) => (
        <div key={group}>
          {group}
          {_(': ')}
          {limits
            .filter((limit) => limit.group === group)
            .map((limit) => {
              const left = Math.round(limit.remaining * 100)
              const resets = limit.resetsAt ? new Date(limit.resetsAt).toLocaleString() : ''
              const name = limit.window === 'weekly' ? _('this week') : limit.window === '5h' ? _('these five hours') : limit.window
              return resets ? _('{{left}}% left {{window}} (resets {{resets}})', { left, window: name, resets }) : _('{{left}}% left {{window}}', { left, window: name })
            })
            .join(_(', '))}
        </div>
      ))}
    </div>
  )
}

/** The account box on an Antigravity provider's card. */
export function AntigravityAccountBox({ shown = true }: { shown?: boolean }) {
  const { _ } = useTranslation()
  const status = antigravityStore.use()
  const [agreed, setAgreed] = useState(false)
  const [busy, run] = useBusy()
  useEffect(() => {
    if (shown) void loadAntigravity()
  }, [shown])
  if (!status) return <p className="muted loading">{_('Loading…')}</p>

  const take = (next: AntigravityStatus | undefined) => {
    if (next) antigravityStore.set(next)
  }
  if (!status.installed) {
    return (
      <div className="notice warn" role="alert">
        <p>
          {withLink(
            _('The Antigravity CLI (agy) was not found on the machine the brain runs on. {{link}} for the system user that runs the game server, then load this page again.', { link: LINK }),
            <External href={INSTALL_URL}>{_('Install it')}</External>,
          )}
        </p>
      </div>
    )
  }
  if (status.signedIn) {
    return (
      <div className="stack">
        <Kv
          pairs={[
            [_('Sign-in'), <span key="v">{status.account ? _('Signed in as {{email}}', { email: status.account }) : _('Signed in')}</span>],
            ...(status.limits.length > 0 ? [[_('Plan limits'), <Limits key="v" limits={status.limits} />] as [string, React.ReactNode]] : []),
          ]}
        />
        <div className="row">
          <ActButton
            className="small danger"
            run={() =>
              confirm(_('Sign out of Antigravity? This signs the CLI out on the machine the brain runs on, and every bot of this server stops being able to call models of this kind until you sign in again.'))
                ? api<AntigravityStatus & { signedOut: boolean }>('POST', '/antigravity/logout', {})
                : undefined
            }
            after={(next) => {
              take(next)
              if (next && !next.signedOut) toast(_('The Antigravity CLI did not sign out.'), true)
            }}
          >
            {_('Sign out')}
          </ActButton>
        </div>
      </div>
    )
  }
  if (status.login && status.login.state !== 'failed') return <LoginSteps login={status.login} />
  return (
    <div className="stack">
      {status.login?.state === 'failed' ? (
        <div className="notice warn" role="alert">
          <p>{_('The sign-in failed: {{detail}}', { detail: status.login.error ?? '' })}</p>
        </div>
      ) : null}
      <Notice />
      <label className="check">
        <input id="antigravity-agree" type="checkbox" checked={agreed} onChange={(ev) => setAgreed(ev.currentTarget.checked)} />
        {_('I have read this. I want to use my own Google AI plan for this bot, including while I am away.')}
      </label>
      <div className="row">
        <button type="button" className="primary" disabled={busy || !agreed} onClick={() => void run(() => api<AntigravityStatus>('POST', '/antigravity/login', {})).then(take)}>
          {_('Continue with Google')}
        </button>
      </div>
    </div>
  )
}
