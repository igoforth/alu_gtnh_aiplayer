// Sign in with ChatGPT: OpenAI's flow for open-source apps that run on the user's own machine
// (developers.openai.com/siwc/token-sharing-open-source, read 2026-12-23). An OIDC authorization-code grant with PKCE
// and no client secret:
//   - the first sign-in registers this app for the account: client_id `dynamic_agent_client`, the app's own name as
//     agent_name_hint and this installation's ext_agent_host_id; the callback returns the issued client id
//     (`oaiapp_…`), which every later request uses;
//   - the redirect is an HTTP loopback address, http://127.0.0.1:<port>/auth/callback, byte for byte the same in the
//     authorization request and in the code exchange; only the port may differ between attempts;
//   - the ID token is verified against OpenAI's published keys (RS256, issuer, audience, expiry, nonce);
//   - the token response's scopes say whether the plan may be used (`chatgpt.tokens.use.direct`);
//   - access tokens last an hour, refresh tokens thirty days and are replaced on every refresh.
// This file is the protocol only: what is sent and what is checked. Who is signed in and where it is kept is
// chatgpt-account.ts.
//
// Nothing here logs or returns a token, a code or a verifier in an error message.

import crypto from 'node:crypto'
import { isRecord } from '../util.ts'

export const ISSUER = 'https://auth.openai.com'
export const AUTHORIZE_URL = 'https://auth.openai.com/api/accounts/authorize'
export const TOKEN_URL = 'https://auth.openai.com/api/accounts/oauth/token'
export const REVOKE_URL = 'https://auth.openai.com/api/accounts/oauth/revoke'
export const JWKS_URL = 'https://auth.openai.com/.well-known/jwks.json'
export const RESOURCE = 'https://api.openai.com/v1'
export const REGISTRATION_CLIENT_ID = 'dynamic_agent_client'
/** The app's own name, the same on every installation (the terms: "Use your app's own name during sign-in"). */
export const AGENT_NAME = 'Alu AI Player'
export const CALLBACK_HOST = '127.0.0.1'
export const CALLBACK_PATH = '/auth/callback'
export const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
export const SCOPES = ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', PLAN_SCOPE] as const
const HTTP_TIMEOUT_MS = 30_000

/** Refresh errors that mean the token set is unusable and the owner signs in again. */
const TERMINAL_REFRESH_CODES = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused'])

/** A sign-in or refresh that cannot go on; `code` is the machine-readable reason. */
export class ChatGptAuthError extends Error {
  code: string
  status?: number

  constructor(code: string, message: string, opts: { status?: number; cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause })
    this.name = 'ChatGptAuthError'
    this.code = code
    if (opts.status !== undefined) this.status = opts.status
  }

  /** The token set is unusable: clear it and sign in again. */
  get terminal(): boolean {
    return TERMINAL_REFRESH_CODES.has(this.code)
  }
}

export function base64Url(data: Buffer): string {
  return data.toString('base64url')
}

/** A PKCE verifier and its S256 challenge. */
export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(crypto.randomBytes(48))
  return { verifier, challenge: base64Url(crypto.createHash('sha256').update(verifier, 'ascii').digest()) }
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a)
  const y = Buffer.from(b)
  return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/** A new ext_agent_host_id: an opaque UUID URN, one per installation. */
export function newHostId(): string {
  return `urn:uuid:${crypto.randomUUID()}`
}

export function redirectUri(port: number): string {
  return `http://${CALLBACK_HOST}:${port}${CALLBACK_PATH}`
}

/** One signed-in ChatGPT account, in the record shape OpenAI's guide gives. */
export interface ChatGptCredentials {
  email: string
  issuer: string
  subject: string
  client_id: string
  ext_agent_host_id: string
  id_token: string
  access_token: string
  refresh_token: string
  token_type: string
  expires_in: number
  scopes: string[]
  /** When this token response was received, ISO 8601 UTC. */
  saved_at: string
  /** The token response's earliest_refresh_at, as it came. */
  earliest_refresh_at?: string | number
}

export function planEnabled(c: ChatGptCredentials): boolean {
  return c.scopes.includes(PLAN_SCOPE)
}

/** When the access token expires, ms since the epoch; 0 when saved_at cannot be read, so that it counts as expired. */
export function expiresAt(c: ChatGptCredentials): number {
  const saved = Date.parse(c.saved_at)
  return Number.isNaN(saved) ? 0 : saved + c.expires_in * 1000
}

