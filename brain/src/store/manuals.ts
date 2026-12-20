// i18n-domain: agent
// 手册：某一类活具体怎么做。模型要干那类事时才去读（read_manual），不是每一轮都塞进提示词。
// 两处来源：随代码发布的默认手册（brain/manuals/*.md），和数据目录里主人自己写的（<数据目录>/manuals/*.md）。
// 同名时主人的那本盖住默认的；删掉主人的那本就恢复默认。
// 文件格式：第一行是一句“什么时候看这本”，会出现在提示词的手册目录里；后面是正文（Markdown）。
// A default manual can have a translation beside it (<name>.en.md), read in its place when the bot speaks that
// language; the name stays the same. The owner's manuals are read as written, whatever the bot's language.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { N_, t } from '../i18n/agent.ts'
import { currentBotLanguage } from '../i18n/index.ts'
import type { Language, Vars } from '../i18n/index.ts'
import { ensureDir, writeFileAtomic } from './files.ts'

export const MANUAL_NAME_MAX_CHARS = 40
export const MANUAL_SUMMARY_MAX_CHARS = 150
/** 一本手册是整本给模型看的（不受“单个工具结果上限”截断），所以正文自己要有上限。 */
export const MANUAL_BODY_MAX_CHARS = 12_000
export const USER_MANUALS_MAX = 50
/** 它自己写的手册（把主人教的做法记成一篇）：最多这么多本，每本正文最长这么多字符。 */
export const SELF_MANUALS_MAX = 20
export const SELF_MANUAL_BODY_MAX_CHARS = 4000
/** 记着哪几本是它自己写的（和主人写的放在同一个目录里，面板上主人一样能看、能改、能删）。 */
const SELF_INDEX = '.self.json'

const SUFFIX = '.md'
/** A default manual's translation into a language. The plain `<name>.md` is the Chinese original. */
const TRANSLATION_SUFFIX: Partial<Record<Language, string>> = { eng: '.en.md' }

export interface Manual {
  name: string
  /** 一句话：什么时候看这本。 */
  summary: string
  body: string
  /** default：随代码发布的；user：主人在面板上写的，或者改过的默认手册。 */
  source: 'default' | 'user'
  /** 主人的这本盖住了一本同名的默认手册。 */
  overridesDefault: boolean
  /** 这本是它（模型）自己写的：主人教过的做法，它记成了一篇。 */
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
 * 手册名就是文件名（不带后缀）：字母、数字、汉字、下划线和连字符，以字母、数字或汉字开头。
 * 没有点、斜杠和空白，所以拼成路径后出不了手册目录。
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

/** 内容的指纹：手册被改过以后，模型手里那份旧的就不算“看过”了。 */
export function manualVersion(m: Pick<Manual, 'summary' | 'body'>): string {
  return crypto.createHash('sha256').update(`${m.summary}\n${m.body}`).digest('hex').slice(0, 8)
}

function endMarker(name: string, version: string): string {
  return `[end of manual "${name}", version ${version}]`
}

/** read_manual 给模型看的整本手册。结尾的那一行用来认出“这段工具结果是某本手册完整的原文”。 */
export function manualText(m: Manual): string {
  const by = m.self ? ' (written by you, from what your owner taught you)' : m.source === 'user' ? ' (written by your owner)' : ''
  return `Manual "${m.name}"${by}: ${m.summary}\n\n${m.body}\n\n${endMarker(m.name, manualVersion(m))}`
}

/** 一段工具结果如果是一本手册完整的原文（没被截断），返回是哪一本、哪个版本。 */
export function manualInText(content: string): { name: string; version: string } | undefined {
  const m = /\[end of manual "([^"\n]+)", version ([0-9a-f]{8})\]\s*$/.exec(content)
  return m ? { name: m[1]!, version: m[2]! } : undefined
}

