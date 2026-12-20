// Text the model reads or says, in the bot's current language (domain `agent`).
import { currentBotLanguage, translator } from './index.ts'
import type { Language, Translate, Vars } from './index.ts'

export { N_ } from './index.ts'

const cache = new Map<Language, Translate>()

/** Text for a literal key (the collector reads it). */
export function _(key: string, vars?: Vars): string {
  return t(key, vars)
}

/** Translates a key held in a variable: one marked with N_() where it was written. */
export function t(key: string, vars?: Vars): string {
  const lang = currentBotLanguage()
  let text = cache.get(lang)
  if (!text) cache.set(lang, (text = translator('agent', lang)))
  return text(key, vars)
}
