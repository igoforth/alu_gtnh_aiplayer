// The panel's catalogs as the brain serves them (/locales/panel.<lang>.json), read from brain/locales the same way.
// Loaded by address so the panel's type check does not follow it into the brain's sources.

import path from 'node:path'
import type { Lang } from '@/i18n'
import { initI18n } from '@/i18n'

const brainI18n = path.join(import.meta.dirname, '..', '..', 'src', 'i18n', 'index.ts')
const { panelCatalog } = (await import(/* @vite-ignore */ brainI18n)) as { panelCatalog(lang: Lang): Record<string, string> }

export { panelCatalog }

/** Sets the panel's language up for a test file, with the real catalog. */
export function useLanguage(lang: Lang): Promise<void> {
  return initI18n(lang, lang === 'eng' ? {} : panelCatalog(lang))
}
