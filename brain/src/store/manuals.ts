// i18n-domain: agent
// Manuals: how to do a certain kind of work. The model reads one (read_manual) only when it is about to do that kind
// of thing; they aren't put into the prompt every turn.
// There are two sources: default manuals shipped with the code (brain/manuals/*.md), and those the owner wrote in the
// data directory (<data directory>/manuals/*.md).
// With the same name, the owner's overrides the default; deleting the owner's restores the default.
// File format: the first line is a sentence saying when to read it, which appears in the prompt's table of contents;
// the body (Markdown) follows.
// A default manual can have a translation beside it (<name>.en.md), read in its place when the bot speaks that
// language; the name stays the same. The owner's manuals are read as written, whatever the bot's language.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { N_, t } from '../i18n/agent.ts'
import { currentBotLanguage } from '../i18n/index.ts'
import type { Language, Vars } from '../i18n/index.ts'
import { ensureDir, writeFileAtomic } from './files.ts'
import { parseJson, stringsOf } from '../util.ts'

export const MANUAL_NAME_MAX_CHARS = 40
export const MANUAL_SUMMARY_MAX_CHARS = 500
/**
 * A manual is given to the model whole (the "size limit for a single tool result" doesn't cut it), so the body needs
 * a limit of its own. The longest shipped manual fits with room to spare, so that the owner can save an edited copy.
 */
export const MANUAL_BODY_MAX_CHARS = 50_000
export const USER_MANUALS_MAX = 50
/**
 * Manuals it wrote itself (writing down a method the owner taught it): at most this many, each body at most this many
 * characters.
 */
export const SELF_MANUALS_MAX = 20
export const SELF_MANUAL_BODY_MAX_CHARS = 4000
/**
 * Records which ones it wrote itself (they are in the same directory as the owner's, and the owner can view, change
 * and delete them on the panel just the same).
 */
const SELF_INDEX = '.self.json'

const SUFFIX = '.md'
/** A default manual's translation into a language. The plain `<name>.md` is the Chinese original. */
const TRANSLATION_SUFFIX: Partial<Record<Language, string>> = { eng: '.en.md' }

export interface Manual {
  name: string
  /** One sentence: when to read this one. */
  summary: string
  body: string
  /** default: shipped with the code; user: written by the owner on the panel, or a default manual they changed. */
  source: 'default' | 'user'
  /** This one of the owner's overrides a default manual of the same name. */
  overridesDefault: boolean
  /** It (the model) wrote this one itself: a method the owner taught it, written down. */
  self?: boolean
}

/**
 * A manual that cannot be saved or removed: a bad name, a text too long. The message is in the bot's language,
 * because the model reads it too (write_manual); `key` and `vars` let the panel show it in the viewer's language.
 */
export class ManualError extends Error {
  readonly key: string
  readonly vars: Vars | undefined
  constructor(key: string, vars?: Vars) {
    super(t(key, vars))
    this.name = 'ManualError'
    this.key = key
    this.vars = vars
  }
}

/**
 * A manual's name is its file name (without the extension): letters, digits, Chinese characters, underscores and
 * hyphens, starting with a letter, digit or Chinese character.
 * Without dots, slashes and whitespace, a path built from it can't leave the manuals directory.
 */
export function isValidManualName(name: string): boolean {
  return name.length <= MANUAL_NAME_MAX_CHARS && /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(name)
}

function parse(text: string): { summary: string; body: string } {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
  while (lines.length > 0 && lines[0]!.trim() === '') lines.shift()
  const summary = (lines.shift() ?? '').trim()
  return { summary, body: lines.join('\n').trim() }
}

/**
 * Fingerprint of the content: once a manual has been changed, the old copy the model has no longer counts as "read".
 */
export function manualVersion(m: Pick<Manual, 'summary' | 'body'>): string {
  return crypto.createHash('sha256').update(`${m.summary}\n${m.body}`).digest('hex').slice(0, 8)
}

function endMarker(name: string, version: string): string {
  return `[end of manual "${name}", version ${version}]`
}

/**
 * The whole manual as read_manual gives it to the model. The last line is used to recognize that "this tool result is
 * the complete original text of a manual".
 */
