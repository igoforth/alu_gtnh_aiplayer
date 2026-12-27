import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { describe, it } from 'vitest'
import { parseAuthStatus } from '../src/llm/claude-code-account.ts'
import { fakeClaudeAccount } from './fixture-claude-account-client.ts'
import { has } from './helpers.ts'

describe('Claude Code sign-in', () => {
  it('signs in by giving Claude Code the code from the page it names, with no browser opened on the brain\'s machine, and then says who is signed in', async () => {
    const { account, file } = fakeClaudeAccount()
    assert.deepEqual(await account.status(), { installed: true, signedIn: false, method: 'none', onPlan: false, email: '', plan: '', login: null })
    await account.startLogin()
    has((await account.status()).login, { state: 'pending', url: 'https://claude.ai/oauth/authorize?abc' })
    await account.completeLogin('good-code')
    assert.deepEqual(await account.status(), { installed: true, signedIn: true, method: 'claude.ai', onPlan: true, email: 'steve@example.com', plan: 'max', login: null })
    if (process.platform !== 'win32') assert.equal((JSON.parse(readFileSync(file, 'utf8')) as { browser: unknown }).browser, 'true')
    assert.equal(await account.signOut(), true)
    has(await account.status(), { signedIn: false, method: 'none' })
  })

  it('says why a sign-in failed in Claude Code\'s words, and that a login with an API key is not a subscription', async () => {
    const { account } = fakeClaudeAccount()
    await account.startLogin()
    await account.completeLogin('wrong')
    has((await account.status()).login, { state: 'failed', error: 'Login failed: Invalid code' })
    account.cancelLogin()
    has(await account.status(), { login: null })
    has(await fakeClaudeAccount({ signedIn: { loggedIn: true, authMethod: 'api_key' } }).account.status(), { signedIn: true, method: 'api_key', onPlan: false })
    has(await fakeClaudeAccount({ signedIn: { loggedIn: true, authMethod: 'oauth_token' } }).account.status(), { signedIn: true, onPlan: true, email: '' })
  })

  it('does not fetch Claude Code to say who is signed in; starting a sign-in does', async () => {
    const { account, fetched } = fakeClaudeAccount({ installed: false })
    has(await account.status(), { installed: false, signedIn: false })
    assert.equal(fetched(), 0)
    await account.startLogin()
    assert.equal(fetched(), 1)
    has((await account.status()).login, { state: 'pending' })
  })

  it('reads what claude auth status answers', () => {
    assert.deepEqual(parseAuthStatus('{"loggedIn":true,"authMethod":"claude.ai","email":"a@b.c","subscriptionType":"pro"}'), { signedIn: true, method: 'claude.ai', onPlan: true, email: 'a@b.c', plan: 'pro' })
    assert.deepEqual(parseAuthStatus('not json'), { signedIn: false, method: 'none', onPlan: false, email: '', plan: '' })
  })
})
