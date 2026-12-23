// i18n-domain: server (the page the sign-in's callback address answers the owner's browser with)
// The ChatGPT account a server's bots use: who is signed in, the sign-in itself, and the tokens.
//
// One account for the whole squad, in one folder (`<shared folder>/chatgpt/`, owner-only):
//   host-id            this installation's ext_agent_host_id; made before the first sign-in and kept for good
//   registration.json  the client id OpenAI issued this app for the account, kept across sign-outs
//   credentials.json   the signed-in account's tokens, in the record shape OpenAI's guide gives
//   consent.json       when the owner agreed to the notice on the panel
//   refresh.lock       held by the one process that is refreshing
//
// Every bot of a squad is its own process and reads the same credentials.json. A refresh replaces the refresh token,
// and using an old one ends the session for everyone (`refresh_token_reused`), so a refresh is taken in turns: within
// a process one promise serves every caller, and between processes the lock file does; whoever gets the lock reads
// the file again first and uses what another process just wrote instead of refreshing a second time.
//
// The sign-in works where the brain is: it listens on 127.0.0.1 for the callback. The owner's browser is usually on
// another machine, where that address reaches nothing: the owner then copies the address the browser ended on into
// the panel, and the brain, which holds the attempt's verifier and state, finishes from it. Tokens never pass
// through the panel either way.
//
// Tokens, codes and verifiers are never logged and never part of status().

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {
  AGENT_NAME,
  CALLBACK_HOST,
  CALLBACK_PATH,
  ChatGptAuthError,
  authorizeUrl,
  checkCallback,
  credentialsFromTokenResponse,
  earliestRefreshAt,
  exchangeCode,
  expiresAt,
  fetchJwks,
  isRegistering,
  newAttempt,
  newHostId,
  parseCallback,
  parseCredentials,
  parsePastedCallback,
  planEnabled,
  redirectUri,
  refreshTokens,
  revokeTokens,
  stateMatches,
  verifyIdToken,
} from './chatgpt-auth.ts'
import type { AuthAttempt, AuthCallback, AuthHttp, ChatGptCredentials } from './chatgpt-auth.ts'
import { N_, defaultLanguage, languageOf, translator } from '../i18n/index.ts'
import { errorText, isRecord } from '../util.ts'

/** The notice the owner agrees to; raised when its meaning changes, which asks for agreement again. */
export const NOTICE_VERSION = 1
/** Refresh this long before the access token expires. */
const REFRESH_MARGIN_MS = 120_000
const CALLBACK_TIMEOUT_MS = 10 * 60_000
/** A lock file older than this was left by a process that died while refreshing. */
const LOCK_STALE_MS = 60_000
const LOCK_WAIT_MS = 45_000
const LOCK_POLL_MS = 150
/** After the usage limit was reached, no request is sent for this long: OpenAI gives no reset time, and asks to pause. */
export const LIMIT_PAUSE_MS = 5 * 60_000

export type LoginState = 'pending' | 'exchanging' | 'done' | 'failed' | 'cancelled'

/**
 * Why a sign-in failed, for the panel to explain: plan_required (the plan does not include use in other apps),
 * plan_not_granted (signed in, plan use not allowed), declined, timeout, account_mismatch, network, or OpenAI's own
 * code.
 */
export interface LoginView {
  id: string
  state: LoginState
  /** 1: the registration or a plain reauthorization; 2: the returning authorization after a refused registration code. */
  leg: 1 | 2
  /** The page the owner opens for this leg; absent once the sign-in is over. */
  url?: string
  /** The callback address of this leg, which the browser ends on. */
  redirect?: string
  port?: number
  /** Whether this brain is listening on the callback address (it always tries to). */
  listening: boolean
  errorCode?: string
  error?: string
}

