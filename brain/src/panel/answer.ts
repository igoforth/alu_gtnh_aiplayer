// Answers a browser may keep: each carries an ETag, so asking again for what it already has costs a 304 and no body,
// and text goes out gzipped to a browser that takes it. For the panel's pages and assets, its language catalog and the
// skin pictures; the API's JSON answers are not kept and do not come through here.

import crypto from 'node:crypto'
import type http from 'node:http'
import zlib from 'node:zlib'

export interface KeptAnswer {
  type: string
  body: Buffer
  /** The Cache-Control value. */
  cache: string
  /** What names this content; worked out from the body when the caller has no name for it. */
  tag?: string
  headers?: http.OutgoingHttpHeaders
}

/** Below this a gzipped answer saves nothing worth the work. */
const GZIP_FROM_BYTES = 1024
const GZIPPED_KEPT = 64
/** Gzipped bodies by ETag, the most recently made last. */
const gzipped = new Map<string, Buffer>()

const isText = (type: string): boolean => /^text\/|^application\/json|^image\/svg/.test(type)

/** Whether a header's comma-separated list names the value (`*` names every one). */
function lists(header: string | string[] | undefined, value: string): boolean {
  const all = Array.isArray(header) ? header.join(',') : (header ?? '')
  return all.split(',').some((part) => {
    const name = part.split(';', 1)[0]?.trim()
    return name === value || name === '*'
  })
}

function gzipOf(etag: string, body: Buffer): Buffer {
  const known = gzipped.get(etag)
  if (known) return known
  const packed = zlib.gzipSync(body)
  gzipped.set(etag, packed)
  if (gzipped.size > GZIPPED_KEPT) gzipped.delete(gzipped.keys().next().value!)
  return packed
}

export function sendKept(req: http.IncomingMessage, res: http.ServerResponse, answer: KeptAnswer): void {
  const tag = answer.tag ?? crypto.createHash('sha256').update(answer.body).digest('base64url').slice(0, 22)
  // Weak: the same tag names the content gzipped and plain
  const etag = `W/"${tag}"`
  const packs = isText(answer.type) && answer.body.length >= GZIP_FROM_BYTES
  const headers: http.OutgoingHttpHeaders = { ...answer.headers, 'Cache-Control': answer.cache, ETag: etag, ...(packs ? { Vary: 'Accept-Encoding' } : {}) }
  if (lists(req.headers['if-none-match'], etag) || lists(req.headers['if-none-match'], `"${tag}"`)) {
    res.writeHead(304, headers)
    res.end()
    return
  }
  const gzip = packs && lists(req.headers['accept-encoding'], 'gzip')
  const body = gzip ? gzipOf(etag, answer.body) : answer.body
  res.writeHead(200, { ...headers, 'Content-Type': answer.type, 'Content-Length': body.length, ...(gzip ? { 'Content-Encoding': 'gzip' } : {}) })
  res.end(req.method === 'HEAD' ? undefined : body)
}