/** The earliest time a refresh is accepted, ms since the epoch; undefined when the response gave none we can read. */
export function earliestRefreshAt(c: ChatGptCredentials): number | undefined {
  const raw = c.earliest_refresh_at
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e11 ? raw : raw * 1000
  if (typeof raw === 'string' && raw.length > 0) {
    const numeric = Number(raw)
    if (Number.isFinite(numeric)) return numeric > 1e11 ? numeric : numeric * 1000
    const parsed = Date.parse(raw)
    if (!Number.isNaN(parsed)) return parsed
  }
  return undefined
}

/** A credential record read from a file; undefined when it is not one. */
export function parseCredentials(raw: unknown): ChatGptCredentials | undefined {
  if (!isRecord(raw)) return undefined
  const need = (key: string): string | undefined => (typeof raw[key] === 'string' && raw[key].length > 0 ? raw[key] : undefined)
  const subject = need('subject')
  const clientId = need('client_id')
  const access = need('access_token')
  const refresh = need('refresh_token')
  const savedAt = need('saved_at')
  if (!subject || !clientId || !access || !refresh || !savedAt || typeof raw.expires_in !== 'number') return undefined
  const out: ChatGptCredentials = {
    email: typeof raw.email === 'string' ? raw.email : '',
    issuer: typeof raw.issuer === 'string' ? raw.issuer : ISSUER,
    subject,
    client_id: clientId,
    ext_agent_host_id: typeof raw.ext_agent_host_id === 'string' ? raw.ext_agent_host_id : '',
    id_token: typeof raw.id_token === 'string' ? raw.id_token : '',
    access_token: access,
    refresh_token: refresh,
    token_type: typeof raw.token_type === 'string' && raw.token_type.length > 0 ? raw.token_type : 'Bearer',
    expires_in: raw.expires_in,
    scopes: Array.isArray(raw.scopes) ? raw.scopes.filter((s): s is string => typeof s === 'string') : [],
    saved_at: savedAt,
  }
  if (typeof raw.earliest_refresh_at === 'string' || typeof raw.earliest_refresh_at === 'number') out.earliest_refresh_at = raw.earliest_refresh_at
  return out
}

/** One authorization attempt's secrets and the registration it belongs to. */
export interface AuthAttempt {
  state: string
  nonce: string
  verifier: string
  challenge: string
  redirect: string
  /** `dynamic_agent_client` for a first registration, else the issued client id. */
  clientId: string
  hostId: string
  /**
   * Of a reauthorization of a saved account: its email, to pick the account. The flow also takes the saved ID token
   * as id_token_hint, which skips the account selector; it is left out because the address is handed to the owner
   * through the panel, and a token does not go that way.
   */
  loginHint?: string
  /** Asks for the consent screen again: for an account that signed in without granting plan use. */
  reconsent?: boolean
}

export function isRegistering(attempt: AuthAttempt): boolean {
  return attempt.clientId === REGISTRATION_CLIENT_ID
}

export function newAttempt(opts: { redirect: string; hostId: string; clientId?: string | undefined; previous?: ChatGptCredentials | undefined }): AuthAttempt {
  const { verifier, challenge } = pkcePair()
  const previous = opts.previous
  return {
    state: base64Url(crypto.randomBytes(24)),
    nonce: base64Url(crypto.randomBytes(24)),
    verifier,
    challenge,
    redirect: opts.redirect,
    clientId: previous?.client_id ?? (opts.clientId && opts.clientId !== REGISTRATION_CLIENT_ID ? opts.clientId : REGISTRATION_CLIENT_ID),
    hostId: opts.hostId,
    ...(previous?.email ? { loginHint: previous.email } : {}),
    ...(previous && !planEnabled(previous) ? { reconsent: true } : {}),
  }
}

/** The address the browser opens. It holds no credential: the verifier stays here, and only its hash is in it. */
export function authorizeUrl(attempt: AuthAttempt): string {
  const query = new URLSearchParams({
    client_id: attempt.clientId,
    ext_agent_host_id: attempt.hostId,
    response_type: 'code',
    redirect_uri: attempt.redirect,
    scope: SCOPES.join(' '),
    resource: RESOURCE,
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge_method: 'S256',
    code_challenge: attempt.challenge,
  })
  if (isRegistering(attempt)) query.set('agent_name_hint', AGENT_NAME)
  else {
    if (attempt.loginHint) query.set('login_hint', attempt.loginHint)
    if (attempt.reconsent) query.set('prompt', 'consent')
  }
  return `${AUTHORIZE_URL}?${query.toString()}`
}

