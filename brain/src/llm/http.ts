// The HTTP part shared by the adapters that speak HTTP: timeouts, aborting, and turning all kinds of failures into LlmError.

import { LlmError, classifyHttpError, parseRetryAfter } from './errors.ts'
import type { InputTransformation } from './types.ts'
import { errorText, isRecord } from '../util.ts'

export const DEFAULT_TIMEOUT_MS = 120_000
/** Fetching the model list shouldn't take long: it is only a convenience while filling in a form. */
export const LIST_MODELS_TIMEOUT_MS = 15_000

/**
 * How long this call actually waits: the timeout in the model's config (two minutes by default); if the call itself
 * asks for a longer minimum, that one is used.
 */
export function requestTimeoutMs(configured: number | undefined, atLeast: number | undefined): number {
  const base = configured !== undefined && configured > 0 ? configured : DEFAULT_TIMEOUT_MS
  return atLeast !== undefined ? Math.max(base, atLeast) : base
}

/**
 * Node's built-in fetch waits only this long for the response headers, and again for each next piece of the body,
 * then breaks off (reported as a network error), however long our own timeout is.
 */
const FETCH_OWN_WAIT_MS = 300_000

let patient: object | null | undefined

/**
 * A dispatcher without a limit on waiting for headers and body: used when our timeout is longer than fetch's own five
 * minutes (calls such as writing a handoff note, where the model writes ten or twenty thousand characters and takes
 * several minutes before answering with headers), so that only our own timer decides about timeouts.
 * With zero dependencies undici can't be imported: the dispatcher's class is taken from Node's global one (when the
 * global one goes through a proxy, so does the new one). If it can't be had, nothing is replaced and things stay as
 * they were.
 */
export function patientDispatcher(): object | undefined {
  if (patient === undefined) {
    patient = null
    try {
      const key = Symbol.for('undici.globalDispatcher.1')
      const globals = globalThis as unknown as Record<symbol, { constructor?: new (opts: Record<string, unknown>) => object } | undefined>
      // The global dispatcher doesn't exist until the process has used fetch: send a request that never leaves the
      // machine to have it created
      if (globals[key] === undefined) void fetch('data:,').catch(() => {})
      const Agent = globals[key]?.constructor
      if (typeof Agent === 'function') patient = new Agent({ headersTimeout: 0, bodyTimeout: 0 })
    } catch {
      patient = null
    }
  }
  return patient ?? undefined
}

export interface PostJsonOptions {
  fetch?: typeof fetch | undefined
  url: string
  headers: Record<string, string>
  body: unknown
  timeoutMs?: number | undefined
  signal?: AbortSignal | undefined
}

export interface PostJsonResult {
  json: unknown
  headers: Headers
}

/**
 * Takes the message and type out of an error response body. Both providers use {error:{message,type,code}}; gateways
 * occasionally give {error:"…"} or {message}.
 */
export function extractErrorInfo(json: unknown, text: string): { message: string; type?: string } {
  if (json && typeof json === 'object') {
    const obj = json as Record<string, unknown>
    const err = obj.error
    if (typeof err === 'string') return { message: err }
    if (err && typeof err === 'object') {
      const e = err as Record<string, unknown>
      const message = typeof e.message === 'string' ? e.message : JSON.stringify(e)
      const parts = [e.type, e.code].filter((v): v is string => typeof v === 'string')
      return parts.length > 0 ? { message, type: parts.join(' ') } : { message }
    }
    if (typeof obj.message === 'string') return { message: obj.message }
  }
  return { message: text.trim().slice(0, 500) }
}

function describeNetworkError(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: unknown }).cause
    if (cause && typeof cause === 'object') {
      const c = cause as { code?: unknown; message?: unknown }
      const code = typeof c.code === 'string' ? c.code : ''
      const msg = typeof c.message === 'string' ? c.message : ''
      const detail = [code, msg].filter(Boolean).join(' ')
      if (detail) return `${e.message}: ${detail}`
    }
    return e.message
  }
  return String(e)
}

export function postJson(opts: PostJsonOptions): Promise<PostJsonResult> {
  return sendJson('POST', opts)
}

/** GETs a JSON document (used for the model list). Errors are classified as in postJson. */
export function getJson(opts: Omit<PostJsonOptions, 'body'>): Promise<PostJsonResult> {
  return sendJson('GET', { ...opts, body: undefined })
}

interface Prepared {
  url: URL
  headers: Headers
  payload: string | undefined
  timeoutMs: number
  signal: AbortSignal
  /** Stops the timer; call when the exchange is over. */
  done(): void
  /** What went wrong, as an LlmError: aborted by the caller, timed out, or a network failure. */
  failure(e: unknown): LlmError
  /** Sends it. A redirect is not followed. */
  send(): Promise<Response>
}

