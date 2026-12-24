// What the brain's own downloads share (the Agent SDK add-on, llm/addon.ts; the pack's dataset, packdata/fetch.ts):
// a download that is streamed, capped in size and gives up when it stands still, and a lock file by which several
// brains that share a directory and start together agree on which of them does the work.

import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from './util.ts'

/** How long a server may take to answer, and how long a download may stand still. */
const RESPONSE_TIMEOUT_MS = 60_000
const STALL_TIMEOUT_MS = 60_000
const LOCK_BEAT_MS = 2_000
const LOCK_STALE_MS = 30_000
const LOCK_POLL_MS = 250
const ABANDONED_MS = 3_600_000

/** The download did not complete. The message starts with the URL. */
export class DownloadError extends Error {
  constructor(message: string, opts: { cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause })
    this.name = 'DownloadError'
  }
}

export function megabytes(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MB`
}

function describeFetchError(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: unknown }).cause
    const detail = isRecord(cause) ? [cause.code, cause.message].filter((v) => typeof v === 'string' && v !== '').join(' ') : ''
    return detail ? `${e.message}: ${detail}` : e.message
  }
  return String(e)
}

/**
 * GETs a URL and hands its body to `write` piece by piece, waiting for each write. Returns the number of bytes.
 * The built-in fetch goes through the proxy in HTTPS_PROXY when NODE_USE_ENV_PROXY=1, as the model calls do.
 */
export async function download(url: string, opts: { fetch?: typeof fetch | undefined; maxBytes: number; write: (chunk: Uint8Array) => Promise<unknown> | unknown }): Promise<number> {
  const abort = new AbortController()
  let why = ''
  let timer: NodeJS.Timeout | undefined
  const arm = (ms: number, what: string) => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      why = what
      abort.abort()
    }, ms)
  }
  let size = 0
  try {
    arm(RESPONSE_TIMEOUT_MS, `no answer within ${RESPONSE_TIMEOUT_MS / 1000} s`)
    const res = await (opts.fetch ?? fetch)(url, { signal: abort.signal, redirect: 'follow' })
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel().catch(() => {})
      throw new DownloadError(`the server answered HTTP ${res.status}`)
    }
    const declared = Number(res.headers.get('content-length') ?? 0)
    if (declared > opts.maxBytes) throw new DownloadError(`it is ${megabytes(declared)}, more than the ${megabytes(opts.maxBytes)} allowed`)
    const reader = res.body.getReader()
    for (;;) {
      arm(STALL_TIMEOUT_MS, `the download stood still for ${STALL_TIMEOUT_MS / 1000} s`)
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > opts.maxBytes) throw new DownloadError(`it is more than the ${megabytes(opts.maxBytes)} allowed`)
      await opts.write(value)
    }
  } catch (e) {
    abort.abort()
    throw new DownloadError(`${url}: ${why || (e instanceof DownloadError ? e.message : describeFetchError(e))}`, { cause: e })
  } finally {
    clearTimeout(timer)
  }
  return size
}

/** Takes the lock file, or says that someone else holds it. A lock nobody has touched for a while is taken away first. */
function tryLock(lock: string): boolean {
  try {
    fs.writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' })
    return true
  } catch (e) {
    if (!isRecord(e) || e.code !== 'EEXIST') throw e
  }
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
      // Renamed away first, so that of several brains that see it stale only one removes it
      const aside = `${lock}.${process.pid}-${randomBytes(4).toString('hex')}`
      fs.renameSync(lock, aside)
      fs.rmSync(aside, { force: true })
    }
  } catch {
    // Gone or taken over meanwhile: the next try tells
  }
  return false
}

/**
 * Waits until `done` gives something (another brain did the work) or the lock is ours. The holder keeps the lock
 * file's time fresh; a lock whose holder died goes stale after half a minute and is taken over. The lock spares
 * the others the same download; what makes the result whole is that it is renamed into place.
 */
export async function lockOrDone<T>(lock: string, done: () => T | undefined): Promise<{ done: T } | { release: () => Promise<void> }> {
  for (;;) {
    const there = done()
    if (there !== undefined) return { done: there }
    if (tryLock(lock)) break
    await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS))
  }
  const beat = setInterval(() => {
    const now = new Date()
    fs.utimes(lock, now, now, () => {})
  }, LOCK_BEAT_MS)
  beat.unref()
  return {
    release: async () => {
      clearInterval(beat)
      await fs.promises.rm(lock, { force: true }).catch(() => {})
    },
  }
}

/** Removes what downloads of `name` left behind when their brain died: `.name.….tmp`, untouched for an hour. */
export function removeAbandoned(dir: string, name: string): void {
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.startsWith(`.${name}.`) || !entry.endsWith('.tmp')) continue
    const full = path.join(dir, entry)
    try {
      if (Date.now() - fs.statSync(full).mtimeMs > ABANDONED_MS) fs.rmSync(full, { recursive: true, force: true })
    } catch {
      // Someone else removed it
    }
  }
}