export interface ChatGptAccountStatus {
  signedIn: boolean
  /** Signed in and allowed to use the plan: models can be called. */
  planEnabled: boolean
  email: string
  /** The owner agreed to the current notice, and when. */
  consent: { agreedAt: string } | null
  /** The owner has seen "You're using your ChatGPT plan" after the first sign-in. */
  welcomed: boolean
  /** A registration is kept from an earlier sign-in: the next one continues with that account. */
  registered: { email: string } | null
  /** The plan's or the app's usage limit was reached, as the API last said. */
  limit: { code: string; message: string; at: string } | null
  login: LoginView | null
}

export interface ChatGptAccountOptions {
  /** The folder the account lives in. */
  dir: string
  fetch?: typeof fetch
  now?: () => number
  /** One line for the brain's output. */
  log?: (message: string) => void
  /** How long a sign-in waits for the browser. */
  callbackTimeoutMs?: number
  lockWaitMs?: number
  lockStaleMs?: number
}

interface Pending {
  id: string
  state: LoginState
  leg: 1 | 2
  attempt: AuthAttempt
  url: string
  port: number
  server: http.Server | undefined
  timer: NodeJS.Timeout | undefined
  /** The account being reauthorized; the new sign-in must be the same one. */
  previous: ChatGptCredentials | undefined
  /** A callback was taken for this leg: a second one is not. */
  landed: boolean
  errorCode?: string
  error?: string
  finished: Promise<void>
  finish: () => void
}

interface Registration {
  client_id: string
  email: string
  subject: string
}

function writePrivate(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`
  try {
    fs.writeFileSync(temporary, text, { mode: 0o600 })
    fs.renameSync(temporary, file)
  } catch (e) {
    fs.rmSync(temporary, { force: true })
    throw e
  }
}

function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function page(title: string, message: string, close: string): string {
  const escape = (text: string): string => text.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c] ?? c)
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escape(title)}</title></head><body style="font-family:sans-serif;margin:3em"><h1>${escape(title)}</h1><p>${escape(message)}</p><p>${escape(close)}</p></body></html>`
}

export class ChatGptAccount {
  readonly dir: string
  private readonly opts: ChatGptAccountOptions
  private cached: { credentials: ChatGptCredentials | undefined; stamp: string } | undefined
  private refreshing: Promise<ChatGptCredentials> | undefined
  private login: Pending | undefined
  private limit: ChatGptAccountStatus['limit'] = null
  private pausedUntil = 0
  private starting: Promise<LoginView> | undefined

