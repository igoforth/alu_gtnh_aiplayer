// The bodies of the long prompts: one Markdown file per prompt and language, brain/prompts/<lang>/<name>.md.
// eng is the source text and zho the original Chinese. A file is read the first time it is used and kept from then
// on; a language that lacks the file gets the eng one.
// Placeholders are {{name}}, filled from the value of the same name in `vars`. One without a value stays as written,
// so a later pass can fill it (the talk line's speaking style may itself contain {{name}}).

import fs from 'node:fs'
import path from 'node:path'
import { currentBotLanguage } from '../i18n/index.ts'
import type { Language } from '../i18n/index.ts'

export const PROMPTS_DIR = path.join(import.meta.dirname, '..', '..', 'prompts')

export const PROMPT_NAMES = ['common', 'persona', 'talk', 'work', 'helper', 'handoff-work', 'handoff-talk'] as const
export type PromptName = (typeof PROMPT_NAMES)[number]
export type PromptVars = Record<string, string | number>

/** A file's text with \n line ends and no trailing whitespace (the newline an editor adds); undefined when there is no such file. */
function readPrompt(file: string): string | undefined {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
  return text.replace(/\r\n?/g, '\n').trimEnd()
}

/** The prompts under one directory, each file of each language read once. */
export function promptFiles(dir: string): (name: PromptName, lang: Language) => string {
  const cache = new Map<string, string>()
  return (name, lang) => {
    const key = `${lang}/${name}`
    let text = cache.get(key)
    if (text === undefined) {
      text = readPrompt(path.join(dir, lang, `${name}.md`)) ?? (lang === 'eng' ? undefined : readPrompt(path.join(dir, 'eng', `${name}.md`)))
      if (text === undefined) throw new Error(`the prompt ${name} is missing: there is no ${path.join(dir, 'eng', `${name}.md`)}`)
      cache.set(key, text)
    }
    return text
  }
}

/** Replaces each {{name}} with its value in `vars`, leaving those without one as written. Values are not expanded again. */
export function fillPlaceholders(text: string, vars: PromptVars): string {
  return text.replace(/\{\{(\w+)\}\}/g, (whole, name: string) => (Object.hasOwn(vars, name) ? String(vars[name]) : whole))
}

const files = promptFiles(PROMPTS_DIR)

/** One prompt in a language (by default the bot's current one), with its placeholders filled. */
export function promptText(name: PromptName, vars: PromptVars = {}, lang: Language = currentBotLanguage()): string {
  return fillPlaceholders(files(name, lang), vars)
}
