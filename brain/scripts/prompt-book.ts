// Everything the model can read, in one file you can edit, and the way back from that file to the source.
//
//   node scripts/prompt-book.ts export [--out <file>] [--only <prefix>,…] [--all]
//   node scripts/prompt-book.ts apply  [--in <file>] [--dry-run]
//
// The book holds the English text: the prompt files (prompts/eng), the manuals (manuals/*.en.md), and from the
// source every catalog key (`_()`, `N_()`, `t()`), every tool and parameter description, and every other string that
// reads as prose. A string from the source is shown as it is written there, so a result's format keeps its
// `{{name}}` and `${expression}` where the values go, and its escapes (`\n`, `\'`). Files whose text goes to the
// console, the operator or the owner's browser and never to the model (NOT_FOR_MODEL) are left out; --all takes
// them too.
//
// `apply` writes each entry whose text you changed back to where it came from. An entry is found again by its file
// and the hash of its text at export, so the book of an older tree still applies wherever that text did not change;
// an entry whose source did change since is reported and left alone. When a catalog key changes, its Chinese
// translation is carried to the new key (and listed, since it now says the old thing), and the templates are
// collected again. A source file that would no longer parse is not written. When everything applied, the book is
// written again from the tree, so it can be edited and applied over and over.

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import ts from 'typescript'
import { LOCALES_DIR, readCatalog } from '../src/i18n/index.ts'
import { extract, placeholders } from './i18n/collect.ts'
import { writeCatalog } from './i18n/add.ts'

const ROOT = path.join(import.meta.dirname, '..')
const DEFAULT_BOOK = path.join(ROOT, 'prompt-book.md')
const MARK = '@@@ '
/** Stand-ins for a space and a line break at either end of a source string, where an editor would lose them. */
const EDGE_SPACE = '␠'
const EDGE_BREAK = '␤'

export type Kind = 'file' | 'key' | 'spec' | 'text'

export interface Entry {
  kind: Kind
  /** Relative to brain/, with forward slashes. */
  file: string
  line: number
  text: string
  /** Where the text stands in its file (all of it, for kind `file`). */
  start: number
  end: number
}

export const hashOf = (text: string): string => createHash('sha1').update(text).digest('hex').slice(0, 10)

// ── Reading the source ──

const SCHEMA_HELPERS = new Set(['str', 'int', 'num', 'bool', 'arr', 'pos', 'obj'])
const I18N_CALLS = new Set(['_', 'N_', 't'])
const SPEC_PROPERTIES = new Set(['description', 'brief'])
const PROSE = /[A-Za-z]{2,}[,.:;!?)"']* [("']*[A-Za-z]{2,}/
const SQL = /^\s*(SELECT|INSERT|UPDATE|DELETE|CREATE|PRAGMA|WITH|ALTER|DROP|BEGIN|COMMIT)\b/
/** Calls whose text goes to the console or a test, never to the model. */
const NOT_SHOWN = /^(console\.|assert\b)|(^|\.)(log|warn|debug|info|trace)$/

type Literal = ts.StringLiteral | ts.NoSubstitutionTemplateLiteral | ts.TemplateExpression

const isLiteral = (node: ts.Node): node is Literal => ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)

function calls(node: ts.Node, names: Set<string>, argument: (name: string) => number): boolean {
  const parent = node.parent
  if (!ts.isCallExpression(parent) || !ts.isIdentifier(parent.expression) || !names.has(parent.expression.text)) return false
  return parent.arguments[argument(parent.expression.text)] === node
}

