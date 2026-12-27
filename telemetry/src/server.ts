// The collector's HTTP side (docs/TELEMETRY.md):
//   POST /v1/records   a batch from a brain: newline-delimited JSON, optionally gzip, Authorization: Bearer <token>
//   GET  /healthz      whether the store answers
// It keeps no state of its own, so any number of these can run side by side in front of one store.

import http from 'node:http'
import { gunzip } from 'node:zlib'
import { promisify } from 'node:util'
import { LIMITS, readBatch, TooMany } from './records.ts'
import { hashToken, type Install, type Store } from './store.ts'

const inflate = promisify(gunzip)
/** How long a token's install is remembered, so a batch costs one lookup a minute and a disabled install stops soon. */
const TOKEN_CACHE_MS = 60_000

class Refused extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

async function bodyOf(req: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > LIMITS.bodyBytes) throw new Refused(413, `a batch may be at most ${LIMITS.bodyBytes} bytes as sent`)
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks)
  if (req.headers['content-encoding'] !== 'gzip') return raw
  try {
    return await inflate(raw, { maxOutputLength: LIMITS.inflatedBytes })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new Refused(413, `a batch may be at most ${LIMITS.inflatedBytes} bytes decompressed`)
    throw new Refused(400, 'the body is not gzip')
  }
}

export function createCollector(deps: { store: Store; now?: () => number; log?: (message: string) => void }): http.Server {
  const now = deps.now ?? Date.now
  const log = deps.log ?? (() => {})
  const known = new Map<string, { install: Install | undefined; until: number }>()

  async function installOf(req: http.IncomingMessage): Promise<Install> {
    const token = /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1]
    if (token === undefined) throw new Refused(401, 'send the install token as Authorization: Bearer <token>')
    const hash = hashToken(token)
    const key = hash.toString('hex')
    let entry = known.get(key)
    if (!entry || entry.until < now()) {
      entry = { install: await deps.store.installOf(hash), until: now() + TOKEN_CACHE_MS }
      if (known.size > 10_000) known.clear()
      known.set(key, entry)
    }
    if (!entry.install) throw new Refused(401, 'this token is not known, or its install was turned off')
    return entry.install
  }

  async function handle(req: http.IncomingMessage): Promise<{ status: number; body: unknown }> {
    const url = new URL(req.url ?? '/', 'http://collector')
    if (req.method === 'GET' && url.pathname === '/healthz') {
      await deps.store.ping()
      return { status: 200, body: { ok: true } }
    }
    if (url.pathname !== '/v1/records') throw new Refused(404, 'there is nothing at this path')
    if (req.method !== 'POST') throw new Refused(405, 'records are sent with POST')
    const install = await installOf(req)
    const text = (await bodyOf(req)).toString('utf8')
    let batch: ReturnType<typeof readBatch>
    try {
      batch = readBatch(text, now())
    } catch (e) {
      if (e instanceof TooMany) throw new Refused(413, `a batch may hold at most ${LIMITS.recordsPerBatch} records`)
      throw e
    }
    const accepted = await deps.store.add(install.id, batch.records)
    return { status: 200, body: { accepted, duplicate: batch.records.length - accepted, rejected: batch.rejected } }
  }

  return http.createServer((req, res) => {
    void handle(req)
      .catch((e: unknown) => {
        // A request refused before its body was read leaves the rest of the upload unread: close after answering
        if (e instanceof Refused) return { status: e.status, body: { error: e.message }, close: true }
        log(`request failed: ${e instanceof Error ? e.message : String(e)}`)
        return { status: 503, body: { error: 'the collector could not store this just now' }, close: true }
      })
      .then((out) => {
        const text = JSON.stringify(out.body)
        res.writeHead(out.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...('close' in out ? { connection: 'close' } : {}) })
        res.end(text)
      })
  })
}