  constructor(opts: ChatGptAccountOptions) {
    this.opts = opts
    this.dir = opts.dir
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  private log(message: string): void {
    this.opts.log?.(message)
  }

  private get http(): AuthHttp {
    return { fetch: this.opts.fetch, log: (message) => this.log(`[chatgpt] ${message}`) }
  }

  private file(name: string): string {
    return path.join(this.dir, name)
  }

  // ── What is on disk ──

  /** This installation's ext_agent_host_id: made once, before the first sign-in, and kept across sign-outs. */
  hostId(): string {
    const file = this.file('host-id')
    try {
      const existing = fs.readFileSync(file, 'utf8').trim()
      if (existing.length > 0) return existing
    } catch {
      /* none yet */
    }
    const created = newHostId()
    writePrivate(file, `${created}\n`)
    return created
  }

  /** The saved account, read again whenever another process has written the file. */
  credentials(): ChatGptCredentials | undefined {
    const file = this.file('credentials.json')
    let stamp = ''
    try {
      const stat = fs.statSync(file)
      stamp = `${stat.mtimeMs}:${stat.size}:${stat.ino}`
    } catch {
      /* no file: signed out */
    }
    if (this.cached?.stamp !== stamp) {
      const credentials = stamp === '' ? undefined : parseCredentials(readJsonFile(file))
      if (stamp !== '' && !credentials) this.log(`${file} is not a usable credential record; it is ignored`)
      this.cached = { credentials, stamp }
    }
    return this.cached.credentials
  }

  private save(credentials: ChatGptCredentials): void {
    writePrivate(this.file('credentials.json'), `${JSON.stringify(credentials, null, 2)}\n`)
    this.cached = undefined
  }

  private forget(): void {
    fs.rmSync(this.file('credentials.json'), { force: true })
    this.cached = undefined
  }

  private registration(): Registration | undefined {
    const raw = readJsonFile(this.file('registration.json'))
    if (!isRecord(raw) || typeof raw.client_id !== 'string' || raw.client_id.length === 0) return undefined
    return { client_id: raw.client_id, email: typeof raw.email === 'string' ? raw.email : '', subject: typeof raw.subject === 'string' ? raw.subject : '' }
  }

  private register(registration: Registration): void {
    writePrivate(this.file('registration.json'), `${JSON.stringify(registration, null, 2)}\n`)
  }

  private consentRecord(): { agreedAt: string; welcomedAt?: string } | undefined {
    const raw = readJsonFile(this.file('consent.json'))
    if (!isRecord(raw) || raw.notice !== NOTICE_VERSION || typeof raw.agreedAt !== 'string') return undefined
    return { agreedAt: raw.agreedAt, ...(typeof raw.welcomedAt === 'string' ? { welcomedAt: raw.welcomedAt } : {}) }
  }

  /** Records that the owner agreed to the notice shown on the panel. */
  agree(): void {
    if (this.consentRecord()) return
    writePrivate(this.file('consent.json'), `${JSON.stringify({ notice: NOTICE_VERSION, agreedAt: new Date(this.now()).toISOString() }, null, 2)}\n`)
  }

  /** Records that the owner has seen the confirmation shown after the first sign-in. */
  welcomed(): void {
    const consent = this.consentRecord()
    if (!consent || consent.welcomedAt) return
    writePrivate(this.file('consent.json'), `${JSON.stringify({ notice: NOTICE_VERSION, agreedAt: consent.agreedAt, welcomedAt: new Date(this.now()).toISOString() }, null, 2)}\n`)
  }

  status(): ChatGptAccountStatus {
    const credentials = this.credentials()
    const consent = this.consentRecord()
    const registration = this.registration()
    return {
      signedIn: credentials !== undefined,
      planEnabled: credentials !== undefined && planEnabled(credentials),
      email: credentials?.email ?? '',
      consent: consent ? { agreedAt: consent.agreedAt } : null,
      welcomed: consent?.welcomedAt !== undefined,
      registered: registration ? { email: registration.email } : null,
      limit: this.limit,
      login: this.login ? this.view(this.login) : null,
    }
  }

  /** The secrets of the saved account, for a store that removes them from text before keeping it. */
  secrets(): string[] {
    const c = this.credentials()
    return c ? [c.access_token, c.refresh_token, c.id_token].filter((s) => s.length > 0) : []
  }

  noteLimit(code: string, message: string): void {
    this.limit = { code, message, at: new Date(this.now()).toISOString() }
    this.pausedUntil = this.now() + LIMIT_PAUSE_MS
  }

  /** The limit last reached while requests are paused for it; undefined once one may be tried again. */
  pausedFor(): { code: string; message: string; until: number } | undefined {
    return this.limit && this.now() < this.pausedUntil ? { code: this.limit.code, message: this.limit.message, until: this.pausedUntil } : undefined
  }

  clearLimit(): void {
    this.limit = null
    this.pausedUntil = 0
  }

  // ── Tokens ──

  private expiring(c: ChatGptCredentials): boolean {
    return this.now() >= expiresAt(c) - REFRESH_MARGIN_MS
  }

  /** The access token for a request, refreshed first when it is about to expire. */
  async bearer(): Promise<string> {
    const current = this.credentials()
    if (!current) throw new ChatGptAuthError('signed_out', 'not signed in to ChatGPT')
    if (!planEnabled(current)) throw new ChatGptAuthError('plan_not_granted', 'signed in to ChatGPT, but using the plan was not allowed')
    if (!this.expiring(current)) return current.access_token
    // Not before the time the token response named, while the token still works
    const earliest = earliestRefreshAt(current)
    if (earliest !== undefined && this.now() < earliest && this.now() < expiresAt(current)) return current.access_token
    try {
      return (await this.refresh(undefined)).access_token
    } catch (e) {
      // The refresh could not be asked (network, an outage at OpenAI): the token is good until it expires
      if (e instanceof ChatGptAuthError && !e.terminal && e.code !== 'signed_out' && this.now() < expiresAt(current) && this.credentials()?.access_token === current.access_token) return current.access_token
      throw e
    }
  }

  /** The access token to try again with after the API refused `rejected` with a 401: refreshed whatever its stated expiry. */
  async bearerAfterRejection(rejected: string): Promise<string> {
    return (await this.refresh(rejected)).access_token
  }

  /** One refresh at a time in this process: callers that find one running await the same one. */
  private refresh(rejected: string | undefined): Promise<ChatGptCredentials> {
    this.refreshing ??= this.refreshOnce(rejected).finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  private async refreshOnce(rejected: string | undefined): Promise<ChatGptCredentials> {
    const release = await this.lock()
    try {
      // Another process may have refreshed while this one waited: its tokens are the ones to use
      this.cached = undefined
      const current = this.credentials()
      if (!current) throw new ChatGptAuthError('signed_out', 'not signed in to ChatGPT')
      const usable = rejected === undefined ? !this.expiring(current) : current.access_token !== rejected && !this.expiring(current)
      if (usable) return current
      let refreshed: ChatGptCredentials
      try {
        refreshed = await refreshTokens(this.http, current, () => this.now())
      } catch (e) {
        if (e instanceof ChatGptAuthError && e.terminal && this.still(current)) {
          // The session is over (expired, revoked, or the app was disconnected in ChatGPT's settings)
          this.forget()
          this.log(`[chatgpt] the sign-in can no longer be renewed (${e.code}); sign in again on the panel`)
        }
        throw e
      }
      // Signed out, or signed in anew, while the refresh was under way: what it brought belongs to no one
      if (!this.still(current)) throw new ChatGptAuthError('signed_out', 'the ChatGPT sign-in changed while its token was being renewed')
      this.save(refreshed)
      return refreshed
    } finally {
      release()
    }
  }

  /** Whether the record on disk is still the one `current` was read from. */
  private still(current: ChatGptCredentials): boolean {
    this.cached = undefined
    return this.credentials()?.refresh_token === current.refresh_token
  }

  /**
   * Takes the lock file, waiting for another process to let go of it. The file holds its owner's mark, and only the
   * owner removes it. A lock left by a dead process is taken over, one process at a time: whoever holds the takeover
   * file looks at the lock's age again before removing it, so a lock just taken by another is never removed.
   */
  private async lock(): Promise<() => void> {
    const file = this.file('refresh.lock')
    const takeover = `${file}.takeover`
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 })
    const stale = this.opts.lockStaleMs ?? LOCK_STALE_MS
    const deadline = Date.now() + (this.opts.lockWaitMs ?? LOCK_WAIT_MS)
    const mark = `${process.pid}:${crypto.randomBytes(8).toString('hex')}\n`
    const old = (path_: string): boolean => {
      try {
        return Date.now() - fs.statSync(path_).mtimeMs > stale
      } catch {
        return false
      }
    }
    for (;;) {
      try {
        fs.writeFileSync(file, mark, { flag: 'wx', mode: 0o600 })
        return () => {
          try {
            if (fs.readFileSync(file, 'utf8') === mark) fs.rmSync(file, { force: true })
          } catch {
            /* already gone */
          }
        }
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      }
      if (old(file)) {
        try {
          fs.writeFileSync(takeover, mark, { flag: 'wx', mode: 0o600 })
          try {
            if (old(file)) fs.rmSync(file, { force: true })
          } finally {
            fs.rmSync(takeover, { force: true })
          }
          continue
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
          // Another process is taking it over; a takeover file left by one that died is removed
          if (old(takeover)) fs.rmSync(takeover, { force: true })
        }
      }
      if (Date.now() > deadline) throw new ChatGptAuthError('network', "another process has been refreshing the ChatGPT sign-in for too long; this request did not wait for it")
      await sleep(LOCK_POLL_MS)
    }
  }

