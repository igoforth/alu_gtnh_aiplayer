// A stand-in for OpenAI's sign-in and Responses endpoints, as a `fetch`: nothing here touches the network. It signs ID
// tokens with a key of its own and serves that key as the JWKS, answers the token endpoint from a queue, and answers
// /v1/responses with queued event streams or errors.

import crypto from 'node:crypto'
import { ISSUER, JWKS_URL, PLAN_SCOPE, REVOKE_URL, SCOPES, TOKEN_URL } from '../src/llm/chatgpt-auth.ts'
import type { ChatGptCredentials } from '../src/llm/chatgpt-auth.ts'

export const RESPONSES_URL = 'https://api.openai.com/v1/responses'
export const MODELS_URL = 'https://api.openai.com/v1/models'
export const ISSUED_CLIENT = 'oaiapp_test_0001'

type Json = Record<string, unknown>
export type Reply = Response | (() => Response)

export function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

/** An event stream as the API sends it: one `data:` line per event, a blank line between. */
export function sse(...events: Json[]): Response {
  return new Response(events.map((e) => `event: ${String(e.type)}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

export function apiError(status: number, code: string, message: string, param?: string, headers: Record<string, string> = {}): Response {
  return jsonResponse(status, { error: { code, message, ...(param !== undefined ? { param } : {}) } }, headers)
}

export function messageItem(text: string, extra: Json = {}): Json {
  return { id: 'msg_1', type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', annotations: [], text }], ...extra }
}

export function completed(output: Json[], usage: Json = { input_tokens: 20, output_tokens: 4, input_tokens_details: { cached_tokens: 8 } }, extra: Json = {}): Json {
  return { type: 'response.completed', response: { status: 'completed', model: 'gpt-test', output, usage, ...extra } }
}

/** A plain text answer: the item finished in the stream and repeated in response.completed. */
export function answer(text: string): Response {
  return sse({ type: 'response.created', response: { status: 'in_progress' } }, { type: 'response.output_item.done', output_index: 0, item: messageItem(text) }, completed([messageItem(text)]))
}

export interface Request {
  url: string
  method: string
  headers: Headers
  /** A JSON body parsed, a form body as its fields. */
  body: Json
}

export class FakeOpenAi {
  readonly key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  readonly kid = 'test-key-1'
  readonly requests: Request[] = []
  /** Answers of the token endpoint, in order; with none left it answers 500. */
  readonly tokens: Reply[] = []
  /** Answers of /v1/responses, in order. */
  readonly replies: Reply[] = []
  models: Reply = () => jsonResponse(200, { models: [{ slug: 'gpt-a', display_name: 'GPT A', visibility: 'list' }, { slug: 'gpt-hidden', visibility: 'hide' }, { slug: 'gpt-b', visibility: 'list' }] })
  revoke: Reply = () => new Response('', { status: 200 })
  /** Makes every request fail as the network would. */
  down = false

  readonly fetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = new Headers(init?.headers)
    const raw = typeof init?.body === 'string' ? init.body : ''
    const body: Json = raw.length === 0 ? {} : (headers.get('content-type') ?? '').includes('json') ? (JSON.parse(raw) as Json) : Object.fromEntries(new URLSearchParams(raw))
    this.requests.push({ url, method: init?.method ?? 'GET', headers, body })
    if (this.down) throw new TypeError('fetch failed')
    if (init?.signal?.aborted) throw init.signal.reason
    const take = (queue: Reply[]): Response => {
      const next = queue.shift()
      if (!next) return jsonResponse(500, { error: { code: 'server_error', message: 'the test queued no answer' } })
      return typeof next === 'function' ? next() : next
    }
    const one = (reply: Reply): Response => (typeof reply === 'function' ? reply() : reply.clone())
    if (url === TOKEN_URL) return take(this.tokens)
    if (url === JWKS_URL) return jsonResponse(200, this.jwks())
    if (url === REVOKE_URL) return one(this.revoke)
    if (url === MODELS_URL) return one(this.models)
    if (url === RESPONSES_URL) return take(this.replies)
    return jsonResponse(404, { error: { message: `the test serves no ${url}` } })
  }

  jwks(): Json {
    const jwk = this.key.publicKey.export({ format: 'jwk' })
    return { keys: [{ ...jwk, kid: this.kid, alg: 'RS256', use: 'sig' }] }
  }

  /** A signed ID token; `claims` overrides and `sign` replaces the key (to forge one). */
  idToken(claims: Json = {}, opts: { alg?: string; key?: crypto.KeyObject; kid?: string } = {}): string {
    const part = (value: Json): string => Buffer.from(JSON.stringify(value)).toString('base64url')
    const head = part({ alg: opts.alg ?? 'RS256', typ: 'JWT', kid: opts.kid ?? this.kid })
    const payload = part({ iss: ISSUER, aud: ISSUED_CLIENT, sub: 'user-1', email: 'owner@example.com', exp: Math.floor(Date.now() / 1000) + 3600, nonce: 'nonce', ...claims })
    const signature = crypto.sign('RSA-SHA256', Buffer.from(`${head}.${payload}`), opts.key ?? this.key.privateKey).toString('base64url')
    return `${head}.${payload}.${signature}`
  }

  /** A token response for an attempt's nonce. */
  tokenResponse(nonce: string, extra: Json = {}, claims: Json = {}): Response {
    return jsonResponse(200, {
      access_token: 'access-1',
      refresh_token: 'refresh-1',
      id_token: this.idToken({ nonce, ...claims }),
      token_type: 'Bearer',
      expires_in: 3600,
      scope: [...SCOPES].sort().join(' '),
      ...extra,
    })
  }

  to(url: string): Request[] {
    return this.requests.filter((r) => r.url === url)
  }
}

/** A saved account whose plan permission holds. */
export function credentials(extra: Partial<ChatGptCredentials> = {}): ChatGptCredentials {
  return {
    email: 'owner@example.com',
    issuer: ISSUER,
    subject: 'user-1',
    client_id: ISSUED_CLIENT,
    ext_agent_host_id: 'urn:uuid:00000000-0000-4000-8000-000000000001',
    id_token: 'id-token',
    access_token: 'access-1',
    refresh_token: 'refresh-1',
    token_type: 'Bearer',
    expires_in: 3600,
    scopes: ['email', 'offline_access', 'openid', 'profile', 'resource.invoke', PLAN_SCOPE],
    saved_at: new Date().toISOString(),
    ...extra,
  }
}