export function manualText(m: Manual): string {
  const by = m.self ? ' (written by you, from what your owner taught you)' : m.source === 'user' ? ' (written by your owner)' : ''
  return `Manual "${m.name}"${by}: ${m.summary}\n\n${m.body}\n\n${endMarker(m.name, manualVersion(m))}`
}

/** If a tool result is the complete original text of a manual (not cut), returns which one and which version. */
export function manualInText(content: string): { name: string; version: string } | undefined {
  const m = /\[end of manual "([^"\n]+)", version ([0-9a-f]{8})\]\s*$/.exec(content)
  return m ? { name: m[1]!, version: m[2]! } : undefined
}

function readFile(file: string): { summary: string; body: string } | undefined {
  try {
    const text = parse(fs.readFileSync(file, 'utf8'))
    return text.summary.length > 0 ? text : undefined
  } catch {
    return undefined /* a file that can't be read counts as absent */
  }
}

/**
 * One manual per valid `<name>.md` in the directory. With `translation` (a suffix such as `.en.md`), the file
 * `<name><translation>` is read in place of `<name>.md` when it is there and readable. A translation file is never a
 * manual of its own: its name has a dot.
 */
function readDir(dir: string, source: Manual['source'], translation?: string): Manual[] {
  let names: string[]
  try {
    names = fs.readdirSync(dir)
  } catch {
    return [] // the directory doesn't exist yet: no manuals
  }
  const read = (name: string): Manual | undefined => {
    const text = (translation && names.includes(name + translation) && readFile(path.join(dir, name + translation))) || readFile(path.join(dir, name + SUFFIX))
    return text && { name, ...text, source, overridesDefault: false }
  }
  return names.sort().filter((file) => file.endsWith(SUFFIX)).map((file) => file.slice(0, -SUFFIX.length)).filter(isValidManualName).map(read).filter((m) => m !== undefined)
}

export class ManualStore {
  private readonly defaultDir: string
  private readonly userDir: string

  constructor(defaultDir: string, userDir: string) {
    this.defaultDir = defaultDir
    this.userDir = userDir
  }

  /**
   * Default manuals shipped with the code. In the bot's language when they are translated into it, otherwise the
   * Chinese originals.
   */
  defaults(): Manual[] {
    return readDir(this.defaultDir, 'default', TRANSLATION_SUFFIX[currentBotLanguage()])
  }

  /**
   * All manuals the model can see: the defaults first (with the owner's version in place of any they changed), those
   * the owner wrote themselves after.
   */
  list(): Manual[] {
    const own = this.selfNames()
    const user = new Map(readDir(this.userDir, 'user').map((m) => [m.name, own.has(m.name) ? { ...m, self: true } : m]))
    const out: Manual[] = []
    for (const d of this.defaults()) {
      const mine = user.get(d.name)
      user.delete(d.name)
      out.push(mine ? { ...mine, overridesDefault: true } : d)
    }
    out.push(...[...user.values()].sort((a, b) => a.name.localeCompare(b.name)))
    return out
  }

  /** Finds one by name, disregarding case and an extra .md at the end. */
  get(name: string): Manual | undefined {
    const wanted = name.trim().replace(/\.md$/i, '')
    const all = this.list()
    return all.find((m) => m.name === wanted) ?? all.find((m) => m.name.toLowerCase() === wanted.toLowerCase())
  }

