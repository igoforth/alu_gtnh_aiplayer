// Collects the translation keys of the brain into `locales/<domain>.pot`, one template per domain.
//
//   node scripts/i18n/collect.ts            write the templates and print a summary
//   node scripts/i18n/collect.ts --check    write nothing; exit 1 when a template is out of date, a `_()` call
//                                           has no literal key, a catalog lacks a translation, or a
//                                           translation's {{placeholders}} differ from its key's
//   --domain <d>                            only that domain
//
// A key is the first argument of `_()` or `N_()`, and it must be a string literal. A file's domain comes from
// its path (DOMAIN_RULES), or from an `// i18n-domain: <domain>` line among its first five lines.

import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import ts from 'typescript'
import { po } from 'gettext-parser'
import { DOMAINS, LANGUAGES, LOCALES_DIR, readCatalog } from '../../src/i18n/index.ts'
import type { Domain } from '../../src/i18n/index.ts'

const ROOT = path.join(import.meta.dirname, '..', '..')

const DOMAIN_RULES: [RegExp, Domain][] = [
  [/^src\/panel\/public\//, 'panel'],
  [/^src\/panel\/[^/]+\.ts$/, 'server'],
  [/^src\/store\//, 'server'],
  [/^src\/main\.ts$/, 'server'],
  [/^src\//, 'agent'],
]

export interface Found {
  key: string
  file: string
  line: number
}

export interface Extraction {
  keys: Map<Domain, Map<string, Found[]>>
  unresolved: { file: string; line: number; text: string }[]
}

function sourceFiles(): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.(ts|js)$/.test(entry.name) && !entry.name.endsWith('.d.ts')) out.push(full)
    }
  }
  walk(path.join(ROOT, 'src'))
  return out.filter((f) => !f.includes(`${path.sep}i18n${path.sep}`)).sort()
}

export function domainOf(relative: string, text: string): Domain | undefined {
  const header = /^\/\/ i18n-domain: (\w+)/m.exec(text.split('\n').slice(0, 5).join('\n'))
  if (header && (DOMAINS as readonly string[]).includes(header[1]!)) return header[1] as Domain
  return DOMAIN_RULES.find(([re]) => re.test(relative))?.[1]
}

export function extract(files: string[] = sourceFiles()): Extraction {
  const keys = new Map<Domain, Map<string, Found[]>>(DOMAINS.map((d) => [d, new Map()]))
  const unresolved: Extraction['unresolved'] = []
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    if (!/\bN?_\(/.test(text)) continue
    const relative = path.relative(ROOT, file).split(path.sep).join('/')
    const domain = domainOf(relative, text)
    if (!domain) continue
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('.js') ? ts.ScriptKind.JS : ts.ScriptKind.TS)
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && (node.expression.text === '_' || node.expression.text === 'N_')) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1
        const arg = node.arguments[0]
        if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) {
          const found = keys.get(domain)!
          const list = found.get(arg.text) ?? []
          list.push({ key: arg.text, file: relative, line })
          found.set(arg.text, list)
        } else {
          unresolved.push({ file: relative, line, text: node.getText().slice(0, 120) })
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(source)
  }
  return { keys, unresolved }
}