function kindOf(node: Literal): Kind | undefined {
  const parent = node.parent
  if (calls(node, I18N_CALLS, () => 0)) return 'key'
  if (ts.isPropertyAssignment(parent) && parent.initializer === node && ts.isIdentifier(parent.name) && SPEC_PROPERTIES.has(parent.name.text)) return 'spec'
  if (calls(node, SCHEMA_HELPERS, (name) => (name === 'obj' ? 1 : 0))) return 'spec'
  if (ts.isLiteralTypeNode(parent) || ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent) || ts.isExternalModuleReference(parent)) return undefined
  if ((ts.isPropertyAssignment(parent) || ts.isPropertySignature(parent) || ts.isEnumMember(parent)) && parent.name === node) return undefined
  if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) return undefined
  if (ts.isExpressionStatement(parent)) return undefined
  const raw = node.getText().slice(1, -1)
  if (!PROSE.test(raw) || SQL.test(raw)) return undefined
  if (ts.findAncestor(parent, (a) => ts.isCallExpression(a) && NOT_SHOWN.test(a.expression.getText()))) return undefined
  return 'text'
}

function scriptKind(file: string): ts.ScriptKind {
  return /\.m?js$/.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS
}

function parse(file: string, text: string): ts.SourceFile {
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file))
}