function readFile(file: string): { summary: string; body: string } | undefined {
  try {
    const text = parse(fs.readFileSync(file, 'utf8'))
    return text.summary.length > 0 ? text : undefined
  } catch {
    return undefined /* 读不了的文件当它不存在 */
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
    return [] // 目录还不存在：没有手册
  }
  const present = new Set(names)
  const out: Manual[] = []
  for (const file of names.sort()) {
    if (!file.endsWith(SUFFIX)) continue
    const name = file.slice(0, -SUFFIX.length)
    if (!isValidManualName(name)) continue
    const translated = translation && present.has(name + translation) ? readFile(path.join(dir, name + translation)) : undefined
    const text = translated ?? readFile(path.join(dir, file))
    if (text) out.push({ name, ...text, source, overridesDefault: false })
  }
  return out
}

export class ManualStore {
  private readonly defaultDir: string
  private readonly userDir: string

  constructor(defaultDir: string, userDir: string) {
    this.defaultDir = defaultDir
    this.userDir = userDir
  }

  /** 随代码发布的默认手册。In the bot's language when they are translated into it, otherwise the Chinese originals. */
  defaults(): Manual[] {
    return readDir(this.defaultDir, 'default', TRANSLATION_SUFFIX[currentBotLanguage()])
  }

  /** 模型能看到的全部手册：默认的在前（被主人改过的换成主人的那本），主人自己新写的在后。 */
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

  /** 按名字找一本；名字的大小写、多写的 .md 后缀都不计较。 */
  get(name: string): Manual | undefined {
    const wanted = name.trim().replace(/\.md$/i, '')
    const all = this.list()
    return all.find((m) => m.name === wanted) ?? all.find((m) => m.name.toLowerCase() === wanted.toLowerCase())
  }

  /** 新建或改写主人的手册。名字和默认手册一样时就是盖住那本默认的。不合规时抛 ManualError。 */
  save(input: { name: string; summary: string; body: string }): Manual {
    const name = input.name.trim()
    if (!isValidManualName(name)) {
      throw new ManualError(N_('A manual name can only have letters, digits, Chinese characters, underscores and hyphens (no spaces, dots or slashes), at most {{max}} characters'), { max: MANUAL_NAME_MAX_CHARS })
    }
    const summary = input.summary.replace(/\s+/g, ' ').trim()
    const body = input.body.replace(/\r\n/g, '\n').trim()
    if (summary.length === 0) throw new ManualError(N_('Write one line saying when to read this manual: it goes in the list of manuals the model sees'))
    if (summary.length > MANUAL_SUMMARY_MAX_CHARS) throw new ManualError(N_('The line saying when to read this manual can be at most {{max}} characters'), { max: MANUAL_SUMMARY_MAX_CHARS })
    if (body.length === 0) throw new ManualError(N_('The text of the manual cannot be empty'))
    if (body.length > MANUAL_BODY_MAX_CHARS) {
      throw new ManualError(N_('The text of the manual is {{length}} characters; it can be at most {{max}}. If it is too long, split it into several manuals'), { length: body.length, max: MANUAL_BODY_MAX_CHARS })
    }
    const existing = this.list()
    // 名字不分大小写：免得出现 Base 和 base 两本，模型和人都分不清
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
   * 它自己写一本（或者改写它自己写过的那本）。不能盖住默认手册和主人写的；有本数和长度上限。
   * 不合规时抛 ManualError，消息是给模型看的（英文）。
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

  /** 哪几本是它自己写的（文件已经不在的不算）。 */
  private selfNames(): Set<string> {
    try {
      const raw: unknown = JSON.parse(fs.readFileSync(path.join(this.userDir, SELF_INDEX), 'utf8'))
      return new Set(Array.isArray(raw) ? raw.filter((n): n is string => typeof n === 'string' && fs.existsSync(path.join(this.userDir, `${n}${SUFFIX}`))) : [])
    } catch {
      return new Set()
    }
  }

  /** 删掉主人的那本。它盖着一本默认手册的话，默认的就回来了。返回有没有删到东西。 */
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
    // 名字已经校验过；这里再确认一次拼出来的路径就在手册目录里
    if (path.dirname(path.resolve(file)) !== path.resolve(this.userDir)) throw new ManualError(N_('Invalid manual name'))
    return file
  }
}
