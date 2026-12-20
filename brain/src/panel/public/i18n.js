// The panel's language: the viewer's choice (Settings, kept in this browser), otherwise the browser's own.
// Chinese of any region is zho; everything else is English, which needs no catalog because keys are English.
// Loaded before every other module (top-level await), so tables built at load time are already translated.

import i18next from '/vendor/i18next.js'

const STORAGE_KEY = 'panel.lang'
export const LANGUAGES = [
  ['eng', 'English'],
  ['zho', '中文'],
]

function chosen() {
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

export const LANG = chosen()

const catalog = LANG === 'eng' ? {} : await fetch(`/locales/panel.${LANG}.json`).then((r) => (r.ok ? r.json() : {})).catch(() => ({}))

await i18next.init({
  lng: LANG,
  fallbackLng: 'eng',
  resources: { [LANG]: { panel: catalog } },
  ns: ['panel'],
  defaultNS: 'panel',
  keySeparator: false,
  nsSeparator: false,
  interpolation: { escapeValue: false },
  returnEmptyString: false,
})

document.documentElement.lang = LANG === 'zho' ? 'zh-CN' : 'en'

/** Text in the panel's language. The key must be a string literal (the collector reads it). */
export const _ = (key, vars) => i18next.t(key, vars)

/** Translates a key held in a variable: one marked with N_() where it was written, or sent by the server. */
export const t = (key, vars) => i18next.t(key, vars)

/** Marks a string for the collector without translating it; call t() on it where it is shown. */
export const N_ = (key) => key

/** Switch language: remembered in this browser, applied by reloading. */
export function setLanguage(lang) {
  try {
    localStorage.setItem(STORAGE_KEY, lang)
  } catch {
    /* not remembered; the reload still shows the browser's language */
  }
  location.reload()
}
