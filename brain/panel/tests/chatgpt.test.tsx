// Settings → Models, a provider of the ChatGPT kind: the notice the owner agrees to before anything is asked of
// OpenAI, the sign-in's steps (the page to open, the address to paste back when the browser is on another machine),
// what a failure says, and the lines OpenAI asks for where its plan is in use.

import assert from 'node:assert/strict'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeAll, describe, it, vi } from 'vitest'
import { toastStore } from '@/lib/toast'
import { ChatGptAccountBox } from '@/views/settings/chatgpt'
import { ModelsTab } from '@/views/settings/models'
import { providerStore } from '@/views/settings/models-state'
import type { ChatGptStatus } from '@/views/settings/types'
import { useLanguage } from './catalog'
import { chatgptStatus, mockBrain, providersWithChatGpt } from './settings-fixtures'

const brain = mockBrain()
beforeAll(() => useLanguage('eng'))

const AUTHORIZE = 'https://auth.openai.com/api/accounts/authorize?client_id=dynamic_agent_client&state=s1'
const REDIRECT = 'http://127.0.0.1:40123/auth/callback'
const pending = (leg: 1 | 2 = 1): ChatGptStatus['login'] => ({
  id: 'l1',
  state: 'pending',
  leg,
  url: AUTHORIZE,
  redirect: REDIRECT,
  port: 40123,
  listening: true,
})
const agreed = { agreedAt: '2026-12-23T10:00:00.000Z' }

/** The brain answers GET /chatgpt with `now` and every write with what `on` says (which also becomes `now`). */
function account(now: ChatGptStatus, on: (path: string, body: unknown) => ChatGptStatus | Response = () => now) {
  const state = { now }
  brain.answer = (method, path, body) => {
    if (method === 'GET') return Response.json(state.now)
    const next = on(path, body)
    if (next instanceof Response) return next
    state.now = next
    return Response.json(next)
  }
  return state
}