/** What the browser brought back to the callback address. */
export interface AuthCallback {
  code: string
  state: string
  clientId: string
  error: string
  errorDescription: string
}

export function parseCallback(query: URLSearchParams): AuthCallback {
  const first = (name: string): string => query.get(name) ?? ''
  return { code: first('code'), state: first('state'), clientId: first('client_id'), error: first('error'), errorDescription: first('error_description') }
}

/**
 * A callback the owner pasted: the whole address the browser ended on, or just its query. undefined when it is not
 * this attempt's callback address (another host, port or path).
 */
export function parsePastedCallback(pasted: string, attempt: AuthAttempt): AuthCallback | undefined {
  const text = pasted.trim()
  if (text.length === 0) return undefined
  if (/^https?:\/\//i.test(text)) {
    let url: URL
    try {
      url = new URL(text)
    } catch {
      return undefined
    }
    const expected = new URL(attempt.redirect)
    if (url.origin !== expected.origin || url.pathname !== expected.pathname) return undefined
    return parseCallback(url.searchParams)
  }
  const query = new URLSearchParams(text.replace(/^[^?]*\?/, '').replace(/^\?/, ''))
  return query.has('state') ? parseCallback(query) : undefined
}

export function stateMatches(callback: AuthCallback, attempt: AuthAttempt): boolean {
  return sameText(callback.state, attempt.state)
}

/**
 * The client id the code exchange uses, once the callback passes: the state matches, no error came back, a
 * registration brought its issued id, and a reauthorization brought none or the same one.
 */
export function checkCallback(callback: AuthCallback, attempt: AuthAttempt): string {
  if (!stateMatches(callback, attempt)) throw new ChatGptAuthError('state_mismatch', 'the sign-in reply does not belong to this attempt')
  if (callback.error.length > 0) {
    throw new ChatGptAuthError(callback.error, `sign-in was not completed (${callback.error}${callback.errorDescription ? `: ${callback.errorDescription}` : ''})`)
  }
  if (callback.code.length === 0) throw new ChatGptAuthError('missing_code', 'the sign-in reply carries no code')
  if (isRegistering(attempt)) {
    if (callback.clientId.length === 0 || callback.clientId === REGISTRATION_CLIENT_ID) throw new ChatGptAuthError('incomplete_registration', 'registration did not return an issued client id')
    return callback.clientId
  }
  if (callback.clientId.length > 0 && callback.clientId !== attempt.clientId) throw new ChatGptAuthError('client_mismatch', 'the sign-in reply names another registration')
  return attempt.clientId
}

// ── ID token ──

function decodeJwtPart(part: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
  if (!isRecord(parsed)) throw new Error('not an object')
  return parsed
}

/** The ID token's claims once its RS256 signature, issuer, audience, expiry and nonce check out. */
export function verifyIdToken(token: string, jwks: unknown, clientId: string, nonce: string, now: number = Date.now()): Record<string, unknown> {
  const parts = token.split('.')
  if (parts.length !== 3) throw new ChatGptAuthError('invalid_id_token', 'the ID token is not a JWT')
  let header: Record<string, unknown>
  let payload: Record<string, unknown>
  try {
    header = decodeJwtPart(parts[0]!)
    payload = decodeJwtPart(parts[1]!)
  } catch {
    throw new ChatGptAuthError('invalid_id_token', 'the ID token is not a JWT')
  }
  if (header.alg !== 'RS256') throw new ChatGptAuthError('invalid_id_token', `the ID token's algorithm ${String(header.alg)} is not RS256`)
  const keys = isRecord(jwks) && Array.isArray(jwks.keys) ? jwks.keys : []
  const jwk = keys.find((k): k is Record<string, unknown> => isRecord(k) && k.kty === 'RSA' && k.kid === header.kid)
  if (!jwk) throw new ChatGptAuthError('unknown_key', 'the ID token is signed with a key OpenAI does not publish')
  let valid = false
  try {
    const key = crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e } as crypto.JsonWebKey, format: 'jwk' })
    valid = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`, 'ascii'), key, Buffer.from(parts[2]!, 'base64url'))
  } catch {
    valid = false
  }
  if (!valid) throw new ChatGptAuthError('invalid_signature', "the ID token's signature does not verify")
  if (payload.iss !== ISSUER) throw new ChatGptAuthError('invalid_issuer', `the ID token's issuer is not ${ISSUER}`)
  const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud]
  if (!audiences.includes(clientId)) throw new ChatGptAuthError('invalid_audience', "the ID token's audience is not this registration")
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= now) throw new ChatGptAuthError('expired_id_token', 'the ID token has expired')
  if (typeof payload.nonce !== 'string' || !sameText(payload.nonce, nonce)) throw new ChatGptAuthError('nonce_mismatch', "the ID token's nonce does not match this attempt")
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) throw new ChatGptAuthError('invalid_id_token', 'the ID token carries no subject')
  return payload
}

