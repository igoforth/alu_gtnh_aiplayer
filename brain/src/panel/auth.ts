// Authentication for the panel: password login, signed session cookie, login rate limit, Origin check for writes.

import crypto from 'node:crypto'
import type http from 'node:http'

export const SESSION_COOKIE = 'aiplayer_session'

/**
 * What this panel's session cookie is called. Browsers store cookies by host name, regardless of port: if two panels
 * on one machine (one for the test server, one for production) used the same name, logging in to one would overwrite
 * the other's session. So the name includes the port the browser accesses.
 */
export function sessionCookieName(req: http.IncomingMessage): string {
  const host = typeof req.headers.host === 'string' ? req.headers.host : ''
  const port = /:(\d{1,5})$/.exec(host)?.[1] ?? String(req.socket?.localPort ?? '')
  return port ? `${SESSION_COOKIE}_${port}` : SESSION_COOKIE
}
export const SESSION_TTL_MS = 30 * 24 * 3600 * 1000

function sign(secret: string, password: string, expires: number): string {
  // The password is part of the secret: changing it invalidates all old sessions
  return crypto.createHmac('sha256', `${secret}\n${password}`).update(`session:${expires}`).digest('base64url')
}

export function safeEqual(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest()
  const hb = crypto.createHash('sha256').update(b).digest()
  return crypto.timingSafeEqual(ha, hb)
}

export function checkPassword(given: unknown, expected: string): boolean {
  return typeof given === 'string' && expected.length > 0 && safeEqual(given, expected)
}

/** Sessions are stateless: cookie value = expiry.signature. No new login is needed after the brain restarts. */
export function createSessionValue(secret: string, password: string, now: number): string {
  const expires = now + SESSION_TTL_MS
  return `${expires}.${sign(secret, password, expires)}`
}

export function verifySessionValue(value: string | undefined, secret: string, password: string, now: number): boolean {
  if (!value) return false
  const dot = value.indexOf('.')
  if (dot <= 0) return false
  const expires = Number(value.slice(0, dot))
  if (!Number.isSafeInteger(expires) || expires <= now) return false
  return safeEqual(value.slice(dot + 1), sign(secret, password, expires))
}

export function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  if (!header) return out
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq <= 0) continue
    const name = part.slice(0, eq).trim()
    if (name.length > 0 && !(name in out)) out[name] = part.slice(eq + 1).trim()
  }
  return out
}

export function sessionCookie(value: string, opts: { secure: boolean; clear?: boolean; name?: string }): string {
  const attrs = [
    `${opts.name ?? SESSION_COOKIE}=${opts.clear ? '' : value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${opts.clear ? 0 : Math.floor(SESSION_TTL_MS / 1000)}`,
  ]
  if (opts.secure) attrs.push('Secure')
  return attrs.join('; ')
}

/**
 * Writes must carry an Origin that matches the request's Host (same-origin requests from a browser always do).
 * Requests from pages on other sites have a different Origin; command-line scripts have to send this header
 * themselves.
 */
export function originAllowed(req: http.IncomingMessage): boolean {
  const origin = req.headers.origin
  const host = req.headers.host
  if (typeof origin !== 'string' || typeof host !== 'string') return false
  try {
    return new URL(origin).host.toLowerCase() === host.toLowerCase()
  } catch {
    return false
  }
}

/**
 * The game server's mod relays the panel to players it lets in, through the game connection. Its requests carry this
 * key in place of a session, the player's name, and whether that player has to be one of the bot's owners.
 */
export const TUNNEL_KEY_HEADER = 'x-aiplayer-tunnel-key'
export const TUNNEL_PLAYER_HEADER = 'x-aiplayer-tunnel-player'
export const TUNNEL_OWNER_HEADER = 'x-aiplayer-tunnel-owner'

/**
 * The key both ends work out from the bridge token the mod gave this brain on standard input. That token exists only
 * in the two processes' memory, so nothing else can make the key.
 */
export function tunnelKey(bridgeToken: string): string {
  return crypto.createHmac('sha256', bridgeToken).update('aiplayer panel tunnel').digest('base64url')
}

/** Login rate limit: 5 wrong passwords in a row from the same source lock it for 60 seconds. */
export class LoginLimiter {
  private readonly failures = new Map<string, { count: number; lockedUntil: number }>()
  private readonly maxFailures: number
  private readonly lockMs: number

  constructor(maxFailures = 5, lockMs = 60_000) {
    this.maxFailures = maxFailures
    this.lockMs = lockMs
  }

  /** How many ms until the next try is allowed; 0 means now. */
  retryAfter(key: string, now: number): number {
    const f = this.failures.get(key)
    return f && f.lockedUntil > now ? f.lockedUntil - now : 0
  }

  fail(key: string, now: number): void {
    const f = this.failures.get(key) ?? { count: 0, lockedUntil: 0 }
    f.count++
    if (f.count >= this.maxFailures) {
      f.count = 0
      f.lockedUntil = now + this.lockMs
    }
    this.failures.set(key, f)
    if (this.failures.size > 1000) this.failures.delete(this.failures.keys().next().value as string)
  }

  succeed(key: string): void {
    this.failures.delete(key)
  }
}
