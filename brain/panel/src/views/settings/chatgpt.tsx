'use client'

// Settings → Models, on a provider of the ChatGPT kind: the sign-in with the owner's own ChatGPT plan ("Sign in with
// ChatGPT"). First the notice the owner agrees to; then the sign-in, which opens OpenAI's page in the owner's browser
// and ends on an address on 127.0.0.1. Where the browser and the brain are one machine the brain receives that itself;
// otherwise the owner pastes the address here and the brain finishes from it. No token ever comes to this page.

import { useEffect, useState } from 'react'
import { ActButton, Kv, LINK, withLink } from '@/components/ui'
import { type Translate, useTranslation } from '@/i18n'
import { api } from '@/lib/api'
import { createStore } from '@/lib/store'
import { toast } from '@/lib/toast'
import { useBusy } from './forms'
import type { ChatGptLogin, ChatGptStatus } from './types'

const TERMS_URL = 'https://openai.com/policies/sign-in-with-chatgpt-terms/'
const PLANS_URL = 'https://chatgpt.com/#pricing'
const POLL_MS = 2000

/** The account as the brain last gave it: one for the whole squad, so every provider card of this kind shows the same. */
export const chatgptStore = createStore<ChatGptStatus | null>(null)

export async function loadChatGpt(): Promise<void> {
  try {
    chatgptStore.set(await api<ChatGptStatus>('GET', '/chatgpt'))
  } catch {
    /* shown as still loading; the next poll or visit asks again */
  }
}

const waiting = (login: ChatGptLogin | null | undefined): boolean => login?.state === 'pending' || login?.state === 'exchanging'

function External({ href, children }: { href: string; children: string }) {
  return (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  )
}

/** Why a sign-in failed, for people; the brain's own words follow for the codes that have no sentence here. */
function failureText(login: ChatGptLogin, _: Translate): string {
  switch (login.errorCode) {
    case 'plan_required':
      return _('This ChatGPT plan does not include using it in other apps. OpenAI offers that with a paid plan (Go, Plus, Pro or Business).')
    case 'plan_not_granted':
      return _('You signed in, but did not allow this app to use your ChatGPT plan. Without that it cannot call a model.')
    case 'declined':
      return _('The sign-in was declined on the ChatGPT page.')
    case 'timeout':
      return _('The sign-in was not finished within ten minutes.')
    case 'account_mismatch':
      return _('The browser signed in to a different ChatGPT account than the one in use here. Sign out here first to change accounts.')
    case 'network':
      return _('OpenAI could not be reached from the machine the brain runs on: {{detail}}', { detail: login.error ?? '' })
    default:
      return _('The sign-in failed: {{detail}}', { detail: `${login.error ?? ''}${login.errorCode ? ` (${login.errorCode})` : ''}` })
  }
}

/** What the owner agrees to before the first sign-in. */
function Notice({ owners }: { owners: string[] }) {
  const { _ } = useTranslation()
  return (
    <div className="notice">
      <p>
        <strong>{_('Before you use your ChatGPT plan here')}</strong>
      </p>
      <ul>
        <li>
          {_(
            'What is sent to OpenAI: everything the bot thinks with. Its instructions, its memory and manuals, what players say in chat (with their names), and what it sees and does in the game: blocks, items, positions, task results and the pictures it takes. Your panel password, your other API keys and the server’s files are not sent.',
          )}
        </li>
        <li>
          {_(
            'Requests count against the limits of your own ChatGPT plan. This program charges nothing for it. In ChatGPT’s settings you can see how much this app used and cap it.',
          )}
        </li>
        <li>
          {withLink(
            _(
              'OpenAI’s {{terms}} apply to you. They say: “Requests must be for the authenticated user and arise from their activity or expressly authorized automations or background processes. Obtain express consent before background use. Another user’s activity must not trigger requests to the authenticated user’s account.” And they forbid “Using one user’s subscription to fulfill another user’s requests.”',
              { terms: LINK },
            ),
            <External href={TERMS_URL}>{_('Sign in with ChatGPT Terms')}</External>,
          )}
        </li>
        <li>
          {_(
            'On a server with other players that means: put only your own player name in the owner list (Settings → Player). Then only you can direct the bot, and what others say never starts it thinking. With an empty list anyone who talks to it causes requests on your plan, and with other people on the list they do; the terms do not allow either.',
          )}{' '}
          <OwnersLine owners={owners} />
        </li>
        <li>
          {_(
            'The bot keeps working while you are away: tasks that end, reminders, watchers and squad members all make it think. The terms allow such background use only with your express consent, and agreeing below is that consent.',
          )}
        </li>
        <li>
          {_(
            'The terms also want the brain to run on your own machine or on a server only you control, and the sign-in to be stored there. It is kept in the server’s aiplayer folder, readable by the account the server runs under, and goes nowhere else.',
          )}
        </li>
        <li>
          {_(
            'This is a preview programme of OpenAI’s: it can change the terms, the models or end it. This notice is shown again when what you agree to changes.',
          )}
        </li>
      </ul>
    </div>
  )
}

