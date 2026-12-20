// Loads one of the panel's browser modules under Node, for the ones that never touch the page (logmodel.js,
// markdown.js). They import i18n.js, which needs three things from the browser: the i18next build at the panel
// server's /vendor path, the language kept in localStorage, and that language's catalog fetched from the server.
// Here they come from the i18next package, the language asked for, and the catalog read from locales/.
// Modules are cached per test file, so a file loads its panel modules in one language (the fallback, zho in tests).

import { vi } from 'vitest'
import { defaultLanguage, panelCatalog } from '../src/i18n/index.ts'
import type { Language } from '../src/i18n/index.ts'

vi.mock('/vendor/i18next.js', async () => ({ default: (await import('i18next')).default }))

export async function panelModule<T>(name: string, lang: Language = defaultLanguage()): Promise<T> {
  const g = globalThis as Record<string, unknown>
  const saved = {
    document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
    localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
    fetch: g.fetch as typeof fetch,
  }
  const browserFetch: typeof fetch = async (input, init) =>
    typeof input === 'string' && input === `/locales/panel.${lang}.json` ? new Response(JSON.stringify(panelCatalog(lang))) : saved.fetch(input, init)
  Object.defineProperty(globalThis, 'document', { configurable: true, writable: true, value: { documentElement: {} } })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => lang, setItem: () => {} } })
  g.fetch = browserFetch
  try {
    return (await import(new URL(`../src/panel/public/${name}`, import.meta.url).href)) as T
  } finally {
    for (const key of ['document', 'localStorage'] as const) {
      const descriptor = saved[key]
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else delete g[key]
    }
    g.fetch = saved.fetch
  }
}
