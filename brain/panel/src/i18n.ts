// The panel's language: the viewer's choice (Settings, kept in this browser), otherwise the browser's own.
// Chinese of any region is zho; everything else is English, which needs no catalog because keys are English.
// The catalog is the brain's (/locales/panel.<lang>.json, read from locales/zho/panel/*.po), loaded before the
// panel first renders, and the language stays fixed until the page reloads.
//
// Text is written as English keys: `_('Literal sentence')` (the collector reads the literal), `t(key)` for a key
// held in a variable, `N_('…')` to mark a key where it is written and translate it with t() where it is shown.
// Components take `_` and `t` from useTranslation(); plain functions import them from here. Neither is called
// at module load: the catalog is not there yet.

import i18next from 'i18next'
import { initReactI18next, useTranslation as useReactTranslation } from 'react-i18next'

export type Lang = 'eng' | 'zho'
export type Vars = Record<string, string | number | null | undefined>
export type Translate = (key: string, vars?: Vars) => string

export const LANGUAGES: readonly (readonly [Lang, string])[] = [
  ['eng', 'English'],
  ['zho', '中文'],
]

const STORAGE_KEY = 'panel.lang'
const NAMESPACE = 'panel'

/** The language this viewer asked for: kept in this browser, otherwise the first the browser lists that we have. */
export function chosenLanguage(): Lang {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored === 'eng' || stored === 'zho') return stored
  } catch {
    /* private window or blocked storage: fall back to the browser */
  }
  const tags = navigator.languages?.length ? navigator.languages : [navigator.language]
  for (const tag of tags) {
    if (/^zh/i.test(tag)) return 'zho'
    if (/^en/i.test(tag)) return 'eng'
  }
  return 'eng'
}

export const panelI18n = i18next.createInstance()
let language: Lang = 'eng'

/** The panel's language (fixed once initI18n has run). */
export const currentLanguage = (): Lang => language
/** The panel language's locale: dates and numbers are written its way. */
export const locale = (): string => (language === 'zho' ? 'zh-CN' : 'en-US')

/** Fetches a language's catalog from the brain; a missing one leaves the English keys showing. */
async function fetchCatalog(lang: Lang): Promise<Record<string, string>> {
  try {
    const res = await fetch(`/locales/panel.${lang}.json`)
    return res.ok ? ((await res.json()) as Record<string, string>) : {}
  } catch {
    return {}
  }
}

/** Sets the panel up in a language: its catalog, i18next and react-i18next, and the page's lang attribute. */
export async function initI18n(lang: Lang = chosenLanguage(), catalog?: Record<string, string>): Promise<void> {
  language = lang
  const entries = catalog ?? (lang === 'eng' ? {} : await fetchCatalog(lang))
  await panelI18n.use(initReactI18next).init({
    lng: lang,
    fallbackLng: 'eng',
    resources: { [lang]: { [NAMESPACE]: entries } },
    ns: [NAMESPACE],
    defaultNS: NAMESPACE,
    keySeparator: false,
    nsSeparator: false,
    interpolation: { escapeValue: false },
    returnEmptyString: false,
    react: { useSuspense: false },
  })
  if (typeof document !== 'undefined') document.documentElement.lang = lang === 'zho' ? 'zh-CN' : 'en'
}

/** Text in the panel's language. The key must be a string literal (the collector reads it). */
export const _: Translate = (key, vars) => panelI18n.t(key, vars as Record<string, unknown>)

/** Translates a key held in a variable: one marked with N_() where it was written, or sent by the server. */
export const t: Translate = (key, vars) => panelI18n.t(key, vars as Record<string, unknown>)

/** Marks a string for the collector without translating it; call t() on it where it is shown. */
export const N_ = <K extends string>(key: K): K => key

/** The panel's text in a component, read through react-i18next: `const { _, t } = useTranslation()`. */
export function useTranslation(): { _: Translate; t: Translate; lang: Lang } {
  const { t: translate } = useReactTranslation(NAMESPACE)
  const text: Translate = (key, vars) => translate(key, vars as Record<string, unknown>)
  return { _: text, t: text, lang: language }
}

/** Switch language: remembered in this browser, applied by reloading. */
export function setLanguage(lang: Lang): void {
  try {
    localStorage.setItem(STORAGE_KEY, lang)
  } catch {
    /* not remembered; the reload still shows the browser's language */
  }
  location.reload()
}
