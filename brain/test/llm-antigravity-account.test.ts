import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { describe, it } from 'vitest'
import { AntigravityAccount, parseLimits, signedInAs } from '../src/llm/antigravity-account.ts'
import { fakeAccount } from './fixture-agy-account-client.ts'
import { has } from './helpers.ts'

describe('Antigravity sign-in', () => {
  it('signs in by giving the CLI the code from the page it names, and then says who is signed in and what is left of the limits', async () => {
    const account = fakeAccount()
    has(await account.status(), { installed: true, signedIn: false, account: '', limits: [], login: null })
    await account.startLogin()
    has((await account.status()).login, { state: 'pending', url: 'https://accounts.google.com/o/oauth2/auth?state=s1' })
    await account.completeLogin(' good-code ')
    assert.deepEqual(await account.status(), {
      installed: true,
      signedIn: true,
      account: 'steve@example.com',
      limits: [
        { group: 'Gemini Models', window: 'weekly', remaining: 0.5, resetsAt: '2026-12-28T17:43:47Z' },
        { group: 'Gemini Models', window: '5h', remaining: 1 },
      ],
      login: null,
    })
    assert.equal(await account.signOut(), true)
    has(await account.status(), { signedIn: false, account: '' })
  })

  it('says why a sign-in failed, in the CLI\'s words, and lets it be started again or cancelled', async () => {
    const account = fakeAccount()
    await account.startLogin()
    await account.completeLogin('wrong')
    has((await account.status()).login, { state: 'failed', error: 'the authorization code was not accepted' })
    await account.startLogin()
    has((await account.status()).login, { state: 'pending' })
    account.cancelLogin()
    has(await account.status(), { signedIn: false, login: null })
    // A code with nothing waiting for it does nothing
    await account.completeLogin('good-code')
    has(await account.status(), { signedIn: false, login: null })
  })

  it('says the CLI is not installed when it cannot be started', async () => {
    const account = new AntigravityAccount({ spawn: (_command, args, options) => spawn('/nonexistent/agy', args, { ...options, stdio: 'pipe' }), executable: () => Promise.resolve('/nonexistent/agy') })
    has(await account.status(), { installed: false, signedIn: false })
    await account.startLogin()
    has((await account.status()).login, { state: 'failed', error: 'the agy executable was not found on the machine the brain runs on' })
  })

  it('does not fetch the CLI to say who is signed in; starting a sign-in does, and says why when it cannot', async () => {
    let asked: boolean[] = []
    const none = new AntigravityAccount({ executable: (install) => (asked.push(install), install ? Promise.reject(new Error('cannot ask the release server')) : Promise.resolve(undefined)) })
    has(await none.status(), { installed: false, signedIn: false })
    assert.deepEqual(asked, [false])
    asked = []
    await none.startLogin()
    assert.deepEqual(asked, [true])
    has((await none.status()).login, { state: 'failed', error: 'cannot ask the release server' })
  })

  it('reads the CLI\'s own answers', () => {
    assert.equal(signedInAs('Signed in as steve@example.com (Google OAuth).\n'), 'steve@example.com')
    assert.equal(signedInAs("Error: not signed in; run 'agy login' to sign in"), undefined)
    assert.deepEqual(parseLimits('not json'), [])
    assert.deepEqual(parseLimits('{"command":{"data":{"groups":[{"name":"G","buckets":[{"window":"weekly"}]}]}}}'), [])
  })
})
