import { LlmError } from './errors.ts'
import type { GenerateRequest, GenerateResult, LlmClient } from './types.ts'

export interface RetryOptions {
  /** Total number of attempts (the first included), 4 by default. */
  maxAttempts?: number
  /** Wait before the first retry, doubled each time after. 1000 by default. */
  baseDelayMs?: number
  /** Upper limit for a single wait. 30000 by default. */
  maxDelayMs?: number
  /**
   * If the Retry-After the server asks for exceeds this, don't wait but hand the error to the layer above. 120000 by
   * default.
   */
  maxRetryAfterMs?: number
  /** Jitter ratio 0–1, 0.2 by default. */
  jitter?: number
  onRetry?: (info: { attempt: number; delayMs: number; error: LlmError }) => void
  /** For tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
  random?: () => number
}

/** A wait an AbortSignal can interrupt. Throws LlmError('aborted') when interrupted. */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new LlmError('aborted', 'aborted while waiting to retry'))
      return
    }
    const onAbort = () => {
      clearTimeout(timer)
      reject(new LlmError('aborted', 'aborted while waiting to retry'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function retryDelayMs(attempt: number, error: LlmError, opts: RetryOptions = {}): number {
  const base = opts.baseDelayMs ?? 1000
  const max = opts.maxDelayMs ?? 30_000
  const jitter = opts.jitter ?? 0.2
  const random = opts.random ?? Math.random
  const backoff = Math.min(max, base * 2 ** (attempt - 1)) * (1 + jitter * random())
  return Math.round(Math.max(backoff, error.retryAfterMs ?? 0))
}

/**
 * Retries only retryable LlmErrors, with exponential backoff; respects Retry-After; can be interrupted by the signal
 * in the request.
 */
export function withRetry(client: LlmClient, opts: RetryOptions = {}): LlmClient {
  const maxAttempts = Math.max(1, opts.maxAttempts ?? 4)
  const maxRetryAfterMs = opts.maxRetryAfterMs ?? 120_000
  const sleep = opts.sleep ?? abortableSleep

  return {
    get loadsFoundTools() {
      return client.loadsFoundTools === true
    },
    get mayContinueStep() {
      return client.mayContinueStep === true
    },
    async generate(req: GenerateRequest): Promise<GenerateResult> {
      for (let attempt = 1; ; attempt++) {
        try {
          return await client.generate(req)
        } catch (e) {
          if (!(e instanceof LlmError) || !e.retryable || attempt >= maxAttempts) throw e
          if (e.kind === 'timeout' && req.noRetryOnTimeout) throw e
          if (e.retryAfterMs !== undefined && e.retryAfterMs > maxRetryAfterMs) throw e
          const delayMs = retryDelayMs(attempt, e, opts)
          opts.onRetry?.({ attempt, delayMs, error: e })
          await sleep(delayMs, req.signal)
          if (req.signal?.aborted) throw new LlmError('aborted', 'aborted while waiting to retry')
        }
      }
    },
  }
}