  // ── Sign-in ──

  private view(login: Pending): LoginView {
    const open = login.state === 'pending'
    return {
      id: login.id,
      state: login.state,
      leg: login.leg,
      ...(open ? { url: login.url, redirect: login.attempt.redirect, port: login.port } : {}),
      listening: open && login.server !== undefined,
      ...(login.errorCode ? { errorCode: login.errorCode } : {}),
      ...(login.error ? { error: login.error } : {}),
    }
  }

  /**
   * Begins a sign-in and returns the page to open. One sign-in runs at a time: a second call returns the one under
   * way. `fresh` registers the app anew, for another ChatGPT account than the one kept from before.
   */
  startLogin(opts: { fresh?: boolean } = {}): Promise<LoginView> {
    this.starting ??= this.begin(opts).finally(() => {
      this.starting = undefined
    })
    return this.starting
  }

  private async begin(opts: { fresh?: boolean }): Promise<LoginView> {
    if (this.login && (this.login.state === 'pending' || this.login.state === 'exchanging')) return this.view(this.login)
    if (!this.consentRecord()) throw new ChatGptAuthError('consent_required', 'the notice has not been agreed to')
    const previous = opts.fresh ? undefined : this.credentials()
    const clientId = opts.fresh ? undefined : this.registration()?.client_id
    let resolve = (): void => {}
    const finished = new Promise<void>((r) => {
      resolve = r
    })
    const login: Pending = {
      id: crypto.randomBytes(8).toString('hex'),
      state: 'pending',
      leg: 1,
      attempt: undefined as unknown as AuthAttempt,
      url: '',
      port: 0,
      server: undefined,
      timer: undefined,
      previous,
      landed: false,
      finished,
      finish: resolve,
    }
    this.login = login
    try {
      await this.openLeg(login, { clientId, previous })
    } catch (e) {
      if (this.login === login) this.login = undefined
      throw e
    }
    return this.view(login)
  }

