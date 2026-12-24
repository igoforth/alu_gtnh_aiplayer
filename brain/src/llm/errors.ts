import { errorText } from '../util.ts'

export type LlmErrorKind =
  | 'auth'
  | 'rate_limit'
  | 'overloaded'
  | 'bad_request'
  | 'context_length'
  | 'network'
  | 'timeout'
  | 'server'
  | 'aborted'

const RETRYABLE: Record<LlmErrorKind, boolean> = {
  auth: false,
  rate_limit: true,
  overloaded: true,
  bad_request: false,
  context_length: false,
  network: true,
  timeout: true,
  server: true,
  aborted: false,
}

export class LlmError extends Error {
  kind: LlmErrorKind
  status?: number
  retryable: boolean
  /** The minimum wait the server asked for with Retry-After, in ms. */
  retryAfterMs?: number

  constructor(
    kind: LlmErrorKind,
    message: string,
    opts: { status?: number; retryable?: boolean; retryAfterMs?: number; cause?: unknown } = {},
  ) {
    super(message, opts)
    this.name = 'LlmError'
    this.kind = kind
    this.retryable = opts.retryable ?? RETRYABLE[kind]
    if (opts.status !== undefined) this.status = opts.status
    if (opts.retryAfterMs !== undefined) this.retryAfterMs = opts.retryAfterMs
  }
}

export function isLlmError(e: unknown): e is LlmError {
  return e instanceof LlmError
}

/** A failed call as the panel is told of it. */
export function describeFailure(e: unknown): { kind: LlmErrorKind | 'unknown'; status?: number; message: string } {
  if (!isLlmError(e)) return { kind: 'unknown', message: errorText(e) }
  return { kind: e.kind, message: e.message, ...(e.status !== undefined ? { status: e.status } : {}) }
}

export const CONTEXT_LENGTH_RE =
  /context[_ ]length|maximum context|context window|prompt is too long|too many tokens|input is too long|reduce the length|exceeds? the (model'?s? )?(maximum|max) (context|input|token)/i

const QUOTA_RE = /insufficient_quota|quota exceeded|billing|credit balance/i

/**
 * Classifies by HTTP status code and error body. errorType is each provider's own error type field in the body
 * (OpenAI's error.code / error.type, Anthropic's error.type).
 */
export function classifyHttpError(
  status: number,
  message: string,
  errorType: string | undefined,
  retryAfterMs: number | undefined,
): LlmError {
  const type = errorType ?? ''
  const text = `${type} ${message}`
  const opts: { status: number; retryAfterMs?: number; retryable?: boolean } = { status }
  if (retryAfterMs !== undefined) opts.retryAfterMs = retryAfterMs
  const msg = message || `HTTP ${status}`

  if (status === 401 || status === 403 || /authentication_error|permission_error|invalid_api_key/.test(type)) {
    return new LlmError('auth', msg, opts)
  }
  if (status === 429 || /rate_limit/.test(type)) {
    // An exhausted balance or quota is often a 429 too, but retrying is pointless.
    if (QUOTA_RE.test(text)) opts.retryable = false
    return new LlmError('rate_limit', msg, opts)
  }
  if (status === 413 || /request_too_large/.test(type) || CONTEXT_LENGTH_RE.test(text)) {
    return new LlmError('context_length', msg, opts)
  }
  if (status === 529 || status === 503 || /overloaded/.test(type)) {
    return new LlmError('overloaded', msg, opts)
  }
  if (status === 408) return new LlmError('timeout', msg, opts)
  if (status >= 500) return new LlmError('server', msg, opts)
  if (status >= 400) return new LlmError('bad_request', msg, opts)
  return new LlmError('server', msg, opts)
}

/** Parses Retry-After (seconds or an HTTP date) and the non-standard retry-after-ms. */
export function parseRetryAfter(headers: Headers, now: number = Date.now()): number | undefined {
  const ms = headers.get('retry-after-ms')
  if (ms !== null) {
    const n = Number(ms)
    if (Number.isFinite(n) && n >= 0) return n
  }
  const raw = headers.get('retry-after')
  if (raw === null) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000
  const date = Date.parse(raw)
  if (!Number.isNaN(date)) return Math.max(0, date - now)
  return undefined
}