/** The strings of one source file that the model may read, outermost only, in the order they are written. */
export function sourceEntries(file: string, text: string): Entry[] {
  const source = parse(file, text)
  const out: Entry[] = []
  const visit = (node: ts.Node): void => {
    if (isLiteral(node)) {
      const kind = kindOf(node)
      if (kind) {
        const start = node.getStart() + 1
        const end = node.getEnd() - 1
        out.push({ kind, file, line: source.getLineAndCharacterOfPosition(start).line + 1, text: text.slice(start, end), start, end })
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return out
}

/** The catalog keys of a source file as the collector reads them, in the order they are written. */
export function catalogKeys(file: string, text: string): string[] {
  const keys: string[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && (node.expression.text === '_' || node.expression.text === 'N_')) {
      const arg = node.arguments[0]
      if (arg && (ts.isStringLiteral(arg) || ts.isNoSubstitutionTemplateLiteral(arg))) keys.push(arg.text)
    }
    ts.forEachChild(node, visit)
  }
  visit(parse(file, text))
  return keys
}

/**
 * Source whose text the model never reads: it goes to the console, to whoever runs the server, or to the owner's
 * browser. The panel's API answers a browser, and i18n/ is plumbing.
 */
const NOT_FOR_MODEL = [
  /^src\/(panel|i18n|bridge|vision)\//,
  /^src\/(main|managed|download)\.ts$/,
  // Talking to the model services: sign-in pages, connection errors, add-on downloads
  /^src\/llm\/(?!messages\.ts$)/,
  /^src\/store\/(config|server-settings)\.ts$/,
  // Loading the pack's data and its pictures
  /^src\/packdata\/(fetch|sqlite|icons|png|textures|index)\.ts$/,
]

/** Source files in the order the book shows them: what shapes the model's turns first. */
const SOURCE_ORDER = ['src/agent/', 'src/tools/', 'src/script/', 'src/design/']

function sourceFiles(root: string, all: boolean): string[] {
  const base = path.join(root, 'src')
  const files = (fs.readdirSync(base, { recursive: true }) as string[])
    .map((f) => `src/${f.split(path.sep).join('/')}`)
    .filter((f) => /(?<!\.d)\.(ts|js|mjs)$/.test(f) && (all ? !/^src\/(panel|i18n)\//.test(f) : !NOT_FOR_MODEL.some((re) => re.test(f))))
  const rank = (f: string): number => {
    const at = SOURCE_ORDER.findIndex((prefix) => f.startsWith(prefix))
    return at < 0 ? SOURCE_ORDER.length : at
  }
  return files.sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0))
}

function wholeFiles(root: string): string[] {
  const list = (dir: string, keep: (name: string) => boolean): string[] => fs.readdirSync(path.join(root, dir)).filter(keep).sort().map((name) => `${dir}/${name}`)
  return [...list('prompts/eng', (name) => name.endsWith('.md')), ...list('manuals', (name) => name.endsWith('.en.md'))]
}

/** Every entry of the tree as it stands now: what the model can read, or with `all` every string that reads as prose. */
export function scan(root: string = ROOT, all = false): Entry[] {
  const entries: Entry[] = []
  for (const file of wholeFiles(root)) {
    const text = fs.readFileSync(path.join(root, file), 'utf8')
    entries.push({ kind: 'file', file, line: 1, text, start: 0, end: text.length })
  }
  for (const file of sourceFiles(root, all)) entries.push(...sourceEntries(file, fs.readFileSync(path.join(root, file), 'utf8')))
  return entries
}

// ── The book ──

function shown(entry: Entry): string {
  if (entry.kind === 'file') return entry.text
  const edge = (run: string): string => run.replaceAll(' ', EDGE_SPACE).replaceAll('\n', EDGE_BREAK)
  return entry.text.replace(/^[ \n]+/, edge).replace(/[ \n]+$/, edge)
}

function read(kind: Kind, segment: string): string {
  if (kind === 'file') return segment
  const edge = (run: string): string => run.replaceAll(EDGE_SPACE, ' ').replaceAll(EDGE_BREAK, '\n')
  return segment.replace(/\n+$/, '').replace(new RegExp(`^[${EDGE_SPACE}${EDGE_BREAK}]+`), edge).replace(new RegExp(`[${EDGE_SPACE}${EDGE_BREAK}]+$`), edge)
}

const PREAMBLE = `Everything the model can read, as of this export. Edit the text under any "${MARK.trim()}" line, then run
"pnpm prompts:apply" in brain/ to write your changes back to where they came from.

- Leave the "${MARK.trim()}" lines as they are: they say where an entry lives and what it said when exported.
- "file" entries are whole files (prompts, manuals). The others are strings from the source, shown as written
  there: {{name}} and \${expression} stand for the values a result fills in, and escapes (\\n, \\') stay escapes.
  "key" is a catalog key, "spec" a tool or parameter description, "text" any other string that reads as prose.
- ${EDGE_SPACE} is a space and ${EDGE_BREAK} a line break at the very start or end of a string.
- Entries you leave alone change nothing, and deleting an entry from this file changes nothing either.
`

export function writeBook(entries: readonly Entry[]): string {
  const parts: string[] = [PREAMBLE]
  let section = ''
  for (const entry of entries) {
    const body = shown(entry)
    if (body.split('\n').some((line) => line.startsWith(MARK))) throw new Error(`${entry.file}:${entry.line}: a line of the text starts with "${MARK}", which the book keeps for its own lines`)
    if (entry.kind !== 'file' && entry.file !== section) {
      section = entry.file
      parts.push(`${MARK}section ${entry.file}\n`)
    }
    const where = entry.kind === 'file' ? entry.file : `${entry.file}:${entry.line}`
    parts.push(`${MARK}${entry.kind} ${where} ${hashOf(entry.text)}\n${body}\n${entry.kind === 'file' ? '' : '\n'}`)
  }
  return parts.join('')
}

export interface BookEntry {
  kind: Kind
  file: string
  /** The hash of the text at export. */
  hash: string
  text: string
}

export function readBook(book: string): BookEntry[] {
  const out: BookEntry[] = []
  const lines = book.split('\n')
  let at = lines.findIndex((line) => line.startsWith(MARK))
  while (at >= 0 && at < lines.length) {
    let next = at + 1
    while (next < lines.length && !lines[next]!.startsWith(MARK)) next++
    const [kind, where, hash] = lines[at]!.slice(MARK.length).split(' ')
    if (kind !== 'section') {
      if ((kind !== 'file' && kind !== 'key' && kind !== 'spec' && kind !== 'text') || !where || !hash) throw new Error(`line ${at + 1}: not a line this book wrote: ${lines[at]}`)
      const segment = lines.slice(at + 1, next).join('\n')
      out.push({ kind, file: kind === 'file' ? where : where.replace(/:\d+$/, ''), hash, text: read(kind, segment) })
    }
    at = next
  }
  return out
}

// ── Writing back ──

export interface Change {
  entry: Entry
  text: string
}

export interface Plan {
  changes: Change[]
  /** Entries that were edited but whose source no longer holds the exported text. */
  moved: BookEntry[]
}

/** Which entries of the book differ from what was exported, matched to where that text stands now. */
export function plan(book: readonly BookEntry[], current: readonly Entry[]): Plan {
  const byPlace = new Map<string, Entry[]>()
  for (const entry of current) {
    const place = `${entry.file}\n${hashOf(entry.text)}`
    byPlace.set(place, [...(byPlace.get(place) ?? []), entry])
  }
  const taken = new Map<string, number>()
  const changes: Change[] = []
  const moved: BookEntry[] = []
  for (const item of book) {
    const place = `${item.file}\n${item.hash}`
    // The n-th entry of a file with this text in the book is the n-th in the source
    const nth = taken.get(place) ?? 0
    taken.set(place, nth + 1)
    if (hashOf(item.text) === item.hash) continue
    const entry = byPlace.get(place)?.[nth]
    if (entry) changes.push({ entry, text: item.text })
    // Applied by an earlier run of this book: the source already says it
    else if (!byPlace.has(`${item.file}\n${hashOf(item.text)}`)) moved.push(item)
  }
  return { changes, moved }
}

export interface Applied {
  /** Files written (or that would be, in a dry run), with how many entries changed in each. */
  written: { file: string; entries: number }[]
  /** Source files left as they were because the edited text would not parse. */
  broken: { file: string; why: string }[]
  /** Catalog keys that changed: old → new. */
  renamed: { file: string; from: string; to: string }[]
  /** Files whose keys changed in number, so no translation could be carried. */
  recount: string[]
}

function syntaxError(file: string, text: string): string | undefined {
  const source = parse(file, text) as ts.SourceFile & { parseDiagnostics?: ts.DiagnosticWithLocation[] }
  const first = source.parseDiagnostics?.[0]
  if (!first) return undefined
  return `line ${source.getLineAndCharacterOfPosition(first.start).line + 1}: ${ts.flattenDiagnosticMessageText(first.messageText, ' ')}`
}

export function apply(changes: readonly Change[], root: string = ROOT, dryRun = false): Applied {
  const result: Applied = { written: [], broken: [], renamed: [], recount: [] }
  const byFile = new Map<string, Change[]>()
  for (const change of changes) byFile.set(change.entry.file, [...(byFile.get(change.entry.file) ?? []), change])
  for (const [file, list] of byFile) {
    const full = path.join(root, file)
    const before = fs.readFileSync(full, 'utf8')
    let after = before
    // From the end, so earlier positions stay where the scan found them
    for (const { entry, text } of [...list].sort((a, b) => b.entry.start - a.entry.start)) after = after.slice(0, entry.start) + text + after.slice(entry.end)
    if (file.startsWith('src/')) {
      const why = syntaxError(file, after)
      if (why) {
        result.broken.push({ file, why })
        continue
      }
      const was = catalogKeys(file, before)
      const now = catalogKeys(file, after)
      if (was.length !== now.length) result.recount.push(file)
      else was.forEach((from, i) => from !== now[i] && result.renamed.push({ file, from, to: now[i]! }))
    }
    if (!dryRun) fs.writeFileSync(full, after)
    result.written.push({ file, entries: list.length })
  }
  return result
}

/** Gives each renamed key its old translation, and drops the old key where no source uses it any more. */
export function carryTranslations(renamed: readonly { from: string; to: string }[], stillUsed: (key: string) => boolean, localesDir: string = LOCALES_DIR): string[] {
  const carried: string[] = []
  const dir = path.join(localesDir, 'zho')
  if (!fs.existsSync(dir)) return carried
  for (const name of fs.readdirSync(dir, { recursive: true }) as string[]) {
    if (!name.endsWith('.po')) continue
    const file = path.join(dir, name)
    const catalog = readCatalog(file)
    let touched = false
    for (const { from, to } of renamed) {
      const text = catalog[from]
      if (text === undefined) continue
      if (catalog[to] === undefined) {
        catalog[to] = text
        carried.push(to)
      }
      if (!stillUsed(from)) delete catalog[from]
      touched = true
    }
    if (touched) writeCatalog(file, catalog, 'zho')
  }
  return carried
}

// ── Command line ──

const short = (text: string): string => JSON.stringify(text.length > 90 ? `${text.slice(0, 90)}…` : text)

function exportBook(out: string, only: string[], all: boolean): void {
  const entries = scan(ROOT, all).filter((entry) => only.length === 0 || only.some((prefix) => entry.file.startsWith(prefix)))
  fs.writeFileSync(out, writeBook(entries))
  const count = (kind: Kind): number => entries.filter((entry) => entry.kind === kind).length
  console.log(`${path.relative(process.cwd(), out)}: ${count('file')} prompt and manual files, ${count('key')} catalog keys, ${count('spec')} tool and parameter descriptions, ${count('text')} other strings`)
}

function applyBook(input: string, dryRun: boolean): void {
  const book = readBook(fs.readFileSync(input, 'utf8'))
  // Whatever the book holds is written back, also what only --all exports
  const { changes, moved } = plan(book, scan(ROOT, true))
  const done = apply(changes, ROOT, dryRun)
  const verb = dryRun ? 'would change' : 'changed'
  for (const { file, entries } of done.written) console.log(`${verb} ${file}${file.startsWith('src/') ? ` (${entries} string${entries === 1 ? '' : 's'})` : ''}`)
  if (done.written.length === 0) console.log('nothing to write')

  if (!dryRun && done.renamed.length > 0) {
    // Every key any domain still uses, the panel's own source included: a catalog there may hold the same English
    const used = new Set([...extract().keys.values()].flatMap((found) => [...found.keys()]))
    const carried = new Set(carryTranslations(done.renamed, (key) => used.has(key)))
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'i18n', 'collect.ts')], { stdio: 'ignore' })
    console.log(`\n${done.renamed.length} catalog key(s) changed; the templates were collected again.`)
    for (const { file, from, to } of done.renamed) {
      console.log(`  ${file}: ${short(to)}${carried.has(to) ? ' (its Chinese still says the old text)' : ''}`)
      if (placeholders(from).join() !== placeholders(to).join()) console.log(`    its placeholders changed from {${placeholders(from).join(', ')}} to {${placeholders(to).join(', ')}}: the code still passes the old ones`)
    }
  }
  const pairs = done.written.filter(({ file }) => !file.startsWith('src/')).map(({ file }) => (file.startsWith('prompts/eng/') ? file.replace('prompts/eng/', 'prompts/zho/') : file.replace(/\.en\.md$/, '.md')))
  if (pairs.length > 0) console.log(`\nThe Chinese versions now say the old thing: ${pairs.join(', ')}`)

  for (const file of done.recount) console.error(`${file}: the number of catalog keys changed, so no translation was carried over`)
  for (const { file, why } of done.broken) console.error(`${file}: not written, the edited text does not parse (${why})`)
  for (const item of moved) console.error(`${item.file}: not written, the source no longer holds what was exported: ${short(item.text)}`)
  if (done.broken.length > 0 || moved.length > 0) process.exitCode = 1
  else if (!dryRun && done.written.length > 0) {
    // The book again from the tree as it now stands, so the next edit starts from what was just written
    const files = new Set(book.map((item) => item.file))
    fs.writeFileSync(input, writeBook(scan(ROOT, true).filter((entry) => files.has(entry.file))))
  }
  if (!dryRun && done.written.length > 0) console.log('\nNow: pnpm typecheck && pnpm test && pnpm translations:check (tests assert the English text they were written against).')
}

function main(): void {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: 'string' }, in: { type: 'string' }, only: { type: 'string' }, all: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false } },
  })
  const [command] = positionals
  if (command === 'export') exportBook(path.resolve(values.out ?? DEFAULT_BOOK), values.only ? values.only.split(',') : [], values.all)
  else if (command === 'apply') applyBook(path.resolve(values.in ?? DEFAULT_BOOK), values['dry-run'])
  else {
    console.error('usage: node scripts/prompt-book.ts export [--out <file>] [--only <prefix>,…] [--all] | apply [--in <file>] [--dry-run]')
    process.exitCode = 1
  }
}

if (import.meta.main) main()
