// Sign in with ChatGPT without the network: the protocol's checks (chatgpt-auth.ts) and the account the squad shares
// (chatgpt-account.ts), against a stand-in for OpenAI's endpoints. The callback address is a real listener on
// 127.0.0.1, asked with the built-in fetch.

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { describe, it } from 'vitest'
import type { TestContext } from 'vitest'
import { ChatGptAccount } from '../src/llm/chatgpt-account.ts'
import type { LoginView } from '../src/llm/chatgpt-account.ts'
import {
  AGENT_NAME,
  ChatGptAuthError,
  PLAN_SCOPE,
  REVOKE_URL,
  TOKEN_URL,
  authorizeUrl,
  checkCallback,
  earliestRefreshAt,
  newAttempt,
  parseCallback,
  parsePastedCallback,
  verifyIdToken,
} from '../src/llm/chatgpt-auth.ts'
import { FakeOpenAi, ISSUED_CLIENT, credentials, jsonResponse } from './fixture-chatgpt.ts'
import { tmpDir } from './helpers.ts'

interface Setup {
  fake: FakeOpenAi
  dir: string
  account: ChatGptAccount
  logs: string[]
  /** Another process's view of the same folder. */
  other(): ChatGptAccount
}

function setup(t: TestContext, opts: { saved?: ReturnType<typeof credentials>; consent?: boolean; callbackTimeoutMs?: number; now?: () => number } = {}): Setup {
  const { dir, cleanup } = tmpDir('aiplayer-chatgpt-')
  const fake = new FakeOpenAi()
  const logs: string[] = []
  const made: ChatGptAccount[] = []
  const make = (): ChatGptAccount => {
    const account = new ChatGptAccount({ dir: path.join(dir, 'chatgpt'), fetch: fake.fetch, log: (m) => logs.push(m), ...(opts.callbackTimeoutMs ? { callbackTimeoutMs: opts.callbackTimeoutMs } : {}), ...(opts.now ? { now: opts.now } : {}) })
    made.push(account)
    return account
  }
  const account = make()
  if (opts.saved) {
    fs.mkdirSync(account.dir, { recursive: true })
    fs.writeFileSync(path.join(account.dir, 'credentials.json'), JSON.stringify(opts.saved))
  }
  if (opts.consent !== false) account.agree()
  t.onTestFinished(() => {
    for (const a of made) a.close()
    cleanup()
  })
  return { fake, dir: account.dir, account, logs, other: make }
}

const params = (login: LoginView): URLSearchParams => new URL(login.url ?? '').searchParams

/** The address the browser ends on after the owner approves. */
function callbackUrl(login: LoginView, extra: Record<string, string> = {}): string {
  const query = new URLSearchParams({ code: 'code-1', state: params(login).get('state') ?? '', ...extra })
  return `${login.redirect}?${query.toString()}`
}

async function failure(p: Promise<unknown>): Promise<ChatGptAuthError> {
  try {
    await p
  } catch (e) {
    assert.ok(e instanceof ChatGptAuthError, `expected ChatGptAuthError, got ${String(e)}`)
    return e
  }
  assert.fail('expected it to fail')
}

const mode = (file: string): number => fs.statSync(file).mode & 0o777