// ── Token endpoint ──

export interface AuthHttp {
  fetch?: typeof fetch | undefined
  signal?: AbortSignal | undefined
  /** One line for the brain's output: field names, status and error codes, never a token. */
  log?: ((message: string) => void) | undefined
}

async function request(http: AuthHttp, url: string, init: RequestInit, what: string): Promise<{ status: number; body: unknown }> {
  const doFetch = http.fetch ?? fetch
  const timeout = AbortSignal.timeout(HTTP_TIMEOUT_MS)
  try {
    const res = await doFetch(url, { ...init, redirect: 'manual', signal: http.signal ? AbortSignal.any([http.signal, timeout]) : timeout })
    const text = await res.text()
    let body: unknown
    try {
      body = text.length > 0 ? JSON.parse(text) : undefined
    } catch {
      body = text.slice(0, 200)
    }
    return { status: res.status, body }
  } catch (e) {
    throw new ChatGptAuthError('network', `${what} could not be reached: ${e instanceof Error ? e.message : String(e)}`, { cause: e })
  }
}

function postForm(http: AuthHttp, url: string, form: Record<string, string>, what: string): Promise<{ status: number; body: unknown }> {
  return request(http, url, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: new URLSearchParams(form).toString() }, what)
}

/** The reply's shape for the log: field names and the error code, never a token or a code. */
function describeTokenResponse(body: unknown): string {
  if (!isRecord(body)) return body === undefined ? 'no JSON' : 'JSON that is not an object'
  const parts = [`fields [${Object.keys(body).sort().join(', ')}]`]
  for (const name of ['error', 'error_description', 'scope', 'token_type', 'expires_in']) {
    if (body[name] !== undefined) parts.push(`${name}=${JSON.stringify(body[name])}`)
  }
  return parts.join(', ')
}

function tokenError(status: number, body: unknown): ChatGptAuthError {
  const fields = isRecord(body) ? body : {}
  // {error: 'code', error_description} is OAuth's; {error: {code, message}} is OpenAI's own shape
  const nested = isRecord(fields.error) ? fields.error : undefined
  const code = typeof fields.error === 'string' ? fields.error : typeof nested?.code === 'string' ? nested.code : ''
  const detail = [fields.error_description, nested?.message, fields.detail].find((v): v is string => typeof v === 'string' && v.length > 0) ?? (typeof body === 'string' ? body : '')
  return new ChatGptAuthError(code || `http_${status}`, `the token endpoint answered ${status}${code ? ` ${code}` : ''}${detail ? `: ${detail}` : ''}`, { status })
}

/**
 * Exchanges the authorization code: a form-encoded grant with the client id the callback named, the attempt's
 * verifier and the exact redirect URI the browser was sent to.
 */
export async function exchangeCode(http: AuthHttp, attempt: AuthAttempt, clientId: string, code: string): Promise<Record<string, unknown>> {
  const form = { grant_type: 'authorization_code', client_id: clientId, code, code_verifier: attempt.verifier, redirect_uri: attempt.redirect, resource: RESOURCE }
  http.log?.(`code exchange: POST ${TOKEN_URL}, parameters ${Object.keys(form).sort().join(', ')}, client_id ${clientId} (${isRegistering(attempt) ? 'issued by registration' : 'reauthorization'}), redirect_uri ${attempt.redirect}`)
  const { status, body } = await postForm(http, TOKEN_URL, form, 'the token endpoint')
  http.log?.(`code exchange answered ${status}: ${describeTokenResponse(body)}`)
  if (status !== 200) throw tokenError(status, body)
  if (!isRecord(body) || typeof body.access_token !== 'string' || body.access_token.length === 0) throw new ChatGptAuthError('invalid_token_response', 'the token endpoint answered without an access token')
  return body
}

