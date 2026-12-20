// Which of the names packdata carries is the one the bot uses. Packdata comes from a Chinese client: `name` is the
// Chinese name the game shows there, `en` (`descEn`, a guide page's English version) the English original where it
// differs. When the bot speaks English it gets the English variant, and the Chinese one where there is none; in
// Chinese it gets the Chinese one. Search keeps matching both languages; only naming goes through here.

import { currentBotLanguage } from '../i18n/index.ts'
import type { Language } from '../i18n/index.ts'

export interface Named {
  name: string
  en?: string | undefined
}

/** Whether game names are given in English: the bot (or the language asked for) is English. */
export function englishNames(lang: Language = currentBotLanguage()): boolean {
  return lang === 'eng'
}

/**
 * The name packdata has in that language, or undefined: in English `en` (packdata omits it when it equals `name`, so
 * for items and quests use gameName), in Chinese `name`. For names that have a better source than `name` when the
 * English is missing (the English name the server gave).
 */
export function localName(thing: Named, lang: Language = currentBotLanguage()): string | undefined {
  return englishNames(lang) ? thing.en : thing.name
}

/** An item, block, fluid, quest or chapter by its name in the bot's language: `en` in English when there is one, else `name`. */
export function gameName(thing: Named, lang: Language = currentBotLanguage()): string {
  return localName(thing, lang) ?? thing.name
}

/** A quest's or chapter's description in the bot's language: `descEn` in English when there is one, else `desc`. */
export function gameDescription(thing: { desc: string; descEn?: string | undefined }, lang: Language = currentBotLanguage()): string {
  return englishNames(lang) && thing.descEn ? thing.descEn : thing.desc
}

/**
 * A thing whose own record names it only in Chinese (a chisel variant, a multiblock, a recipe-book fluid): in English
 * the English name found for it elsewhere (`english()`: its item's or its fluid's `en`), else its own name.
 */
export function ownName(own: string, english: () => string | undefined, lang: Language = currentBotLanguage()): string {
  return (englishNames(lang) ? english() : undefined) ?? own
}

/** The name in the other language, for showing beside the one in use: the Chinese one in English, `en` in Chinese. */
export function otherName(thing: Named, lang: Language = currentBotLanguage()): string | undefined {
  if (!englishNames(lang)) return thing.en
  return thing.en !== undefined && thing.en !== thing.name ? thing.name : undefined
}