export const placeholders = (text: string): string[] => [...new Set([...text.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((m) => m[1]!))].sort()

export function template(found: Map<string, Found[]>): string {
  const entries: Record<string, { msgid: string; msgstr: string[]; comments?: { reference?: string; extracted?: string } }> = {
    '': { msgid: '', msgstr: [''] },
  }
  for (const key of [...found.keys()].sort()) {
    const names = placeholders(key)
    entries[key] = {
      msgid: key,
      msgstr: [''],
      comments: {
        reference: found.get(key)!.map((f) => `${f.file}:${f.line}`).join('\n'),
        ...(names.length > 0 ? { extracted: `Keep the placeholders: ${names.map((n) => `{{${n}}}`).join(' ')}` } : {}),
      },
    }
  }
  return po
    .compile(
      { charset: 'utf-8', headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Transfer-Encoding': '8bit' }, translations: { '': entries } },
      { foldLength: 0, sort: true },
    )
    .toString('utf8')
}

/** A language's catalog files for a domain: the main file, then its parts in name order (a later file wins). */
function catalogFiles(lang: string, domain: Domain): string[] {
  const files = [path.join(LOCALES_DIR, lang, `${domain}.po`)]
  const parts = path.join(LOCALES_DIR, lang, domain)
  if (fs.existsSync(parts)) for (const name of fs.readdirSync(parts).sort()) if (name.endsWith('.po')) files.push(path.join(parts, name))
  return files.filter((f) => fs.existsSync(f))
}

/** The merged catalog, and every key that two files translate differently (only one of them would be shown). */
export function catalogFor(lang: string, domain: Domain): { entries: Record<string, string>; conflicts: string[] } {
  const entries: Record<string, string> = {}
  const from: Record<string, string> = {}
  const conflicts: string[] = []
  for (const file of catalogFiles(lang, domain)) {
    for (const [key, text] of Object.entries(readCatalog(file))) {
      if (key in entries && entries[key] !== text) {
        conflicts.push(`${JSON.stringify(key.slice(0, 80))}: ${path.relative(LOCALES_DIR, from[key]!)} says ${JSON.stringify(entries[key]!.slice(0, 40))}, ${path.relative(LOCALES_DIR, file)} says ${JSON.stringify(text.slice(0, 40))}`)
      }
      entries[key] = text
      from[key] = file
    }
  }
  return { entries, conflicts }
}

function main(): void {
  const { values } = parseArgs({ options: { check: { type: 'boolean', default: false }, domain: { type: 'string' } } })
  const domains = values.domain ? DOMAINS.filter((d) => d === values.domain) : [...DOMAINS]
  const { keys, unresolved } = extract()
  const problems: string[] = []
  for (const u of unresolved) {
    const domain = domainOf(u.file, fs.readFileSync(path.join(ROOT, u.file), 'utf8'))
    if (domain && domains.includes(domain)) problems.push(`${u.file}:${u.line}: key is not a string literal: ${u.text}`)
  }
  for (const domain of domains) {
    const found = keys.get(domain)!
    const file = path.join(LOCALES_DIR, `${domain}.pot`)
    const text = template(found)
    if (values.check) {
      if (!fs.existsSync(file) || fs.readFileSync(file, 'utf8') !== text) problems.push(`locales/${domain}.pot is out of date: run pnpm translations:collect`)
    } else {
      fs.mkdirSync(LOCALES_DIR, { recursive: true })
      fs.writeFileSync(file, text)
    }
    for (const lang of LANGUAGES) {
      if (lang === 'eng') continue
      const { entries: catalog, conflicts } = catalogFor(lang, domain)
      const missing = [...found.keys()].filter((k) => !catalog[k])
      const stale = Object.keys(catalog).filter((k) => !found.has(k))
      const mismatched = [...found.keys()].filter((k) => catalog[k] && placeholders(k).join() !== placeholders(catalog[k]!).join())
      console.log(`${domain}: ${found.size} keys; ${lang}: ${found.size - missing.length} translated, ${missing.length} missing, ${stale.length} stale`)
      if (values.check) {
        for (const k of missing.slice(0, 20)) problems.push(`${lang}/${domain}: no translation for ${JSON.stringify(k.slice(0, 100))}`)
        if (missing.length > 20) problems.push(`${lang}/${domain}: … and ${missing.length - 20} more without a translation`)
        for (const k of mismatched) problems.push(`${lang}/${domain}: placeholders differ for ${JSON.stringify(k.slice(0, 100))}`)
        for (const c of conflicts) problems.push(`${lang}/${domain}: two catalog files translate one key differently: ${c}`)
      }
      if (stale.length > 0) console.log(`  stale (in the catalog, not in the source): ${stale.slice(0, 5).map((k) => JSON.stringify(k.slice(0, 60))).join(', ')}${stale.length > 5 ? ' …' : ''}`)
    }
  }
  if (problems.length > 0) {
    for (const p of problems) console.error(p)
    process.exitCode = 1
  }
}

if (import.meta.main) main()
