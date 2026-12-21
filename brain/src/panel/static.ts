// The panel's pages: the Next.js static export in panel/out (built by `pnpm build:panel`), served by PanelServer.
//
// The CSP stays strict (script-src 'self', no 'unsafe-inline'), but an exported page carries a few inline scripts of
// its own: the bundler's bootstrap and the React Server Components payload (self.__next_f.push(...)). Each HTML file is
// answered with a CSP that names exactly its inline scripts by their sha256, computed here from the file when it is
// served and kept until the file changes. Nothing else may run inline.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

/** Where `next build` writes the export (brain/panel/out). */
export const PANEL_EXPORT_DIR = path.join(import.meta.dirname, '..', '..', 'panel', 'out')

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
}

/** The policy every answer carries; an HTML page from the export adds its inline scripts' hashes to script-src. */
export function contentSecurityPolicy(scriptHashes: readonly string[] = []): string {
  const scripts = ["'self'", ...scriptHashes.map((h) => `'sha256-${h}'`)].join(' ')
  return `default-src 'self'; script-src ${scripts}; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'`
}

/** Types a browser runs as script; a <script> of any other type (JSON data, for one) never runs, so needs no hash. */
const SCRIPT_TYPES = new Set(['', 'text/javascript', 'application/javascript', 'module'])

/**
 * The sha256 (base64) of every inline script in a page, in order, each once. A script element's text is raw: the
 * browser hashes exactly the characters between the tags, so these are taken as they are in the file.
 */
export function inlineScriptHashes(html: string): string[] {
  const hashes = new Set<string>()
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    const attrs = m[1] ?? ''
    if (/\ssrc\s*=/i.test(attrs)) continue
    const type = /\stype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase() ?? ''
    if (!SCRIPT_TYPES.has(type)) continue
    hashes.add(crypto.createHash('sha256').update(m[2] ?? '', 'utf8').digest('base64'))
  }
  return [...hashes]
}

export interface PanelFile {
  file: string
  type: string
  /** Content-hashed build output (under _next/static/): the same name never has other content. */
  immutable: boolean
  /** The CSP for this answer: only HTML pages have one of their own. */
  policy?: string
}

/** The export's files: which file a path names, its type, and for a page the CSP its inline scripts need. */
export class PanelFiles {
  readonly root: string
  private readonly policies = new Map<string, { stamp: string; policy: string }>()

  constructor(root: string = PANEL_EXPORT_DIR) {
    this.root = root
  }

  /** Whether the export has been built (it has a page to serve). */
  built(): boolean {
    return fs.existsSync(path.join(this.root, 'index.html'))
  }

  /**
   * The file a path inside the export names ('' or '/' is the page), or undefined. Only plain names: no dot files,
   * nothing outside the export, nothing but the types above.
   */
  resolve(relative: string): PanelFile | undefined {
    let name: string
    try {
      name = decodeURIComponent(relative.replace(/^\/+/, ''))
    } catch {
      return undefined
    }
    if (name === '' || name.endsWith('/')) name += 'index.html'
    const parts = name.split('/')
    if (parts.some((p) => p === '' || p.startsWith('.') || !/^[A-Za-z0-9._~@[\]()+-]+$/.test(p))) return undefined
    const file = path.join(this.root, ...parts)
    if (!file.startsWith(this.root + path.sep)) return undefined
    const type = TYPES[path.extname(file)]
    if (!type || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return undefined
    const immutable = parts[0] === '_next' && parts[1] === 'static'
    return { file, type, immutable, ...(type.startsWith('text/html') ? { policy: this.policyOf(file) } : {}) }
  }

  /** A page's CSP, worked out again only when the file has changed (a new build). */
  private policyOf(file: string): string {
    const stat = fs.statSync(file)
    const stamp = `${stat.mtimeMs}/${stat.size}`
    const known = this.policies.get(file)
    if (known?.stamp === stamp) return known.policy
    const policy = contentSecurityPolicy(inlineScriptHashes(fs.readFileSync(file, 'utf8')))
    this.policies.set(file, { stamp, policy })
    return policy
  }
}
