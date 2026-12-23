// The panel's pages are a Next.js static export served by PanelServer (src/panel/static.ts). The CSP stays strict:
// an exported page's inline scripts run because that page's answer names each one by its sha256, and nothing else
// inline does. Here: the hashing, the serving (types, caching, paths that must not resolve), a fixture export
// (test/fixtures/panel-export, laid out the way `next build` writes one, so these tests need no build), and the real
// export when it has been built (pnpm build:panel).

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { PanelServer } from '../src/panel/server.ts'
import type { PanelDeps } from '../src/panel/server.ts'
import { PANEL_EXPORT_DIR, PanelFiles, contentSecurityPolicy, inlineScriptHashes } from '../src/panel/static.ts'
import { ActivityLog } from '../src/store/activity-log.ts'
import { ConfigStore } from '../src/store/config.ts'
import { tmpDir } from './helpers.ts'

const sha = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('base64')

const BOOT = '(globalThis["TURBOPACK"] || (globalThis["TURBOPACK"] = [])).push({"otherChunks":[]});'
const FLIGHT = 'self.__next_f.push([1,"0:{\\"a\\":\\"\\u003c/script\\u003e\\"}\\n"])'
const PAGE = `<!DOCTYPE html><html lang="en"><head><meta charSet="utf-8"/><link rel="stylesheet" href="/_next/static/chunks/a1.css"/><script src="/_next/static/chunks/b2.js" async=""></script><title>AI player</title></head><body><script id="_R_">${BOOT}</script><script type="application/json" id="data">{"not":"run"}</script><script>${FLIGHT}</script><script>${FLIGHT}</script></body></html>`

/** A small export laid out the way `next build` writes one. */
function fixtureExport(): { dir: string; cleanup(): void } {
  const tmp = tmpDir()
  const root = path.join(tmp.dir, 'out')
  fs.mkdirSync(path.join(root, '_next', 'static', 'chunks'), { recursive: true })
  fs.writeFileSync(path.join(root, 'index.html'), PAGE)
  fs.writeFileSync(path.join(root, 'index.txt'), '0:{}')
  fs.writeFileSync(path.join(root, '_next', 'static', 'chunks', 'b2.js'), 'console.log(1)')
  fs.writeFileSync(path.join(root, '_next', 'static', 'chunks', 'a1.css'), 'body{}')
  fs.writeFileSync(path.join(tmp.dir, 'secret.json'), '{}')
  return { dir: root, cleanup: tmp.cleanup }
}

async function serve(t: { onTestFinished(fn: () => void | Promise<void>): void }, panelDir: string) {
  const tmp = tmpDir()
  // Serving pages needs none of the brain's parts but the log the server subscribes to and the config
  const deps = { config: new ConfigStore(tmp.dir), log: new ActivityLog(), panelDir } as unknown as PanelDeps
  const panel = new PanelServer(deps)
  const { port } = await panel.listen('127.0.0.1', 0)
  t.onTestFinished(async () => {
    await panel.close()
    tmp.cleanup()
  })
  return `http://127.0.0.1:${port}`
}

describe('the inline scripts of a page', () => {
  it('are hashed as they are written, each once; scripts with a src or a data type are not', () => {
    assert.deepEqual(inlineScriptHashes(PAGE), [sha(BOOT), sha(FLIGHT)])
    assert.deepEqual(inlineScriptHashes('<script type="module">go()</script><SCRIPT>a</SCRIPT ><script src=x.js></script>'), [sha('go()'), sha('a')])
    assert.deepEqual(inlineScriptHashes('<p>no scripts</p>'), [])
  })

  it('the policy adds only their hashes to script-src and never allows inline scripts wholesale', () => {
    const policy = contentSecurityPolicy([sha(BOOT)])
    assert.match(policy, new RegExp(`script-src 'self' 'sha256-${sha(BOOT).replace(/[+/]/g, '\\$&')}';`))
    assert.doesNotMatch(policy, /unsafe-inline|unsafe-eval/)
    assert.match(policy, /style-src 'self';/)
    // Without hashes it is the policy every other answer has always carried
    assert.equal(
      contentSecurityPolicy(),
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    )
  })
})

