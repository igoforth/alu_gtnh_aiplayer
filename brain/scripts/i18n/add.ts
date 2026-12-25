// Merges translations into a catalog, so nobody edits .po syntax by hand.
//
//   node scripts/i18n/add.ts <lang> <domain> <map.json> [--part <name>]
//
// map.json is {"English key": "translation", …}. Entries already in the catalog are replaced. With --part the
// entries go to locales/<lang>/<domain>/<name>.po (several people can then work on one domain at once);
// without it, to locales/<lang>/<domain>.po. Entries are kept sorted by key.

import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { po } from 'gettext-parser'
import { DOMAINS, LANGUAGES, LOCALES_DIR, readCatalog } from '../../src/i18n/index.ts'

export interface PoEntry {
  msgid: string
  msgstr: string[]
  comments?: { reference?: string; extracted?: string }
}

/** The text of a .po or .pot file: the entries by key, sorted, none of them wrapped. */
export function compilePo(entries: readonly PoEntry[], headers: Record<string, string> = {}): string {
  return po
    .compile(
      {
        charset: 'utf-8',
        headers: { ...headers, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Transfer-Encoding': '8bit' },
        translations: { '': Object.fromEntries([{ msgid: '', msgstr: [''] }, ...entries].map((entry) => [entry.msgid, entry])) },
      },
      { foldLength: 0, sort: true },
    )
    .toString('utf8')
}

export function writeCatalog(file: string, entries: Record<string, string>, lang: string): void {
  const translations = Object.keys(entries).sort().map((key) => ({ msgid: key, msgstr: [entries[key]!] }))
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, compilePo(translations, { Language: lang }))
}

function main(): void {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { part: { type: 'string' } } })
  const [lang, domain, mapFile] = positionals
  if (!lang || !(LANGUAGES as readonly string[]).includes(lang) || lang === 'eng') throw new Error(`language must be one of ${LANGUAGES.filter((l) => l !== 'eng').join(', ')}`)
  if (!domain || !(DOMAINS as readonly string[]).includes(domain)) throw new Error(`domain must be one of ${DOMAINS.join(', ')}`)
  if (!mapFile) throw new Error('give the JSON file of {key: translation}')
  const map = JSON.parse(fs.readFileSync(mapFile, 'utf8')) as Record<string, unknown>
  const file = values.part ? path.join(LOCALES_DIR, lang, domain, `${values.part}.po`) : path.join(LOCALES_DIR, lang, `${domain}.po`)
  const entries = fs.existsSync(file) ? readCatalog(file) : {}
  for (const [key, text] of Object.entries(map)) {
    if (typeof text !== 'string' || text === '') throw new Error(`translation of ${JSON.stringify(key)} must be a non-empty string`)
    entries[key] = text
  }
  writeCatalog(file, entries, lang)
  console.log(`${path.relative(process.cwd(), file)}: ${Object.keys(map).length} entries merged, ${Object.keys(entries).length} in total`)
}

if (import.meta.main) main()