function prepare(method: 'GET' | 'POST', opts: PostJsonOptions): Prepared {
  const doFetch = opts.fetch ?? fetch
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS

  if (opts.signal?.aborted) throw new LlmError('aborted', 'request aborted')

  // fetch throws a TypeError when the address or a header is invalid (for example a key with Chinese characters or a
  // line break in it), which looks just like a network failure. Construct them once beforehand and classify that as a
  // non-retryable bad_request.
  let url: URL
  let headers: Headers
  let payload: string | undefined
  try {
    url = new URL(opts.url)
    headers = new Headers(opts.headers)
    payload = method === 'POST' ? JSON.stringify(opts.body) : undefined
  } catch (e) {
    throw new LlmError('bad_request', `invalid request: ${errorText(e)}`, { cause: e })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new LlmError('bad_request', `invalid request: unsupported URL scheme ${url.protocol}`)
  }

  const timeoutCtl = new AbortController()
  const timer = setTimeout(() => timeoutCtl.abort(), timeoutMs)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeoutCtl.signal]) : timeoutCtl.signal
  const dispatcher = timeoutMs > FETCH_OWN_WAIT_MS ? patientDispatcher() : undefined
  return {
    url,
    headers,
    payload,
    timeoutMs,
    signal,
    done: () => clearTimeout(timer),
    failure: (e) => {
      if (e instanceof LlmError) return e
      if (opts.signal?.aborted) return new LlmError('aborted', 'request aborted', { cause: e })
      if (timeoutCtl.signal.aborted) return new LlmError('timeout', `no response within ${timeoutMs} ms`, { cause: e })
      return new LlmError('network', describeNetworkError(e), { cause: e })
    },
    send: () => doFetch(url, { method, headers, ...(payload !== undefined ? { body: payload } : {}), signal, redirect: 'manual', ...(dispatcher ? { dispatcher } : {}) } as RequestInit),
  }
}

function parseJson(text: string): { json: unknown; parsed: boolean } {
  try {
    return { json: JSON.parse(text), parsed: true }
  } catch {
    return { json: undefined, parsed: false }
  }
}

/** Following a redirect would turn POST into GET or lose the auth header, so it is better to tell the user to change the address. */
function refuseRedirect(res: Response): void {
  if (res.status < 300 || res.status >= 400) return
  const location = res.headers.get('location') ?? '(unknown)'
  throw new LlmError('bad_request', `server redirected to ${location}; set baseUrl to the final address`, { status: res.status })
}

async function sendJson(method: 'GET' | 'POST', opts: PostJsonOptions): Promise<PostJsonResult> {
  const request = prepare(method, opts)
  try {
    let res: Response
    let text: string
    try {
      res = await request.send()
      text = await res.text()
    } catch (e) {
      throw request.failure(e)
    }

    const { json, parsed } = parseJson(text)
    refuseRedirect(res)
    if (!res.ok) {
      const info = extractErrorInfo(parsed ? json : undefined, text)
      throw classifyHttpError(res.status, info.message, info.type, parseRetryAfter(res.headers))
    }
    if (!parsed || json === null || typeof json !== 'object') {
      throw new LlmError('server', `response is not JSON: ${text.trim().slice(0, 200)}`, { status: res.status })
    }
    return { json, headers: res.headers }
  } finally {
    request.done()
  }
}

/** An answer that is not a success, for the caller to classify: the status, the headers, and the body as text and as JSON when it is JSON. */
export interface HttpRefusal {
  status: number
  headers: Headers
  text: string
  json: unknown
}

export interface PostEventsOptions extends PostJsonOptions {
  /** Each server-sent event's data, parsed; data that is not a JSON object is passed over. */
  onEvent(event: Record<string, unknown>): void
  /** Turns an answer that is not a success into the error to throw; classifyHttpError on the body's error by default. */
  refused?(refusal: HttpRefusal): LlmError
}

/**
 * POSTs a JSON body and reads the answer as a stream of server-sent events until it ends. The timeout covers the
 * whole exchange, the stream included. Errors are classified as in postJson; a stream that breaks off is a network
 * error.
 */
export async function postEvents(opts: PostEventsOptions): Promise<{ headers: Headers }> {
  const request = prepare('POST', opts)
  try {
    let res: Response
    try {
      res = await request.send()
    } catch (e) {
      throw request.failure(e)
    }
    refuseRedirect(res)
    if (!res.ok) {
      let text: string
      try {
        text = await res.text()
      } catch (e) {
        throw request.failure(e)
      }
      const { json, parsed } = parseJson(text)
      if (opts.refused) throw opts.refused({ status: res.status, headers: res.headers, text, json: parsed ? json : undefined })
      const info = extractErrorInfo(parsed ? json : undefined, text)
      throw classifyHttpError(res.status, info.message, info.type, parseRetryAfter(res.headers))
    }
    if (!res.body) throw new LlmError('server', 'the response has no body', { status: res.status })
    const decoder = new TextDecoder()
    let buffer = ''
    let data: string[] = []
    const flush = (): void => {
      if (data.length === 0) return
      const { json } = parseJson(data.join('\n'))
      data = []
      if (isRecord(json)) opts.onEvent(json)
    }
    const take = (line: string): void => {
      if (line === '') flush()
      else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''))
    }
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true })
        for (;;) {
          const end = buffer.indexOf('\n')
          if (end < 0) break
          take(buffer.slice(0, end).replace(/\r$/, ''))
          buffer = buffer.slice(end + 1)
        }
      }
    } catch (e) {
      throw request.failure(e)
    }
    buffer += decoder.decode()
    if (buffer.length > 0) take(buffer.replace(/\r$/, ''))
    flush()
    return { headers: res.headers }
  } finally {
    request.done()
  }
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, '')}${path}`
}

export function asRecord(v: unknown): Record<string, unknown> | undefined {
  return isRecord(v) ? v : undefined
}

export function asNumber(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** Extract Anthropic-style `input_transformations` entries from a response or `message_start` payload. */
export function parseInputTransformations(raw: unknown): InputTransformation[] {
  if (!Array.isArray(raw)) return []
  const out: InputTransformation[] = []
  for (const item of raw) {
    const rec = asRecord(item)
    if (!rec || typeof rec.type !== 'string' || rec.type.length === 0) continue
    const entry: InputTransformation = { type: rec.type }
    if (typeof rec.path === 'string' && rec.path.length > 0) entry.path = rec.path
    if (typeof rec.reason === 'string' && rec.reason.length > 0) entry.reason = rec.reason
    out.push(entry)
  }
  return out
}