/** Who can direct the bot now, as it bears on the terms. */
function OwnersLine({ owners }: { owners: string[] }) {
  const { _ } = useTranslation()
  if (owners.length === 1) return <span>{_('Now: only {{name}} can direct it.', { name: owners[0] ?? '' })}</span>
  if (owners.length === 0) return <strong className="warn">{_('Now: the owner list is empty, so every player can direct it.')}</strong>
  return <strong className="warn">{_('Now: {{count}} players can direct it ({{names}}).', { count: owners.length, names: owners.join(_(', ')) })}</strong>
}

/** The steps of a sign-in under way. */
function LoginSteps({ login }: { login: ChatGptLogin }) {
  const { _ } = useTranslation()
  const [pasted, setPasted] = useState('')
  const [busy, run] = useBusy()
  if (login.state === 'exchanging') return <p className="muted">{_('Finishing the sign-in…')}</p>
  const finish = async () => {
    const next = await run(() => api<ChatGptStatus>('POST', '/chatgpt/login/complete', { url: pasted }))
    if (next) {
      setPasted('')
      chatgptStore.set(next)
    }
  }
  return (
    <div className="stack">
      {login.leg === 2 ? (
        <p className="notice warn" role="note">
          {_(
            'One more step. ChatGPT has registered this app for your account; the sign-in itself is the second page below. Open it and choose the same account.',
          )}
        </p>
      ) : null}
      <ol>
        <li>
          {withLink(
            _('{{link}} in your browser, sign in and approve. ChatGPT asks what to call this app: keep “Alu AI Player”.', { link: LINK }),
            <External href={login.url ?? ''}>{login.leg === 2 ? _('Open the second ChatGPT page') : _('Open the ChatGPT sign-in page')}</External>,
          )}
        </li>
        <li>
          {_('The browser then goes to an address that starts with {{address}}. If it says “Sign-in received”, you are done: this page notices by itself.', {
            address: login.redirect ?? '',
          })}
        </li>
        <li>
          {_(
            'If the browser says it cannot connect instead, that is expected when the brain runs on another machine than your browser. Copy the whole address from the browser’s address bar and paste it here:',
          )}
          <div className="row">
            <input
              id="chatgpt-callback"
              className="fill mono"
              type="text"
              autoComplete="off"
              spellCheck={false}
              aria-label={_('The address the browser ended on')}
              placeholder={`${login.redirect ?? ''}?code=…`}
              value={pasted}
              onChange={(ev) => setPasted(ev.currentTarget.value)}
            />
            <button type="button" className="primary" disabled={busy || pasted.trim() === ''} onClick={() => void finish()}>
              {_('Finish sign-in')}
            </button>
          </div>
        </li>
      </ol>
      <p className="hint">
        {login.listening
          ? _(
              'The address is only good for this attempt and holds no password. With SSH access you can instead forward the port before opening the page, and the browser then reaches the brain itself: ssh -L {{port}}:127.0.0.1:{{port}} <server>',
              { port: login.port ?? 0 },
            )
          : _('The brain could not listen on that address on its own machine, so pasting is the only way to finish this attempt.')}
      </p>
      <div className="row">
        <ActButton run={() => api<ChatGptStatus>('POST', '/chatgpt/login/cancel', {})} after={(next) => next && chatgptStore.set(next)}>
          {_('Cancel')}
        </ActButton>
      </div>
    </div>
  )
}

/** The usage line OpenAI asks for wherever its plan is in use. */
export function PlanLine({ usageUrl }: { usageUrl: string }) {
  const { _ } = useTranslation()
  return (
    <span>
      {_('Using ChatGPT plan')} · <External href={usageUrl}>{_('Manage usage')}</External>
    </span>
  )
}