describe('Sign in with ChatGPT: what is sent and what is checked', () => {
  it('The authorization address registers the app under its own name and never carries a token', () => {
    const first = newAttempt({ redirect: 'http://127.0.0.1:40001/auth/callback', hostId: 'urn:uuid:h' })
    const q = new URL(authorizeUrl(first)).searchParams
    assert.equal(authorizeUrl(first).startsWith('https://auth.openai.com/api/accounts/authorize?'), true)
    assert.deepEqual(
      { client: q.get('client_id'), name: q.get('agent_name_hint'), host: q.get('ext_agent_host_id'), type: q.get('response_type'), redirect: q.get('redirect_uri'), resource: q.get('resource'), method: q.get('code_challenge_method') },
      { client: 'dynamic_agent_client', name: AGENT_NAME, host: 'urn:uuid:h', type: 'code', redirect: 'http://127.0.0.1:40001/auth/callback', resource: 'https://api.openai.com/v1', method: 'S256' },
    )
    assert.equal(q.get('scope'), 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct')
    assert.equal(q.get('code_challenge'), crypto.createHash('sha256').update(first.verifier).digest('base64url'))
    assert.ok(first.state.length >= 32 && first.nonce.length >= 32 && first.verifier.length >= 43)

    // A reauthorization uses the issued id, leaves the name out and picks the account by email only
    const again = newAttempt({ redirect: 'http://127.0.0.1:40002/auth/callback', hostId: 'urn:uuid:h', previous: credentials() })
    const r = new URL(authorizeUrl(again)).searchParams
    assert.deepEqual({ client: r.get('client_id'), name: r.get('agent_name_hint'), hint: r.get('login_hint'), token: r.get('id_token_hint'), prompt: r.get('prompt') }, { client: ISSUED_CLIENT, name: null, hint: 'owner@example.com', token: null, prompt: null })
    assert.doesNotMatch(authorizeUrl(again), /id-token|access-1|refresh-1/)
    // An account that signed in without plan use is asked for consent again
    const enable = newAttempt({ redirect: 'http://127.0.0.1:40002/auth/callback', hostId: 'urn:uuid:h', previous: credentials({ scopes: ['openid'] }) })
    assert.equal(new URL(authorizeUrl(enable)).searchParams.get('prompt'), 'consent')
  })

  it('The callback check pins the state, the registration and the client id', () => {
    const registering = newAttempt({ redirect: 'http://127.0.0.1:1/auth/callback', hostId: 'urn:uuid:h' })
    const cb = (fields: Record<string, string>) => parseCallback(new URLSearchParams({ state: registering.state, ...fields }))
    assert.equal(checkCallback(cb({ code: 'c', client_id: ISSUED_CLIENT }), registering), ISSUED_CLIENT)
    const code = (fn: () => unknown): string => {
      try {
        fn()
      } catch (e) {
        return e instanceof ChatGptAuthError ? e.code : 'other'
      }
      return 'passed'
    }
    assert.equal(code(() => checkCallback(cb({ code: 'c', client_id: ISSUED_CLIENT, state: 'other' }), registering)), 'state_mismatch')
    assert.equal(code(() => checkCallback(cb({ error: 'access_denied' }), registering)), 'access_denied')
    assert.equal(code(() => checkCallback(cb({}), registering)), 'missing_code')
    assert.equal(code(() => checkCallback(cb({ code: 'c' }), registering)), 'incomplete_registration')
    assert.equal(code(() => checkCallback(cb({ code: 'c', client_id: 'dynamic_agent_client' }), registering)), 'incomplete_registration')

    const returning = newAttempt({ redirect: 'http://127.0.0.1:1/auth/callback', hostId: 'urn:uuid:h', clientId: ISSUED_CLIENT })
    const back = (fields: Record<string, string>) => parseCallback(new URLSearchParams({ state: returning.state, code: 'c', ...fields }))
    assert.equal(checkCallback(back({}), returning), ISSUED_CLIENT)
    assert.equal(checkCallback(back({ client_id: ISSUED_CLIENT }), returning), ISSUED_CLIENT)
    assert.equal(code(() => checkCallback(back({ client_id: 'oaiapp_other' }), returning)), 'client_mismatch')
  })

  it('A pasted address is taken only when it is this attempt\'s callback address', () => {
    const attempt = newAttempt({ redirect: 'http://127.0.0.1:40123/auth/callback', hostId: 'urn:uuid:h' })
    const query = `code=abc&state=${attempt.state}&client_id=${ISSUED_CLIENT}`
    assert.deepEqual(parsePastedCallback(`  http://127.0.0.1:40123/auth/callback?${query}\n`, attempt), { code: 'abc', state: attempt.state, clientId: ISSUED_CLIENT, error: '', errorDescription: '' })
    assert.equal(parsePastedCallback(`?${query}`, attempt)?.code, 'abc')
    assert.equal(parsePastedCallback(query, attempt)?.code, 'abc')
    for (const wrong of [`http://localhost:40123/auth/callback?${query}`, `http://127.0.0.1:40124/auth/callback?${query}`, `http://127.0.0.1:40123/callback?${query}`, `https://evil.example/auth/callback?${query}`, '', 'hello']) {
      assert.equal(parsePastedCallback(wrong, attempt), undefined, wrong)
    }
  })

  it('A signed ID token verifies, and every tampered field is refused', () => {
    const fake = new FakeOpenAi()
    const jwks = fake.jwks()
    const verify = (token: string, now?: number) => verifyIdToken(token, jwks, ISSUED_CLIENT, 'n-1', now)
    assert.equal(verify(fake.idToken({ nonce: 'n-1' })).email, 'owner@example.com')
    assert.equal(verify(fake.idToken({ nonce: 'n-1', aud: ['x', ISSUED_CLIENT] })).sub, 'user-1')
    const code = (fn: () => unknown): string => {
      try {
        fn()
      } catch (e) {
        return e instanceof ChatGptAuthError ? e.code : 'other'
      }
      return 'passed'
    }
    const stranger = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    assert.equal(code(() => verify('not.a-jwt')), 'invalid_id_token')
    assert.equal(code(() => verify(fake.idToken({ nonce: 'n-1' }, { alg: 'none' }))), 'invalid_id_token')
    assert.equal(code(() => verify(fake.idToken({ nonce: 'n-1' }, { kid: 'unknown' }))), 'unknown_key')
    assert.equal(code(() => verify(fake.idToken({ nonce: 'n-1' }, { key: stranger }))), 'invalid_signature')
    const [head, , signature] = fake.idToken({ nonce: 'n-1' }).split('.')
    const forged = Buffer.from(JSON.stringify({ iss: 'https://auth.openai.com', aud: ISSUED_CLIENT, sub: 'someone-else', exp: 9e9, nonce: 'n-1' })).toString('base64url')
    assert.equal(code(() => verify(`${head}.${forged}.${signature}`)), 'invalid_signature')
    assert.equal(code(() => verify(fake.idToken({ nonce: 'n-1', iss: 'https://auth.example.com' }))), 'invalid_issuer')
    assert.equal(code(() => verify(fake.idToken({ nonce: 'n-1', aud: 'oaiapp_other' }))), 'invalid_audience')
    assert.equal(code(() => verify(fake.idToken({ nonce: 'n-1' }), Date.now() + 2 * 3600_000)), 'expired_id_token')
    assert.equal(code(() => verify(fake.idToken({ nonce: 'another' }))), 'nonce_mismatch')
    assert.equal(code(() => verify(fake.idToken({ nonce: 'n-1', sub: '' }))), 'invalid_id_token')
  })

  it('earliest_refresh_at is read as seconds, milliseconds or a date', () => {
    assert.equal(earliestRefreshAt(credentials({ earliest_refresh_at: 1_800_000_000 })), 1_800_000_000_000)
    assert.equal(earliestRefreshAt(credentials({ earliest_refresh_at: 1_800_000_000_000 })), 1_800_000_000_000)
    assert.equal(earliestRefreshAt(credentials({ earliest_refresh_at: '2027-01-15T08:00:00Z' })), Date.parse('2027-01-15T08:00:00Z'))
    assert.equal(earliestRefreshAt(credentials({ earliest_refresh_at: 'soon' })), undefined)
    assert.equal(earliestRefreshAt(credentials()), undefined)
  })
})

describe('The ChatGPT account: signing in', () => {
  it('Starts signed out, with a host id made once and kept in an owner-only folder', (t) => {
    const s = setup(t, { consent: false })
    assert.deepEqual(s.account.status(), { signedIn: false, planEnabled: false, email: '', consent: null, welcomed: false, registered: null, limit: null, login: null })
    const host = s.account.hostId()
    assert.match(host, /^urn:uuid:[0-9a-f-]{36}$/)
    assert.equal(s.account.hostId(), host)
    assert.equal(s.other().hostId(), host)
    assert.equal(mode(path.join(s.dir, 'host-id')), 0o600)
    assert.equal(mode(s.dir), 0o700)
  })

  it('A sign-in does not start before the owner agreed to the notice; agreeing is recorded once with its time', async (t) => {
    const s = setup(t, { consent: false, now: () => Date.parse('2026-12-23T10:00:00Z') })
    assert.equal((await failure(s.account.startLogin())).code, 'consent_required')
    s.account.agree()
    s.account.agree()
    assert.deepEqual(s.account.status().consent, { agreedAt: '2026-12-23T10:00:00.000Z' })
    assert.equal(s.account.status().welcomed, false)
    s.account.welcomed()
    assert.equal(s.other().status().welcomed, true)
    assert.equal(mode(path.join(s.dir, 'consent.json')), 0o600)
    assert.equal((await s.account.startLogin()).state, 'pending')
  })

  it('Completes through the callback address: registers, exchanges with the same redirect, verifies, and saves an owner-only record', async (t) => {
    const s = setup(t)
    const login = await s.account.startLogin()
    assert.deepEqual({ state: login.state, leg: login.leg, listening: login.listening }, { state: 'pending', leg: 1, listening: true })
    assert.equal(login.redirect, `http://127.0.0.1:${login.port}/auth/callback`)
    assert.equal(params(login).get('client_id'), 'dynamic_agent_client')
    assert.equal(params(login).get('agent_name_hint'), 'Alu AI Player')
    assert.equal(params(login).get('redirect_uri'), login.redirect)
    // A second start while one waits returns the same attempt
    assert.equal((await s.account.startLogin()).id, login.id)

    s.fake.tokens.push(() => s.fake.tokenResponse(params(login).get('nonce') ?? '', { earliest_refresh_at: 1_900_000_000 }))
    const res = await fetch(callbackUrl(login, { client_id: ISSUED_CLIENT, scope: 'openid' }))
    assert.equal(res.status, 200)
    assert.match(await res.text(), /Sign-in received\./)
    await s.account.loginFinished()

    const status = s.account.status()
    assert.deepEqual({ signedIn: status.signedIn, plan: status.planEnabled, email: status.email, login: status.login?.state, registered: status.registered }, { signedIn: true, plan: true, email: 'owner@example.com', login: 'done', registered: { email: 'owner@example.com' } })
    assert.equal(status.login?.url, undefined)

    const exchange = s.fake.to(TOKEN_URL)[0]
    assert.ok(exchange)
    assert.equal(exchange.headers.get('content-type'), 'application/x-www-form-urlencoded')
    assert.deepEqual(Object.keys(exchange.body).sort(), ['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri', 'resource'])
    assert.deepEqual({ grant: exchange.body.grant_type, client: exchange.body.client_id, code: exchange.body.code, redirect: exchange.body.redirect_uri, resource: exchange.body.resource }, { grant: 'authorization_code', client: ISSUED_CLIENT, code: 'code-1', redirect: login.redirect, resource: 'https://api.openai.com/v1' })
    assert.equal(crypto.createHash('sha256').update(String(exchange.body.code_verifier)).digest('base64url'), params(login).get('code_challenge'))

    const file = path.join(s.dir, 'credentials.json')
    assert.equal(mode(file), 0o600)
    const record = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
    assert.deepEqual(Object.keys(record).sort(), ['access_token', 'client_id', 'earliest_refresh_at', 'email', 'expires_in', 'ext_agent_host_id', 'id_token', 'issuer', 'refresh_token', 'saved_at', 'scopes', 'subject', 'token_type'])
    assert.deepEqual({ client: record.client_id, host: record.ext_agent_host_id, subject: record.subject, access: record.access_token, refresh: record.refresh_token }, { client: ISSUED_CLIENT, host: s.account.hostId(), subject: 'user-1', access: 'access-1', refresh: 'refresh-1' })
    assert.ok((record.scopes as string[]).includes(PLAN_SCOPE))

    // Nothing the panel is told, and nothing logged, holds a token, the code or the verifier
    const told = JSON.stringify([s.account.status(), login, s.logs])
    for (const secret of ['access-1', 'refresh-1', 'code-1', String(exchange.body.code_verifier), String(record.id_token)]) assert.ok(!told.includes(secret), secret)
    assert.ok(s.logs.some((l) => l.includes('code exchange answered 200')))
    // Another bot's process sees the same account, and its tokens are among the secrets kept out of saved text
    assert.equal(s.other().status().email, 'owner@example.com')
    assert.deepEqual(s.other().secrets().sort(), ['access-1', String(record.id_token), 'refresh-1'].sort())
    assert.equal(await s.account.bearer(), 'access-1')
  })

  it('The callback address takes one matching GET and answers everything else without touching the sign-in', async (t) => {
    const s = setup(t)
    const login = await s.account.startLogin()
    const base = `http://127.0.0.1:${login.port}`
    assert.equal((await fetch(`${base}/favicon.ico`)).status, 404)
    assert.equal((await fetch(`${base}/callback?code=x&state=${params(login).get('state')}`)).status, 404)
    assert.equal((await fetch(callbackUrl(login), { method: 'POST' })).status, 404)
    assert.equal((await fetch(`${login.redirect}?code=x&state=someone-elses`)).status, 400)
    assert.equal(s.account.status().login?.state, 'pending')
    assert.equal(s.fake.to(TOKEN_URL).length, 0)

    s.fake.tokens.push(() => s.fake.tokenResponse(params(login).get('nonce') ?? ''))
    assert.equal((await fetch(callbackUrl(login, { client_id: ISSUED_CLIENT }))).status, 200)
    // A repeat of the same address (a reload, a prefetch) is not a second sign-in
    const repeat = await fetch(callbackUrl(login, { client_id: ISSUED_CLIENT })).catch(() => undefined)
    assert.ok(repeat === undefined || repeat.status === 404)
    await s.account.loginFinished()
    assert.equal(s.fake.to(TOKEN_URL).length, 1)
    assert.equal(s.account.status().login?.state, 'done')
  })

  it('A request line no URL can be made of is answered like any stray request, and two starts at once are one sign-in', async (t) => {
    const s = setup(t)
    const [a, b] = await Promise.all([s.account.startLogin(), s.account.startLogin()])
    assert.equal(a.id, b.id)
    assert.equal(a.redirect, b.redirect)
    const answer = await new Promise<string>((resolve, reject) => {
      const socket = net.connect(a.port ?? 0, '127.0.0.1', () => socket.write('GET // HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n'))
      let text = ''
      socket.on('data', (chunk) => (text += String(chunk)))
      socket.on('end', () => resolve(text))
      socket.on('error', reject)
    })
    assert.match(answer, /^HTTP\/1\.1 404 /)
    assert.equal(s.account.status().login?.state, 'pending')
    // The listener is still there for the real callback
    assert.equal((await fetch(`http://127.0.0.1:${a.port}/favicon.ico`)).status, 404)
  })

  it('Completes from the address pasted on the panel, when the browser is on another machine', async (t) => {
    const s = setup(t)
    const login = await s.account.startLogin()
    assert.equal((await failure(s.account.completeLogin('http://localhost:1455/auth/callback?code=x&state=y'))).code, 'not_callback')
    assert.equal((await failure(s.account.completeLogin(`${login.redirect}?code=x&state=someone-elses`))).code, 'state_mismatch')
    assert.equal(s.account.status().login?.state, 'pending')

    s.fake.tokens.push(() => s.fake.tokenResponse(params(login).get('nonce') ?? ''))
    const view = await s.account.completeLogin(callbackUrl(login, { client_id: ISSUED_CLIENT }))
    assert.equal(view.state, 'done')
    assert.equal(s.fake.to(TOKEN_URL)[0]?.body.redirect_uri, login.redirect)
    assert.equal(s.account.status().planEnabled, true)
    assert.equal((await failure(s.account.completeLogin(callbackUrl(login, { client_id: ISSUED_CLIENT })))).code, 'no_login')
  })

  it("A refused registration code runs the returning leg under the issued client id, and that leg's code signs in", async (t) => {
    const s = setup(t)
    const first = await s.account.startLogin()
    s.fake.tokens.push(jsonResponse(400, { error: 'invalid_grant' }))
    const second = await s.account.completeLogin(callbackUrl(first, { client_id: ISSUED_CLIENT }))
    // The issued id was kept before the exchange, and the second page is for it: no name, a fresh state and verifier
    assert.deepEqual({ state: second.state, leg: second.leg, id: second.id }, { state: 'pending', leg: 2, id: first.id })
    assert.deepEqual({ client: params(second).get('client_id'), name: params(second).get('agent_name_hint') }, { client: ISSUED_CLIENT, name: null })
    assert.notEqual(params(second).get('state'), params(first).get('state'))
    assert.notEqual(params(second).get('code_challenge'), params(first).get('code_challenge'))
    assert.equal(params(second).get('redirect_uri'), second.redirect)
    assert.ok(s.logs.some((l) => l.includes("registration leg's code was refused")))
    // The first leg's address is no longer this sign-in's
    assert.equal((await failure(s.account.completeLogin(callbackUrl(first, { client_id: ISSUED_CLIENT })))).code, first.redirect === second.redirect ? 'state_mismatch' : 'not_callback')

    s.fake.tokens.push(() => s.fake.tokenResponse(params(second).get('nonce') ?? ''))
    // The returning callback may leave the client id out
    const done = await s.account.completeLogin(callbackUrl(second, { code: 'code-2' }))
    assert.equal(done.state, 'done')
    const [refused, accepted] = s.fake.to(TOKEN_URL)
    assert.deepEqual([refused?.body.client_id, accepted?.body.client_id, accepted?.body.code, accepted?.body.redirect_uri], [ISSUED_CLIENT, ISSUED_CLIENT, 'code-2', second.redirect])
    assert.equal(s.account.status().planEnabled, true)
  })

  it('A second refusal fails the sign-in and keeps the registration, which the next attempt reauthorizes', async (t) => {
    const s = setup(t)
    const first = await s.account.startLogin()
    s.fake.tokens.push(jsonResponse(400, { error: 'invalid_grant' }), jsonResponse(400, { error: 'invalid_grant' }))
    const second = await s.account.completeLogin(callbackUrl(first, { client_id: ISSUED_CLIENT }))
    const failed = await s.account.completeLogin(callbackUrl(second))
    assert.deepEqual({ state: failed.state, code: failed.errorCode, listening: failed.listening }, { state: 'failed', code: 'invalid_grant', listening: false })
    assert.equal(s.account.status().signedIn, false)
    assert.deepEqual(s.account.status().registered, { email: '' })

    const again = await s.account.startLogin()
    assert.deepEqual({ leg: again.leg, client: params(again).get('client_id'), name: params(again).get('agent_name_hint') }, { leg: 1, client: ISSUED_CLIENT, name: null })
    // "Use a different account" registers anew
    s.account.cancelLogin()
    assert.equal(params(await s.account.startLogin({ fresh: true })).get('client_id'), 'dynamic_agent_client')
  })

  it('A returning leg the account cannot finish means the plan does not include use in other apps', async (t) => {
    const s = setup(t)
    const first = await s.account.startLogin()
    s.fake.tokens.push(jsonResponse(400, { error: 'invalid_grant' }))
    const second = await s.account.completeLogin(callbackUrl(first, { client_id: ISSUED_CLIENT }))
    const denied = await s.account.completeLogin(`${second.redirect}?error=access_denied&state=${params(second).get('state')}`)
    assert.deepEqual({ state: denied.state, code: denied.errorCode }, { state: 'failed', code: 'plan_required' })
    assert.equal(s.fake.to(TOKEN_URL).length, 1)

    // The same when the browser never comes back from the second page (the upgrade page was shown instead)
    const slow = setup(t, { callbackTimeoutMs: 40 })
    const one = await slow.account.startLogin()
    slow.fake.tokens.push(jsonResponse(400, { error: 'invalid_grant' }))
    await slow.account.completeLogin(callbackUrl(one, { client_id: ISSUED_CLIENT }))
    await slow.account.loginFinished()
    assert.deepEqual({ state: slow.account.status().login?.state, code: slow.account.status().login?.errorCode }, { state: 'failed', code: 'plan_required' })
  })

  it('A declined first leg fails plainly without an exchange, a first leg nobody finishes times out, and a cancelled one stops listening', async (t) => {
    const s = setup(t)
    const login = await s.account.startLogin()
    const denied = await s.account.completeLogin(`${login.redirect}?error=access_denied&error_description=no&state=${params(login).get('state')}`)
    assert.deepEqual({ state: denied.state, code: denied.errorCode }, { state: 'failed', code: 'declined' })
    assert.equal(s.fake.to(TOKEN_URL).length, 0)

    const slow = setup(t, { callbackTimeoutMs: 40 })
    await slow.account.startLogin()
    await slow.account.loginFinished()
    assert.deepEqual({ state: slow.account.status().login?.state, code: slow.account.status().login?.errorCode }, { state: 'failed', code: 'timeout' })

    const again = await s.account.startLogin()
    s.account.cancelLogin()
    assert.equal(s.account.status().login, null)
    await assert.rejects(fetch(callbackUrl(again)))
  })

  it('A returning sign-in must be the same account, and one without plan use is kept but cannot be used', async (t) => {
    const s = setup(t, { saved: credentials() })
    const login = await s.account.startLogin()
    assert.equal(params(login).get('client_id'), ISSUED_CLIENT)
    s.fake.tokens.push(() => s.fake.tokenResponse(params(login).get('nonce') ?? '', { access_token: 'access-other' }, { sub: 'user-2' }))
    const wrong = await s.account.completeLogin(callbackUrl(login))
    assert.deepEqual({ state: wrong.state, code: wrong.errorCode }, { state: 'failed', code: 'account_mismatch' })
    assert.equal(await s.account.bearer(), 'access-1')

    const fresh = setup(t)
    const first = await fresh.account.startLogin()
    fresh.fake.tokens.push(() => fresh.fake.tokenResponse(params(first).get('nonce') ?? '', { scope: 'email openid profile' }))
    const identityOnly = await fresh.account.completeLogin(callbackUrl(first, { client_id: ISSUED_CLIENT }))
    assert.deepEqual({ state: identityOnly.state, code: identityOnly.errorCode }, { state: 'failed', code: 'plan_not_granted' })
    assert.deepEqual({ signedIn: fresh.account.status().signedIn, plan: fresh.account.status().planEnabled }, { signedIn: true, plan: false })
    assert.equal((await failure(fresh.account.bearer())).code, 'plan_not_granted')
    // Enabling it later asks for consent again under the same registration
    const enable = await fresh.account.startLogin()
    assert.deepEqual({ client: params(enable).get('client_id'), prompt: params(enable).get('prompt') }, { client: ISSUED_CLIENT, prompt: 'consent' })
  })

  it('An ID token that does not verify signs nobody in', async (t) => {
    const s = setup(t)
    const login = await s.account.startLogin()
    s.fake.tokens.push(() => s.fake.tokenResponse('a-nonce-of-another-attempt'))
    const failed = await s.account.completeLogin(callbackUrl(login, { client_id: ISSUED_CLIENT }))
    assert.deepEqual({ state: failed.state, code: failed.errorCode }, { state: 'failed', code: 'nonce_mismatch' })
    assert.equal(s.account.status().signedIn, false)
    assert.equal(fs.existsSync(path.join(s.dir, 'credentials.json')), false)
  })
})

describe('The ChatGPT account: tokens shared by several processes', () => {
  const expired = () => credentials({ saved_at: new Date(Date.now() - 2 * 3600_000).toISOString() })
  const rotated = (n: number) => () => jsonResponse(200, { access_token: `access-${n}`, refresh_token: `refresh-${n}`, token_type: 'Bearer', expires_in: 3600, scope: 'chatgpt.tokens.use.direct email offline_access openid profile resource.invoke' })

  it('Signed out, there is no token', async (t) => {
    const s = setup(t)
    assert.equal((await failure(s.account.bearer())).code, 'signed_out')
  })

  it('An expiring token is refreshed once for every caller, and the replacement set is saved together', async (t) => {
    const s = setup(t, { saved: expired() })
    s.fake.tokens.push(rotated(2))
    const tokens = await Promise.all([s.account.bearer(), s.account.bearer(), s.account.bearer()])
    assert.deepEqual(tokens, ['access-2', 'access-2', 'access-2'])
    const refreshes = s.fake.to(TOKEN_URL)
    assert.equal(refreshes.length, 1)
    assert.deepEqual(refreshes[0]?.body, { grant_type: 'refresh_token', client_id: ISSUED_CLIENT, refresh_token: 'refresh-1', resource: 'https://api.openai.com/v1' })
    const record = JSON.parse(fs.readFileSync(path.join(s.dir, 'credentials.json'), 'utf8')) as Record<string, unknown>
    assert.deepEqual({ access: record.access_token, refresh: record.refresh_token, id: record.id_token, subject: record.subject }, { access: 'access-2', refresh: 'refresh-2', id: 'id-token', subject: 'user-1' })
    assert.ok(Date.now() - Date.parse(String(record.saved_at)) < 5000)
    assert.equal(mode(path.join(s.dir, 'credentials.json')), 0o600)
    assert.equal(fs.existsSync(path.join(s.dir, 'refresh.lock')), false)
    assert.ok(!JSON.stringify(s.logs).includes('refresh-2'))
  })

  it('Two processes that both find the token expiring refresh it once: the second uses what the first wrote', async (t) => {
    const s = setup(t, { saved: expired() })
    const other = s.other()
    s.fake.tokens.push(rotated(2), rotated(3))
    const tokens = await Promise.all([s.account.bearer(), other.bearer()])
    assert.deepEqual(tokens, ['access-2', 'access-2'])
    assert.equal(s.fake.to(TOKEN_URL).length, 1)
    // A third process, started later, reads the same
    assert.equal(await s.other().bearer(), 'access-2')
  })

  it('A token the API refused is refreshed whatever its expiry, unless another process already replaced it', async (t) => {
    const s = setup(t, { saved: credentials() })
    s.fake.tokens.push(rotated(2))
    assert.equal(await s.account.bearerAfterRejection('access-1'), 'access-2')
    assert.equal(s.fake.to(TOKEN_URL).length, 1)
    // The other process still holds access-1 in a request that just came back 401: the file already has its successor
    assert.equal(await s.other().bearerAfterRejection('access-1'), 'access-2')
    assert.equal(s.fake.to(TOKEN_URL).length, 1)
  })

  it('A refresh token that is no longer accepted signs everyone out; a failure that is not about the token keeps the account', async (t) => {
    for (const code of ['invalid_grant', 'refresh_token_reused', 'refresh_token_expired', 'refresh_token_invalidated', 'invalid_refresh_token', 'token_expired']) {
      const s = setup(t, { saved: expired() })
      s.fake.tokens.push(jsonResponse(400, { error: code }))
      const error = await failure(s.account.bearer())
      assert.deepEqual({ code: error.code, terminal: error.terminal }, { code, terminal: true })
      assert.equal(s.account.status().signedIn, false, code)
      assert.equal(s.other().status().signedIn, false, code)
      assert.deepEqual(s.account.status().registered, null)
    }
    const kept = setup(t, { saved: expired() })
    kept.fake.tokens.push(jsonResponse(500, { error: 'server_error' }), jsonResponse(400, { error: 'invalid_client' }))
    assert.deepEqual({ code: (await failure(kept.account.bearer())).code, signedIn: kept.account.status().signedIn }, { code: 'server_error', signedIn: true })
    assert.deepEqual({ code: (await failure(kept.account.bearer())).code, signedIn: kept.account.status().signedIn }, { code: 'invalid_client', signedIn: true })
    kept.fake.down = true
    const offline = await failure(kept.account.bearer())
    assert.deepEqual({ code: offline.code, terminal: offline.terminal, signedIn: kept.account.status().signedIn }, { code: 'network', terminal: false, signedIn: true })
  })

  it('Signing out while another bot renews the token is not undone by the renewal, and what it brought is not used', async (t) => {
    const s = setup(t, { saved: expired() })
    const other = s.other()
    let answerRefresh = (_r: Response): void => {}
    s.fake.tokens.push(() => new Response(new ReadableStream({ start: (c) => void (answerRefresh = (r) => void r.arrayBuffer().then((b) => (c.enqueue(new Uint8Array(b)), c.close()))) }), { status: 200, headers: { 'content-type': 'application/json' } }))
    const renewing = other.bearer()
    await new Promise((r) => setTimeout(r, 30))
    const leaving = s.account.signOut()
    await new Promise((r) => setTimeout(r, 30))
    answerRefresh(rotated(2)())
    assert.equal(await renewing, 'access-2')
    await leaving
    // The sign-out waited for the renewal and revoked the token it produced
    assert.equal(s.fake.to(REVOKE_URL)[0]?.body.token, 'refresh-2')
    assert.equal(fs.existsSync(path.join(s.dir, 'credentials.json')), false)
    assert.equal(other.status().signedIn, false)
    assert.equal(fs.existsSync(path.join(s.dir, 'refresh.lock')), false)
  })

  it('A lock just taken by another process is not removed as stale, and only its owner lets go of it', async (t) => {
    const s = setup(t, { saved: expired() })
    const lock = path.join(s.dir, 'refresh.lock')
    fs.writeFileSync(lock, 'another-process\n')
    s.fake.tokens.push(rotated(2))
    const waiting = s.account.bearer()
    await new Promise((r) => setTimeout(r, 200))
    // Still waiting: the lock is fresh, and nothing was asked of OpenAI
    assert.equal(s.fake.to(TOKEN_URL).length, 0)
    assert.equal(fs.readFileSync(lock, 'utf8'), 'another-process\n')
    fs.rmSync(lock)
    assert.equal(await waiting, 'access-2')
  })

  it('A refresh is not asked before the time the token response named while the token still works', async (t) => {
    let now = Date.parse('2027-01-10T10:00:00Z')
    const saved = credentials({ saved_at: '2027-01-10T09:01:00.000Z', earliest_refresh_at: '2027-01-10T10:00:30Z' })
    const s = setup(t, { saved, now: () => now })
    // 60 s before expiry, inside the margin, but 30 s before the earliest refresh
    assert.equal(await s.account.bearer(), 'access-1')
    assert.equal(s.fake.to(TOKEN_URL).length, 0)
    now += 31_000
    s.fake.tokens.push(rotated(2))
    assert.equal(await s.account.bearer(), 'access-2')
  })

  it('A lock left by a process that died is taken over', async (t) => {
    const s = setup(t, { saved: expired() })
    const lock = path.join(s.dir, 'refresh.lock')
    fs.writeFileSync(lock, '999999\n')
    const old = new Date(Date.now() - 5 * 60_000)
    fs.utimesSync(lock, old, old)
    s.fake.tokens.push(rotated(2))
    assert.equal(await s.account.bearer(), 'access-2')
  })

  it('Signing out ends the session at OpenAI, removes the tokens for every bot and keeps the registration and the host id', async (t) => {
    const s = setup(t, { saved: credentials() })
    fs.writeFileSync(path.join(s.dir, 'registration.json'), JSON.stringify({ client_id: ISSUED_CLIENT, email: 'owner@example.com', subject: 'user-1' }))
    const host = s.account.hostId()
    const other = s.other()
    assert.equal(other.status().signedIn, true)
    assert.deepEqual(await s.account.signOut(), { revoked: true })
    assert.deepEqual(s.fake.to(REVOKE_URL)[0]?.body, { token: 'refresh-1', token_type_hint: 'refresh_token', client_id: ISSUED_CLIENT })
    assert.equal(fs.existsSync(path.join(s.dir, 'credentials.json')), false)
    assert.equal(other.status().signedIn, false)
    assert.deepEqual(s.account.status().registered, { email: 'owner@example.com' })
    assert.equal(s.account.hostId(), host)
    assert.deepEqual(s.account.secrets(), [])

    const unconfirmed = setup(t, { saved: credentials() })
    unconfirmed.fake.revoke = () => jsonResponse(503, {})
    assert.deepEqual(await unconfirmed.account.signOut(), { revoked: false })
    assert.equal(unconfirmed.account.status().signedIn, false)
  })
})