function scopesOf(body: Record<string, unknown>): string[] | undefined {
  return typeof body.scope === 'string' && body.scope.trim().length > 0 ? body.scope.trim().split(/\s+/) : undefined
}

function earliest(body: Record<string, unknown>): Pick<ChatGptCredentials, 'earliest_refresh_at'> {
  const raw = body.earliest_refresh_at
  return typeof raw === 'string' || typeof raw === 'number' ? { earliest_refresh_at: raw } : {}
}

export function credentialsFromTokenResponse(body: Record<string, unknown>, claims: Record<string, unknown>, clientId: string, hostId: string, now: number = Date.now()): ChatGptCredentials {
  return {
    email: typeof claims.email === 'string' ? claims.email : '',
    issuer: ISSUER,
    subject: String(claims.sub),
    client_id: clientId,
    ext_agent_host_id: hostId,
    id_token: typeof body.id_token === 'string' ? body.id_token : '',
    access_token: String(body.access_token),
    refresh_token: typeof body.refresh_token === 'string' ? body.refresh_token : '',
    token_type: typeof body.token_type === 'string' && body.token_type.length > 0 ? body.token_type : 'Bearer',
    expires_in: typeof body.expires_in === 'number' ? body.expires_in : 3600,
    scopes: scopesOf(body) ?? [],
    saved_at: new Date(now).toISOString(),
    ...earliest(body),
  }
}

/**
 * The replacement token set: the access token, its expiry, the granted scopes and the rotated refresh token together.
 * A terminal error (ChatGptAuthError.terminal) means signing in again.
 */
export async function refreshTokens(http: AuthHttp, credentials: ChatGptCredentials, now: () => number = Date.now): Promise<ChatGptCredentials> {
  const { status, body } = await postForm(http, TOKEN_URL, { grant_type: 'refresh_token', client_id: credentials.client_id, refresh_token: credentials.refresh_token, resource: RESOURCE }, 'the token endpoint')
  http.log?.(`refresh answered ${status}: ${describeTokenResponse(body)}`)
  if (status !== 200) throw tokenError(status, body)
  if (!isRecord(body) || typeof body.access_token !== 'string' || body.access_token.length === 0) throw new ChatGptAuthError('invalid_token_response', 'the refresh answered without an access token')
  const { earliest_refresh_at: _previous, ...kept } = credentials
  return {
    ...kept,
    access_token: body.access_token,
    refresh_token: typeof body.refresh_token === 'string' && body.refresh_token.length > 0 ? body.refresh_token : credentials.refresh_token,
    id_token: typeof body.id_token === 'string' && body.id_token.length > 0 ? body.id_token : credentials.id_token,
    token_type: typeof body.token_type === 'string' && body.token_type.length > 0 ? body.token_type : credentials.token_type,
    expires_in: typeof body.expires_in === 'number' ? body.expires_in : 3600,
    scopes: scopesOf(body) ?? credentials.scopes,
    saved_at: new Date(now()).toISOString(),
    ...earliest(body),
  }
}

/** Ends the renewable session; true when OpenAI confirmed it (an already-invalid token also answers 200). */
export async function revokeTokens(http: AuthHttp, credentials: ChatGptCredentials): Promise<boolean> {
  try {
    const { status } = await postForm(http, REVOKE_URL, { token: credentials.refresh_token, token_type_hint: 'refresh_token', client_id: credentials.client_id }, 'the revocation endpoint')
    http.log?.(`revocation answered ${status}`)
    return status === 200
  } catch {
    return false
  }
}

export async function fetchJwks(http: AuthHttp): Promise<unknown> {
  const { status, body } = await request(http, JWKS_URL, { method: 'GET', headers: { accept: 'application/json' } }, "OpenAI's signing keys")
  if (status !== 200 || !isRecord(body)) throw new ChatGptAuthError('jwks_unavailable', `OpenAI's signing keys answered ${status}`)
  return body
}