/** The account box on a ChatGPT provider's card. */
export function ChatGptAccountBox({ shown = true }: { shown?: boolean }) {
  const { _ } = useTranslation()
  const status = chatgptStore.use()
  const [agreed, setAgreed] = useState(false)
  const [busy, run] = useBusy()
  const open = waiting(status?.login)
  useEffect(() => {
    if (shown) void loadChatGpt()
  }, [shown])
  // While a sign-in waits for the browser, ask how it stands
  useEffect(() => {
    if (!shown || !open) return
    const timer = setInterval(() => void loadChatGpt(), POLL_MS)
    return () => clearInterval(timer)
  }, [shown, open])
  if (!status) return <p className="muted loading">{_('Loading…')}</p>

  const take = (next: ChatGptStatus | undefined) => {
    if (next) chatgptStore.set(next)
  }
  const start = (fresh = false) =>
    run(async () => {
      if (!status.consent) await api<ChatGptStatus>('POST', '/chatgpt/consent', { agree: true })
      return api<ChatGptStatus>('POST', '/chatgpt/login', fresh ? { fresh: true } : {})
    }).then(take)
  const login = status.login
  const failed = login?.state === 'failed' ? login : null

  if (status.planEnabled) {
    return (
      <div className="stack">
        {status.welcomed ? null : (
          <div className="notice" role="status">
            <strong>{_('You’re using your ChatGPT plan')}</strong>
            <p>
              {_(
                'Requests this bot makes with a model of this provider count against your ChatGPT plan. You can review and limit this app’s usage in ChatGPT’s settings.',
              )}
            </p>
            <ActButton className="primary" run={() => api<ChatGptStatus>('POST', '/chatgpt/welcomed', {})} after={take}>
              {_('Got it')}
            </ActButton>
          </div>
        )}
        {status.limit ? (
          <div className="notice warn" role="alert">
            <strong>{_('Usage limit reached')}</strong>
            <p>
              {_(
                'ChatGPT refused a request because a usage limit was reached: your plan’s, or the limit set for this app. Asking again does not help; ChatGPT’s usage settings show which limit it is and when it resets.',
              )}
            </p>
            <strong>
              <External href={status.usageUrl}>{_('Manage usage')}</External>
            </strong>
          </div>
        ) : null}
        <Kv
          pairs={[
            [_('Sign-in'), <span key="v">{status.email ? _('Signed in as {{email}}', { email: status.email }) : _('Signed in')}</span>],
            [_('Billing'), <PlanLine key="v" usageUrl={status.usageUrl} />],
            [_('Who can direct it'), <OwnersLine key="v" owners={status.owners} />],
          ]}
        />
        <div className="row">
          <ActButton
            className="small danger"
            run={() =>
              confirm(_('Sign out of ChatGPT? Every bot of this server stops being able to call models of this kind until you sign in again.'))
                ? api<ChatGptStatus & { revoked: boolean }>('POST', '/chatgpt/logout', {})
                : undefined
            }
            after={(next) => {
              take(next)
              if (next && !next.revoked)
                toast(
                  _(
                    'Signed out here, but OpenAI did not confirm the end of the session. To be sure, disconnect the app in ChatGPT: Settings → Security and login → Sign in with ChatGPT.',
                  ),
                  true,
                )
            }}
          >
            {_('Sign out')}
          </ActButton>
        </div>
      </div>
    )
  }

  if (login && waiting(login)) return <LoginSteps login={login} />

  return (
    <div className="stack">
      {failed ? (
        <div className="notice warn" role="alert">
          <p>{failureText(failed, _)}</p>
          {failed.errorCode === 'plan_required' ? <External href={PLANS_URL}>{_('See plans')}</External> : null}
        </div>
      ) : null}
      {status.signedIn ? (
        <p className="warn">{_('Signed in as {{email}}, but this app may not use the plan. Continue to allow it.', { email: status.email })}</p>
      ) : null}
      {status.consent ? null : (
        <>
          <Notice owners={status.owners} />
          <label className="check">
            <input id="chatgpt-agree" type="checkbox" checked={agreed} onChange={(ev) => setAgreed(ev.currentTarget.checked)} />
            {_('I have read this. I agree to use my own ChatGPT plan for this bot, including while I am away.')}
          </label>
        </>
      )}
      <div className="row">
        <button type="button" className="primary" disabled={busy || (!status.consent && !agreed)} onClick={() => void start()}>
          {_('Continue with ChatGPT')}
        </button>
        {status.registered && !status.signedIn ? (
          <button type="button" className="small" disabled={busy} onClick={() => void start(true)}>
            {_('Use a different account')}
          </button>
        ) : null}
        {status.signedIn ? (
          <ActButton className="small" run={() => api<ChatGptStatus>('POST', '/chatgpt/logout', {})} after={take}>
            {_('Sign out')}
          </ActButton>
        ) : null}
      </div>
      {status.registered?.email && !status.signedIn ? (
        <p className="hint">{_('Continues with {{email}}, the account used here before.', { email: status.registered.email })}</p>
      ) : null}
      {status.consent ? (
        <p className="hint">
          {withLink(
            _('You agreed to the notice for this on {{date}}. The {{terms}} still apply.', {
              date: new Date(status.consent.agreedAt).toLocaleDateString(),
              terms: LINK,
            }),
            <External href={TERMS_URL}>{_('Sign in with ChatGPT Terms')}</External>,
          )}
        </p>
      ) : null}
    </div>
  )
}