describe('serving the export', () => {
  it('answers a page with the CSP its inline scripts need, and its assets as immutable', async (t) => {
    const out = fixtureExport()
    t.onTestFinished(out.cleanup)
    const origin = await serve(t, out.dir)
    for (const route of ['/', '/index.html']) {
      const page = await fetch(`${origin}${route}`)
      assert.equal(page.status, 200, route)
      assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8')
      assert.equal(page.headers.get('cache-control'), 'no-cache')
      assert.equal(page.headers.get('content-security-policy'), contentSecurityPolicy([sha(BOOT), sha(FLIGHT)]))
      assert.equal(page.headers.get('x-frame-options'), 'DENY')
      assert.match(await page.text(), /<title>AI player<\/title>/)
    }
    const js = await fetch(`${origin}/_next/static/chunks/b2.js`)
    assert.equal(js.status, 200)
    assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8')
    assert.equal(js.headers.get('cache-control'), 'public, max-age=31536000, immutable')
    // Not a page: the policy without hashes
    assert.equal(js.headers.get('content-security-policy'), contentSecurityPolicy())
    assert.equal((await fetch(`${origin}/_next/static/chunks/a1.css`)).headers.get('content-type'), 'text/css; charset=utf-8')
    assert.equal((await fetch(`${origin}/index.txt`)).status, 200)
    const head = await fetch(`${origin}/`, { method: 'HEAD' })
    assert.equal(head.status, 200)
    assert.equal(head.headers.get('content-security-policy'), contentSecurityPolicy([sha(BOOT), sha(FLIGHT)]))
    // The API keeps the plain policy
    assert.equal((await fetch(`${origin}/api/session`)).headers.get('content-security-policy'), contentSecurityPolicy())
  })

  it('answers 304 to a browser that already has the page, and gzips text for one that takes it', async (t) => {
    const out = fixtureExport()
    t.onTestFinished(out.cleanup)
    const script = `console.log(${JSON.stringify('x'.repeat(4000))})`
    fs.writeFileSync(path.join(out.dir, '_next', 'static', 'chunks', 'big.js'), script)
    const origin = await serve(t, out.dir)

    const page = await fetch(`${origin}/`)
    const etag = page.headers.get('etag') ?? ''
    assert.match(etag, /^W\/"[\w-]{22}"$/)
    const again = await fetch(`${origin}/`, { headers: { 'if-none-match': etag } })
    assert.equal(again.status, 304)
    assert.equal(again.headers.get('etag'), etag)
    assert.equal(again.headers.get('cache-control'), 'no-cache')
    assert.equal(again.headers.get('content-security-policy'), contentSecurityPolicy([sha(BOOT), sha(FLIGHT)]))
    assert.equal(await again.text(), '')
    // Another build's page: sent whole
    assert.equal((await fetch(`${origin}/`, { headers: { 'if-none-match': 'W/"another"' } })).status, 200)

    // The language catalog is kept the same way
    const catalog = await fetch(`${origin}/locales/panel.zho.json`)
    assert.equal(catalog.status, 200)
    assert.equal((await fetch(`${origin}/locales/panel.zho.json`, { headers: { 'if-none-match': catalog.headers.get('etag') ?? '' } })).status, 304)

    // fetch asks for gzip and unpacks it; the length on the wire is the packed one
    const packed = await fetch(`${origin}/_next/static/chunks/big.js`)
    assert.equal(packed.headers.get('content-encoding'), 'gzip')
    assert.equal(packed.headers.get('vary'), 'Accept-Encoding')
    assert.ok(Number(packed.headers.get('content-length')) < script.length / 10)
    assert.equal(await packed.text(), script)
    const plain = await fetch(`${origin}/_next/static/chunks/big.js`, { headers: { 'accept-encoding': 'identity' } })
    assert.equal(plain.headers.get('content-encoding'), null)
    assert.equal(Number(plain.headers.get('content-length')), script.length)
    assert.equal(plain.headers.get('etag'), packed.headers.get('etag'))
    // Too small to be worth packing
    assert.equal((await fetch(`${origin}/_next/static/chunks/b2.js`)).headers.get('content-encoding'), null)
  })

  it('works the hashes out again when the page is rebuilt', async (t) => {
    const out = fixtureExport()
    t.onTestFinished(out.cleanup)
    const origin = await serve(t, out.dir)
    assert.equal((await fetch(`${origin}/`)).headers.get('content-security-policy'), contentSecurityPolicy([sha(BOOT), sha(FLIGHT)]))
    fs.writeFileSync(path.join(out.dir, 'index.html'), '<html><body><script>rebuilt()</script></body></html>')
    assert.equal((await fetch(`${origin}/`)).headers.get('content-security-policy'), contentSecurityPolicy([sha('rebuilt()')]))
  })

  it('serves nothing outside the export, no dot files and no unknown types', async (t) => {
    const out = fixtureExport()
    t.onTestFinished(out.cleanup)
    fs.writeFileSync(path.join(out.dir, '.env'), 'X=1')
    fs.writeFileSync(path.join(out.dir, 'notes.md'), '# x')
    const origin = await serve(t, out.dir)
    for (const p of ['/../secret.json', '/..%2fsecret.json', '/%2e%2e/secret.json', '/.env', '/notes.md', '/_next', '/nothing.html', '/%E0%A4%A', '/vendor/i18next.js', '/app.js']) {
      const res = await fetch(`${origin}${p}`)
      assert.equal(res.status, 404, p)
    }
  })

  it('says how to build the pages when the export is missing, and the API still answers', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const origin = await serve(t, path.join(tmp.dir, 'out'))
    const page = await fetch(`${origin}/`, { headers: { 'x-panel-lang': 'eng' } })
    assert.equal(page.status, 503)
    assert.equal(((await page.json()) as { error: { message: string } }).error.message, 'The panel has not been built: run pnpm build:panel in brain/')
    assert.equal((await fetch(`${origin}/api/session`)).status, 200)
  })
})

describe('the real export', () => {
  const files = new PanelFiles(PANEL_EXPORT_DIR)
  it.skipIf(!files.built())('names every inline script of the built page in its CSP, and every script and stylesheet it loads is served', async (t) => {
    const origin = await serve(t, PANEL_EXPORT_DIR)
    const res = await fetch(`${origin}/`)
    assert.equal(res.status, 200)
    const html = await res.text()
    const policy = res.headers.get('content-security-policy') ?? ''
    const hashes = inlineScriptHashes(html)
    assert.ok(hashes.length > 0, 'a Next export has inline scripts')
    for (const h of hashes) assert.ok(policy.includes(`'sha256-${h}'`), h)
    assert.doesNotMatch(policy, /unsafe-inline/)
    const assets = [...html.matchAll(/(?:src|href)="(\/_next\/[^"]+)"/g)].map((m) => m[1]!)
    assert.ok(assets.length > 0)
    for (const asset of new Set(assets)) assert.equal((await fetch(`${origin}${asset}`)).status, 200, asset)
  })
})