  /** Starts one leg: a listener on a free port, a fresh state, nonce and verifier, and the page for it. */
  private async openLeg(login: Pending, opts: { clientId?: string | undefined; previous?: ChatGptCredentials | undefined }): Promise<void> {
    this.closeLeg(login)
    const server = http.createServer((req, res) => this.answer(login, req, res))
    let port: number
    try {
      port = await new Promise<number>((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, CALLBACK_HOST, () => {
          const address = server.address()
          resolve(typeof address === 'object' && address ? address.port : 0)
        })
      })
      server.unref()
      login.server = server
    } catch (e) {
      // Cannot listen here: the owner can still paste the address. The port only has to be one nothing answers on
      this.log(`[chatgpt] could not listen on ${CALLBACK_HOST} for the sign-in (${errorText(e)}); the address has to be pasted on the panel`)
      port = 1455
      login.server = undefined
    }
    // Given up while the listener was opening
    if (login.state === 'cancelled') {
      this.closeLeg(login)
      return
    }
    login.port = port
    login.landed = false
    login.attempt = newAttempt({ redirect: redirectUri(port), hostId: this.hostId(), clientId: opts.clientId, previous: opts.previous })
    login.url = authorizeUrl(login.attempt)
    login.state = 'pending'
    this.log(`[chatgpt] sign-in leg ${login.leg} waits on ${login.attempt.redirect}; client_id ${isRegistering(login.attempt) ? 'dynamic_agent_client (first registration)' : login.attempt.clientId}`)
    login.timer = setTimeout(() => {
      if (login.state === 'pending' && !login.landed) void this.fail(login, new ChatGptAuthError('timeout', 'the browser did not come back in time'))
    }, this.opts.callbackTimeoutMs ?? CALLBACK_TIMEOUT_MS)
    login.timer.unref()
  }

  private closeLeg(login: Pending): void {
    if (login.timer) clearTimeout(login.timer)
    login.timer = undefined
    const server = login.server
    login.server = undefined
    if (server) {
      server.close()
      server.closeAllConnections()
    }
  }

  /**
   * The callback address's answers. Exactly one GET on the callback path whose state is this attempt's completes
   * the sign-in; every other request (a favicon, a prefetch, a repeat) is answered without touching it.
   */
  private answer(login: Pending, req: http.IncomingMessage, res: http.ServerResponse): void {
    const t = translator('server', languageOf(req.headers['accept-language'], defaultLanguage()))
    const title = AGENT_NAME
    const close = t(N_('You can close this tab and go back to the panel.'))
    const respond = (status: number, message: string): void => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'close' })
      res.end(page(title, message, close))
    }
    // A request line a URL cannot be made of (`GET //`) is answered like any other stray request
    let url: URL | undefined
    try {
      url = new URL(req.url ?? '/', `http://${CALLBACK_HOST}`)
    } catch {
      url = undefined
    }
    if (!url || req.method !== 'GET' || url.pathname !== CALLBACK_PATH) {
      respond(404, t(N_('This is not the sign-in page.')))
      return
    }
    const callback = parseCallback(url.searchParams)
    if (!stateMatches(callback, login.attempt)) {
      respond(400, t(N_('This sign-in link belongs to another attempt. Go back to the panel and sign in again.')))
      return
    }
    if (login.landed || login.state !== 'pending') {
      respond(404, t(N_('This sign-in was already received.')))
      return
    }
    respond(200, callback.error.length === 0 ? t(N_('Sign-in received.')) : t(N_('Sign-in was not completed.')))
    void this.land(login, callback)
  }

  /**
   * Finishes the sign-in from the address the owner's browser ended on, pasted into the panel: for when the browser
   * is on another machine than the brain, where the callback address reaches nothing.
   */
  async completeLogin(pasted: string): Promise<LoginView> {
    const login = this.login
    if (!login || login.state !== 'pending') throw new ChatGptAuthError('no_login', 'no sign-in is waiting')
    const callback = parsePastedCallback(pasted, login.attempt)
    if (!callback) throw new ChatGptAuthError('not_callback', `that is not the address of this sign-in: it starts with ${login.attempt.redirect}`)
    if (!stateMatches(callback, login.attempt)) throw new ChatGptAuthError('state_mismatch', 'that address belongs to another sign-in attempt')
    if (login.landed) throw new ChatGptAuthError('no_login', 'this sign-in was already received')
    await this.land(login, callback)
    return this.view(login)
  }

  /** Waits until the sign-in under way is over (done, failed or cancelled); for tests. */
  async loginFinished(): Promise<void> {
    await this.login?.finished
  }

  private async land(login: Pending, callback: AuthCallback): Promise<void> {
    login.landed = true
    login.state = 'exchanging'
    if (login.timer) clearTimeout(login.timer)
    this.log(`[chatgpt] sign-in callback received: ${callback.error.length > 0 ? `error ${callback.error}` : 'code'}, client_id ${callback.clientId.length > 0 ? 'present' : 'absent'}`)
    const attempt = login.attempt
    try {
      const clientId = checkCallback(callback, attempt)
      // A one-time code can still fail after the registration succeeded: keep the issued id first
      if (isRegistering(attempt)) this.register({ client_id: clientId, email: '', subject: '' })
      const body = await exchangeCode(this.http, attempt, clientId, callback.code)
      const claims = verifyIdToken(typeof body.id_token === 'string' ? body.id_token : '', await fetchJwks(this.http), clientId, attempt.nonce, this.now())
      if (login.previous && claims.sub !== login.previous.subject) throw new ChatGptAuthError('account_mismatch', 'the browser signed in to a different ChatGPT account')
      const credentials = credentialsFromTokenResponse(body, claims, clientId, this.hostId(), this.now())
      if (login.state !== 'exchanging') return
      // Not while another bot's brain is renewing the previous sign-in's token
      const release = await this.lock()
      try {
        this.save(credentials)
      } finally {
        release()
      }
      this.register({ client_id: clientId, email: credentials.email, subject: credentials.subject })
      this.clearLimit()
      this.closeLeg(login)
      if (planEnabled(credentials)) {
        login.state = 'done'
        this.log('[chatgpt] signed in; the plan may be used')
      } else {
        login.state = 'failed'
        login.errorCode = 'plan_not_granted'
        login.error = 'signed in, but using the ChatGPT plan was not allowed'
        this.log('[chatgpt] signed in, but the token response does not grant plan use')
      }
      login.finish()
    } catch (e) {
      await this.fail(login, e)
    }
  }

  private async fail(login: Pending, e: unknown): Promise<void> {
    if (login.state === 'cancelled') return
    const error = e instanceof ChatGptAuthError ? e : new ChatGptAuthError('internal', errorText(e))
    const registered = this.registration()?.client_id
    if (login.leg === 1 && isRegistering(login.attempt) && error.code === 'invalid_grant' && registered) {
      // The registration callback's code was refused: the returning authorization under the issued client id is the
      // leg that yields tokens (OpenAI's guide: "discard that code and start a fresh authorization with the issued
      // client ID retained for this attempt")
      this.log("[chatgpt] the registration leg's code was refused; starting the returning authorization")
      login.leg = 2
      try {
        await this.openLeg(login, { clientId: registered })
        return
      } catch (inner) {
        this.closeLeg(login)
        login.state = 'failed'
        login.errorCode = 'internal'
        login.error = errorText(inner)
        login.finish()
        return
      }
    }
    this.closeLeg(login)
    login.state = 'failed'
    if (login.leg === 2 && (error.code === 'access_denied' || error.code === 'timeout')) {
      // A registration whose code was refused, then a returning leg the account could not complete: the plan does
      // not include use in other apps (seen on a Free account, which is shown the upgrade page instead)
      login.errorCode = 'plan_required'
      login.error = `this ChatGPT plan does not include using it in other apps (${error.message})`
    } else {
      login.errorCode = error.code === 'access_denied' ? 'declined' : error.code
      login.error = error.message
    }
    this.log(`[chatgpt] sign-in failed (leg ${login.leg}): ${login.errorCode}: ${login.error}`)
    login.finish()
  }

  /** Gives up the sign-in under way, or clears one that is over. */
  cancelLogin(): void {
    const login = this.login
    if (!login) return
    this.login = undefined
    if (login.state === 'pending' || login.state === 'exchanging') {
      login.state = 'cancelled'
      this.closeLeg(login)
      login.finish()
    }
  }

  /**
   * Signs out for every bot that shares this folder: ends the renewable session at OpenAI and removes the tokens.
   * The registration and the host id stay for a later sign-in. `revoked` is false when OpenAI did not confirm; the
   * owner can then disconnect the app in ChatGPT's settings.
   */
  async signOut(): Promise<{ revoked: boolean }> {
    this.cancelLogin()
    // Under the lock: a refresh under way in another bot's brain finishes first, so that what is revoked and removed
    // is the latest token set and nothing writes one back afterwards
    const release = await this.lock().catch(() => undefined)
    let revoked: boolean
    try {
      this.cached = undefined
      const saved = this.credentials()
      revoked = saved === undefined || (await revokeTokens(this.http, saved))
      this.forget()
    } finally {
      release?.()
    }
    this.clearLimit()
    this.log(`[chatgpt] signed out${revoked ? '' : '; OpenAI did not confirm the end of the session'}`)
    return { revoked }
  }

  /** Stops listening; for the end of the process and of tests. */
  close(): void {
    this.cancelLogin()
  }
}

let shared: ChatGptAccount | undefined

/** Sets the account this process's ChatGPT models use (main.ts, once, with the squad's shared folder). */
export function useChatGptAccount(account: ChatGptAccount | undefined): void {
  shared = account
}

export function chatGptAccount(): ChatGptAccount | undefined {
  return shared
}
