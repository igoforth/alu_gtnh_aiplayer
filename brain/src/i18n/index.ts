// Translation catalogs and the languages the brain speaks.
//
// Keys are English sentences, and English needs no catalog: a key with no translation is shown as written.
// Other languages are gettext catalogs: `locales/<domain>.pot` is collected from the source
// (`pnpm translations:collect`), and `locales/<lang>/<domain>.po` holds that language's text.
// Placeholders are i18next's `{{name}}`, so a translation can put them in any order.
//
// Three domains, chosen by file (see scripts/i18n/collect.ts):
// - panel:  the panel in the browser, in the viewer's language;
// - server: what the panel server says back (errors, validation), in the language the request asks for;
// - agent:  everything the model reads or says (prompts, tool results, events), in the bot's language.
//
// `_()` must be called with a string literal so the collector can find it; `t()` translates a key held in a
// variable. A table built at module load marks its strings with `N_()` and translates them with `t()` where they
// are shown, because the language is only
// known once the config is loaded and can change while the brain runs.

import fs from 'node:fs'
import path from 'node:path'
import { createInstance } from 'i18next'
import { po } from 'gettext-parser'
import { filter, map, pipe } from 'rambda'

export const LANGUAGES = ['eng', 'zho'] as const
export type Language = (typeof LANGUAGES)[number]
/** What each language is called in that language. */
export const LANGUAGE_NAMES: Record<Language, string> = { eng: 'English', zho: '中文' }
export const DOMAINS = ['panel', 'server', 'agent'] as const
export type Domain = (typeof DOMAINS)[number]
export type Vars = Record<string, string | number | boolean>
export type Translate = (key: string, vars?: Vars) => string

export const LOCALES_DIR = path.join(import.meta.dirname, '..', '..', 'locales')

export function isLanguage(value: unknown): value is Language {
  return typeof value === 'string' && (LANGUAGES as readonly string[]).includes(value)
}

/** A language tag or an Accept-Language list → one of ours. Chinese of any region is `zho`; anything else falls back. */
export function languageOf(tags: string | undefined, fallback: Language): Language {
  if (!tags) return fallback
  for (const part of tags.split(',')) {
    const tag = part.split(';')[0]!.trim().toLowerCase()
    if (tag === 'zho' || tag === 'zh' || tag.startsWith('zh-') || tag.startsWith('zh_')) return 'zho'
    if (tag === 'eng' || tag === 'en' || tag.startsWith('en-') || tag.startsWith('en_')) return 'eng'
  }
  return fallback
}

/** One .po file → msgid → msgstr, translated entries only. */
export function readCatalog(file: string): Record<string, string> {
  return pipe(
    Object.values(po.parse(fs.readFileSync(file)).translations).flatMap((context) => Object.entries(context)),
    map(([msgid, entry]) => [msgid, entry.msgstr[0] ?? ''] as const),
    filter(([msgid, text]) => msgid !== '' && text !== ''),
    Object.fromEntries<string>,
  )
}

/** Every catalog under `dir`: `<lang>/<domain>.po`, plus any `<lang>/<domain>/*.po` parts. */
export function loadResources(dir: string = LOCALES_DIR): Partial<Record<Language, Partial<Record<Domain, Record<string, string>>>>> {
  const out: Partial<Record<Language, Partial<Record<Domain, Record<string, string>>>>> = {}
  for (const lang of LANGUAGES) {
    for (const domain of DOMAINS) {
      const files = [path.join(dir, lang, `${domain}.po`)]
      const parts = path.join(dir, lang, domain)
      if (fs.existsSync(parts)) for (const name of fs.readdirSync(parts).sort()) if (name.endsWith('.po')) files.push(path.join(parts, name))
      const entries: Record<string, string> = {}
      for (const file of files) if (fs.existsSync(file)) Object.assign(entries, readCatalog(file))
      if (Object.keys(entries).length > 0) ((out[lang] ??= {})[domain] = entries)
    }
  }
  return out
}

const resources = loadResources()
const i18n = createInstance()
void i18n.init({
  resources: resources as Record<string, Record<string, Record<string, string>>>,
  lng: 'eng',
  fallbackLng: 'eng',
  ns: [...DOMAINS],
  defaultNS: 'agent',
  // A key collected in one domain resolves from any: store errors, for example, reach both tools and the panel.
  fallbackNS: [...DOMAINS],
  // Keys are sentences: dots and colons are text, not paths.
  keySeparator: false,
  nsSeparator: false,
  interpolation: { escapeValue: false },
  returnEmptyString: false,
  initAsync: false,
})

/** Text of one domain in one language. */
export function translator(domain: Domain, lang: Language): Translate {
  const t = i18n.getFixedT(lang, domain)
  return (key, vars) => (vars ? t(key, vars) : t(key))
}

/** A panel domain's catalog for one language, as the browser loads it. */
export function panelCatalog(lang: Language): Record<string, string> {
  return resources[lang]?.panel ?? {}
}

/** Marks a string for the collector without translating it; translate it where it is shown. */
export const N_ = (key: string): string => key

/**
 * An error whose message is translatable: `key` is the English key (marked with N_ at the throw site), `vars` its
 * placeholders. `message` is the English text, so logs read the same as before.
 */
export class TextError extends Error {
  readonly key: string
  readonly vars: Vars | undefined
  constructor(key: string, vars?: Vars) {
    super(translator('server', 'eng')(key, vars))
    this.name = 'TextError'
    this.key = key
    this.vars = vars
  }
}

// The language a setting falls back to when it is missing: English, or AIPLAYER_LANGUAGE when set. Tests set
// it: English in general, Chinese in those whose subject is the Chinese text.
let fallbackLanguage: Language = isLanguage(process.env.AIPLAYER_LANGUAGE) ? process.env.AIPLAYER_LANGUAGE : 'eng'
export function setFallbackLanguage(lang: Language): void {
  fallbackLanguage = lang
}
export function defaultLanguage(): Language {
  return fallbackLanguage
}

// The bot's language: what it reads and says. main.ts points this at the live config.
let botLanguage: () => Language = defaultLanguage
export function useBotLanguage(get: () => Language): void {
  botLanguage = get
}
export function currentBotLanguage(): Language {
  return botLanguage()
}