  /**
   * Creates or rewrites one of the owner's manuals. With the same name as a default manual it overrides that default.
   * Throws a ManualError when it is invalid.
   */
  save(input: { name: string; summary: string; body: string }): Manual {
    const name = input.name.trim()
    const summary = input.summary.replace(/\s+/g, ' ').trim()
    const body = input.body.replace(/\r\n/g, '\n').trim()
    const rules: readonly (readonly [wrong: boolean, key: string, vars?: Vars])[] = [
      [!isValidManualName(name), N_('A manual name can only have letters, digits, Chinese characters, underscores and hyphens (no spaces, dots or slashes), at most {{max}} characters'), { max: MANUAL_NAME_MAX_CHARS }],
      [summary.length === 0, N_('Write one line saying when to read this manual: it goes in the list of manuals the model sees')],
      [summary.length > MANUAL_SUMMARY_MAX_CHARS, N_('The line saying when to read this manual can be at most {{max}} characters'), { max: MANUAL_SUMMARY_MAX_CHARS }],
      [body.length === 0, N_('The text of the manual cannot be empty')],
      [body.length > MANUAL_BODY_MAX_CHARS, N_('The text of the manual is {{length}} characters; it can be at most {{max}}. If it is too long, split it into several manuals'), { length: body.length, max: MANUAL_BODY_MAX_CHARS }],
    ]
    const broken = rules.find(([wrong]) => wrong)
    if (broken) throw new ManualError(broken[1], broken[2])
    const existing = this.list()
    // Names ignore case: this avoids having both Base and base, which neither the model nor people could tell apart
    const clash = existing.find((m) => m.name !== name && m.name.toLowerCase() === name.toLowerCase())
    if (clash) throw new ManualError(N_('There is already a manual named "{{name}}" (names ignore case)'), { name: clash.name })
    const mine = existing.filter((m) => m.source === 'user')
    if (!mine.some((m) => m.name === name) && mine.length >= USER_MANUALS_MAX) {
      throw new ManualError(N_('There can be at most {{max}} manuals of your own'), { max: USER_MANUALS_MAX })
    }
    writeFileAtomic(this.userFile(name), `${summary}\n\n${body}\n`)
    return { name, summary, body, source: 'user', overridesDefault: this.defaults().some((d) => d.name === name) }
  }

  /**
   * It writes a manual itself (or rewrites one it wrote). It can't override default manuals or the owner's; there are
   * limits on number and length.
   * Throws a ManualError when it is invalid, with a message for the model (English).
   */
  saveOwn(input: { name: string; summary: string; body: string }): Manual {
    const name = input.name.trim()
    const own = this.selfNames()
    const taken = this.list().find((m) => m.name.toLowerCase() === name.toLowerCase())
    // These messages were written for the model in English and read the same in every language, so they are not
    // marked for translation: a key without a translation is its own text.
    if (taken && !taken.self) {
      throw new ManualError('there already is a manual named "{{name}}" ({{whose}}): pick another name for yours', { name: taken.name, whose: taken.source === 'default' ? 'a built-in one' : 'written by your owner' })
    }
    if (!taken && own.size >= SELF_MANUALS_MAX) {
      throw new ManualError('you have written {{written}} manuals, the most you can keep ({{max}}): rewrite one of yours instead ({{names}})', { written: own.size, max: SELF_MANUALS_MAX, names: [...own].join(', ') })
    }
    const body = input.body.replace(/\r\n/g, '\n').trim()
    if (body.length > SELF_MANUAL_BODY_MAX_CHARS) {
      throw new ManualError('the text is {{length}} characters; a manual of yours can be at most {{max}}. Keep what your owner taught and what to do, drop the rest, or split it in two', { length: body.length, max: SELF_MANUAL_BODY_MAX_CHARS })
    }
    let saved: Manual
    try {
      saved = this.save({ name: taken?.name ?? name, summary: input.summary, body })
    } catch (e) {
      // save's message is already in the bot's language: pass it on as it is
      throw e instanceof ManualError ? new ManualError('the manual was not saved: {{reason}}', { reason: e.message }) : e
    }
    own.add(saved.name)
    writeFileAtomic(path.join(this.userDir, SELF_INDEX), JSON.stringify([...own].sort()))
    return { ...saved, self: true }
  }

  /** Which ones it wrote itself (those whose file is gone don't count). */
  private selfNames(): Set<string> {
    try {
      const names = stringsOf(parseJson(fs.readFileSync(path.join(this.userDir, SELF_INDEX), 'utf8')))
      return new Set(names.filter((n) => fs.existsSync(path.join(this.userDir, `${n}${SUFFIX}`))))
    } catch {
      return new Set()
    }
  }

  /**
   * Deletes the owner's version. If it overrides a default manual, the default comes back. Returns whether anything
   * was deleted.
   */
  remove(name: string): boolean {
    if (!isValidManualName(name)) throw new ManualError(N_('Invalid manual name'))
    const file = this.userFile(name)
    if (!fs.existsSync(file)) return false
    fs.rmSync(file)
    return true
  }

  private userFile(name: string): string {
    ensureDir(this.userDir)
    const file = path.join(this.userDir, `${name}${SUFFIX}`)
    // The name has already been checked; confirm once more here that the resulting path is inside the manuals
    // directory
    if (path.dirname(path.resolve(file)) !== path.resolve(this.userDir)) throw new ManualError(N_('Invalid manual name'))
    return file
  }
}