describe('Settings → Models: the ChatGPT plan sign-in', () => {
  it('shows the notice first, with who can direct the bot now; the button stays off until the owner agrees, and agreeing is sent before the sign-in starts', async () => {
    account(chatgptStatus({ owners: [] }), (path) =>
      path === '/chatgpt/consent' ? chatgptStatus({ consent: agreed }) : chatgptStatus({ consent: agreed, login: pending() }),
    )
    render(<ChatGptAccountBox />)
    await screen.findByText('Before you use your ChatGPT plan here')
    screen.getByText(/Another user’s activity must not trigger requests to the authenticated user’s account\./)
    screen.getByText(/Using one user’s subscription to fulfill another user’s requests\./)
    screen.getByText('Now: the owner list is empty, so every player can direct it.')
    assert.equal(
      screen.getByRole('link', { name: 'Sign in with ChatGPT Terms' }).getAttribute('href'),
      'https://openai.com/policies/sign-in-with-chatgpt-terms/',
    )
    const start = screen.getByRole('button', { name: 'Continue with ChatGPT' }) as HTMLButtonElement
    assert.equal(start.disabled, true)
    assert.deepEqual(brain.writes(), [])

    fireEvent.click(screen.getByRole('checkbox'))
    assert.equal(start.disabled, false)
    fireEvent.click(start)
    await screen.findByRole('link', { name: 'Open the ChatGPT sign-in page' })
    assert.deepEqual(brain.writes(), [
      { method: 'POST', path: '/chatgpt/consent', body: { agree: true } },
      { method: 'POST', path: '/chatgpt/login', body: {} },
    ])
    // Once agreed, the notice is not asked again
    assert.equal(screen.queryByText('Before you use your ChatGPT plan here'), null)
  })

  it('a sign-in under way: the page opens in a new tab, and the address the browser ended on is pasted back and sent as typed', async () => {
    account(chatgptStatus({ consent: agreed, login: pending() }), (path) =>
      path === '/chatgpt/login/complete'
        ? chatgptStatus({
            consent: agreed,
            signedIn: true,
            planEnabled: true,
            email: 'owner@example.com',
            login: { id: 'l1', state: 'done', leg: 1, listening: false },
          })
        : chatgptStatus({ consent: agreed }),
    )
    render(<ChatGptAccountBox />)
    const link = await screen.findByRole('link', { name: 'Open the ChatGPT sign-in page' })
    assert.deepEqual(
      { href: link.getAttribute('href'), target: link.getAttribute('target'), rel: link.getAttribute('rel') },
      { href: AUTHORIZE, target: '_blank', rel: 'noopener noreferrer' },
    )
    screen.getByText(/starts with http:\/\/127\.0\.0\.1:40123\/auth\/callback\./)
    screen.getByText(/ssh -L 40123:127\.0\.0\.1:40123 <server>/)
    const finish = screen.getByRole('button', { name: 'Finish sign-in' }) as HTMLButtonElement
    assert.equal(finish.disabled, true)
    const box = screen.getByLabelText('The address the browser ended on') as HTMLInputElement
    fireEvent.change(box, { target: { value: `${REDIRECT}?code=abc&state=s1` } })
    fireEvent.click(finish)
    // The first sign-in is confirmed once, as OpenAI's guidelines ask, with its usage link
    await screen.findByText('You’re using your ChatGPT plan')
    assert.deepEqual(brain.writes(), [{ method: 'POST', path: '/chatgpt/login/complete', body: { url: `${REDIRECT}?code=abc&state=s1` } }])
    screen.getByText('Signed in as owner@example.com')
    screen.getByText('Now: only Steve can direct it.')
    assert.equal(screen.getByRole('link', { name: 'Manage usage' }).getAttribute('href'), 'https://chatgpt.com/settings/usage')
    fireEvent.click(screen.getByRole('button', { name: 'Got it' }))
    await waitFor(() => assert.deepEqual(brain.writes()[1], { method: 'POST', path: '/chatgpt/welcomed', body: {} }))
  })

  it('a refused paste keeps the form and says why in the brain’s words; the second page is announced as one more step', async () => {
    account(chatgptStatus({ consent: agreed, login: pending(2) }), () =>
      Response.json({ error: { code: 'not_callback', message: 'That is not the address this sign-in ends on.' } }, { status: 400 }),
    )
    render(<ChatGptAccountBox />)
    await screen.findByRole('link', { name: 'Open the second ChatGPT page' })
    screen.getByText(/One more step\./)
    fireEvent.change(screen.getByLabelText('The address the browser ended on'), { target: { value: 'https://chatgpt.com/' } })
    fireEvent.click(screen.getByRole('button', { name: 'Finish sign-in' }))
    await waitFor(() =>
      assert.deepEqual(
        { message: toastStore.get()?.message, bad: toastStore.get()?.bad },
        { message: 'That is not the address this sign-in ends on.', bad: true },
      ),
    )
    assert.equal((screen.getByLabelText('The address the browser ended on') as HTMLInputElement).value, 'https://chatgpt.com/')
  })

  it('a plan that does not include other apps is said plainly with a link to the plans; other failures carry OpenAI’s code', async () => {
    const failed = (errorCode: string, error: string): ChatGptStatus =>
      chatgptStatus({
        consent: agreed,
        registered: { email: 'owner@example.com' },
        login: { id: 'l1', state: 'failed', leg: 2, listening: false, errorCode, error },
      })
    const state = account(failed('plan_required', 'this ChatGPT plan does not include using it in other apps (access_denied)'))
    const view = render(<ChatGptAccountBox />)
    await screen.findByText(/This ChatGPT plan does not include using it in other apps\./)
    assert.equal(screen.getByRole('link', { name: 'See plans' }).getAttribute('href'), 'https://chatgpt.com/#pricing')
    screen.getByText('Continues with owner@example.com, the account used here before.')
    // Another account registers the app anew
    state.now = chatgptStatus({ consent: agreed, login: pending() })
    brain.answer = () => Response.json(state.now)
    fireEvent.click(screen.getByRole('button', { name: 'Use a different account' }))
    await waitFor(() => assert.deepEqual(brain.writes(), [{ method: 'POST', path: '/chatgpt/login', body: { fresh: true } }]))
    view.unmount()

    account(failed('invalid_grant', 'the token endpoint answered 400 invalid_grant'))
    render(<ChatGptAccountBox />)
    await screen.findByText('The sign-in failed: the token endpoint answered 400 invalid_grant (invalid_grant)')
  })

  it('signed in: a reached usage limit points to ChatGPT’s usage settings, several owners are flagged, and signing out says when OpenAI did not confirm it', async () => {
    const signedIn = chatgptStatus({
      consent: agreed,
      welcomed: true,
      signedIn: true,
      planEnabled: true,
      email: 'owner@example.com',
      owners: ['Steve', 'Alex'],
      limit: { code: 'subscription_sharing_usage_limit_exceeded', message: 'cap reached', at: '2026-12-23T11:00:00.000Z' },
    })
    account(signedIn, () =>
      Response.json({ ...chatgptStatus({ consent: agreed, welcomed: true, registered: { email: 'owner@example.com' } }), revoked: false }),
    )
    render(<ChatGptAccountBox />)
    await screen.findByText('Usage limit reached')
    assert.equal(screen.queryByText('You’re using your ChatGPT plan'), null)
    screen.getByText('Now: 2 players can direct it (Steve, Alex).')
    assert.ok(screen.getAllByRole('link', { name: 'Manage usage' }).every((a) => a.getAttribute('href') === 'https://chatgpt.com/settings/usage'))
    const asked = vi.fn(() => true)
    vi.stubGlobal('confirm', asked)
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }))
    await screen.findByRole('button', { name: 'Continue with ChatGPT' })
    assert.match(String(asked.mock.calls[0]), /Every bot of this server/)
    assert.deepEqual(brain.writes(), [{ method: 'POST', path: '/chatgpt/logout', body: {} }])
    assert.match(toastStore.get()?.message ?? '', /OpenAI did not confirm the end of the session/)
  })

  it('on the Models tab the provider’s card holds the sign-in in place of an address and a key, and the model picker says the plan is in use', async () => {
    const data = providersWithChatGpt()
    if (data.lines?.talk) data.lines.talk = { providerId: 'p_chatgpt0003', modelId: 'm1' }
    providerStore.set({ data, loaded: true })
    const status = chatgptStatus({ consent: agreed, welcomed: true, signedIn: true, planEnabled: true, email: 'owner@example.com' })
    brain.answer = (_method, path) => Response.json(path === '/chatgpt' ? status : data)
    render(<ModelsTab shown />)
    const card = [...document.querySelectorAll<HTMLElement>('.card')].find((c) => c.querySelector('.provider-head .name')?.textContent === 'My plan')
    assert.ok(card)
    await waitFor(() => assert.match(card.textContent ?? '', /Signed in as owner@example\.com/))
    assert.equal(card.querySelector('.kv')?.textContent?.includes('Base URL'), false)
    assert.doesNotMatch(card.textContent ?? '', /Base URL|Not set/)
    const lines = document.querySelector('.card')
    assert.match(lines?.textContent ?? '', /Using ChatGPT plan · Manage usage/)
  })
})
