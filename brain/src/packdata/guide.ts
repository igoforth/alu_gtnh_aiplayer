// The in-game guide (guide_pages in data.sqlite): the GuideNH guide that comes with the modpack, the book players
// see when pressing G in the game.
// One row per page and language, with the text as original Markdown plus GuideNH tags (<ItemLink …/>, <GameScene>…). Three things
// are done here:
//   1. Building the table of contents: when a path in a book exists in two languages it counts as one page, and the
//      Chinese one is given; pages only in English count as usual.
//   2. Turning tags into words (render): items become "Chinese name [id/meta]"; recipe boxes, 3D scenes and images
//      each become a sentence saying what the game shows there; tags that only do layout leave the text inside them;
//      links between pages become a form that can be read directly. Unknown tags stay as they are.
//   3. Searching: by words (title, the text after tags are turned into words, names of the items described) and by
//      item.
// This layer knows nothing of the tools and doesn't touch the bridge. Names of items and quests come from the other
// data (bind); where one is missing, the id stays as it is.

import { _ } from '../i18n/agent.ts'
import { currentBotLanguage } from '../i18n/index.ts'
import type { Language } from '../i18n/index.ts'
import { FLUID_DISPLAY_ID } from './fluids.ts'
import { englishNames, gameName } from './names.ts'
import type { FluidTable } from './fluids.ts'
import type { ItemTable } from './items.ts'
import { normalizeQuestId } from './quests.ts'
import type { QuestBook } from './quests.ts'
import { pushTo } from '../util.ts'

/**
 * The item a page describes: {id, meta}, {id} (any damage value), or {id, metas: [516, [520, 536]]} (a list of damage
 * values and ranges).
 */
export interface GuideItemRef {
  id: string
  meta?: number
  metas?: (number | [number, number])[]
}

/** One page in one language. */
export interface GuidePage {
  book: string
  /** zh_cn, en_us. */
  lang: string
  path: string
  title: string
  /** The parent in the table of contents (a path in the same book). */
  parent?: string
  position?: number
  items: GuideItemRef[]
  /** Quests linked on the page (base64 ids from the quest book). */
  quests: string[]
  categories: string[]
  author?: string
  date?: string
  /** Where the row came from in gtnh-almanac ('pack', 'wiki', …). */
  source?: string
  /** The text as it is. */
  text: string
}

/** A title or acronym redirect into a guide page (`guide_redirects` in data.sqlite). */
export interface GuideRedirect {
  title: string
  book: string
  path: string
  fragment?: string
}

/**
 * One page in the table of contents: a path in a book. When both languages exist, page is the Chinese one and english
 * the English one; with only one language, page is that one.
 */
export interface GuideEntry {
  book: string
  path: string
  /** The form that can be read directly: book:path. */
  ref: string
  page: GuidePage
  english?: GuidePage
}

export interface GuideSection {
  /** Number of # characters. */
  level: number
  title: string
  /** At which character of the text (after tags are turned into words) this section's heading starts. */
  offset: number
}

export interface RenderedGuidePage {
  /** The text after tags are turned into words. */
  text: string
  sections: GuideSection[]
}

export interface GuideBookInfo {
  book: string
  /** Title of the book's top page (the book's name when there is none). */
  title: string
  /** Number of pages in total (one path in two languages counts as one). */
  pages: number
  /** How many of them are only in English. */
  englishOnly: number
}

export interface GuideHit {
  entry: GuideEntry
  /** 3: in the title; 2: in the names of the items the page describes; 1: only in the text. */
  score: number
  /** A short stretch around the match in the text (may be absent when the title matched). */
  snippet?: string
}

const isChinese = (page: GuidePage): boolean => page.lang.toLowerCase().startsWith('zh')

/** The version of a page the bot reads: the English one in English when the page has both, else the page as listed. `english` chooses. */
export function shownPage(entry: GuideEntry, english: boolean = englishNames()): GuidePage {
  return english && entry.english ? entry.english : entry.page
}

/** Whether the page exists only in the language the bot does not read: English only in Chinese, Chinese only in English. */
export function inOtherLanguageOnly(entry: GuideEntry): boolean {
  return englishNames() ? isChinese(entry.page) && entry.english === undefined : !isChinese(entry.page)
}

/** The mark after such a page's title in a list: [en] (English only) in Chinese, [zh] (Chinese only) in English. */
export function otherLanguageMark(entry: GuideEntry): string {
  return inOtherLanguageOnly(entry) ? (englishNames() ? ' [zh]' : ' [en]') : ''
}

/** Where names of items and quests come from. Where one is missing, the guide keeps the id at that place. */
export interface GuideNames {
  items?: ItemTable | undefined
  fluids?: FluidTable | undefined
  quests?: QuestBook | undefined
}

/** Whether this item is among those the page describes. Without meta only the id counts. */
function refMatches(ref: GuideItemRef, id: string, meta: number | undefined): boolean {
  if (ref.id !== id) return false
  if (meta === undefined) return true
  if (ref.metas) return ref.metas.some((m) => (typeof m === 'number' ? m === meta : meta >= m[0] && meta <= m[1]))
  return ref.meta === undefined || ref.meta === meta
}

/**
 * How the guide writes items: mod:name, mod:name:meta, mod:name:meta:{nbt}, mod:name:{nbt} (* as meta means any
 * damage value).
 */
export function parseGuideItem(raw: string): { id: string; meta?: number; nbt?: string } {
  const parts = raw.trim().split(':')
  if (parts.length < 2) return { id: raw.trim() }
  const id = `${parts[0]}:${parts[1]}`
  const rest = parts.slice(2)
  if (rest.length === 0) return { id }
  const tail = rest.slice(1).join(':')
  if (/^\d+$/.test(rest[0]!)) return { id, meta: Number(rest[0]), ...(tail.length > 0 ? { nbt: tail } : {}) }
  if (rest[0] === '*') return { id, ...(tail.length > 0 ? { nbt: tail } : {}) }
  return { id, nbt: rest.join(':') }
}

/** A quest's base64 id (the 16 bytes of a UUID) → how the quest book writes it; undefined when it can't be read. */
export function questIdFromGuide(raw: string): string | undefined {
  const bytes = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64')
  if (bytes.length !== 16) return undefined
  const hex = bytes.toString('hex')
  return normalizeQuestId(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`)
}

// ── Splitting the text into words, code (left alone) and known tags ──

/** Known tags. Anything else (<br>, <u>, <details>, <player> in commands, …) is ordinary text and stays as it is. */
const KNOWN_TAGS = new Set([
  'ItemLink', 'ItemImage', 'BlockImage', 'Color', 'GameScene', 'RecipeFor', 'RecipesFor', 'Recipe', 'RecipesUsage', 'RecipeUsage',
  'BoxAnnotation', 'DiamondAnnotation', 'LineAnnotation', 'BlockAnnotation', 'TextAnnotation', 'ImageAnnotation',
  'ImportStructure', 'ImportStructureLib', 'ImportPonder', 'IsometricCamera', 'Block', 'RemoveBlocks',
  'Row', 'Column', 'Tab', 'ContentTabs', 'Tooltip', 'Latex', 'FloatingImage',
  'FunctionGraph', 'Function', 'Plot', 'LineChart', 'Series',
  'Category', 'SubPages', 'KeyBind', 'QuestLink', 'PlayerName',
]) // prettier-ignore

type TagNode = { kind: 'tag'; name: string; attrs: Record<string, string>; children: Node[]; closed: boolean }
type Node =
  | { kind: 'text'; text: string }
  /** Code (inline `…` and fenced with ```): what is inside is treated neither as tags nor as links. */
  | { kind: 'code'; text: string }
  | TagNode

/** Reads the opening or closing of a known tag starting at text[at] (a <); returns undefined when it isn't one. */
function readTag(text: string, at: number): { close: boolean; name: string; attrs: Record<string, string>; selfClosing: boolean; end: number } | undefined {
  const close = /^<\/([A-Za-z][A-Za-z0-9]*)\s*>/.exec(text.slice(at, at + 64))
  if (close) return KNOWN_TAGS.has(close[1]!) ? { close: true, name: close[1]!, attrs: {}, selfClosing: false, end: at + close[0].length } : undefined
  const open = /^<([A-Za-z][A-Za-z0-9]*)(?=[\s/>])/.exec(text.slice(at, at + 64))
  if (!open || !KNOWN_TAGS.has(open[1]!)) return undefined
  const attrs: Record<string, string> = {}
  let i = at + open[0].length
  for (;;) {
    while (i < text.length && /\s/.test(text[i]!)) i++
    if (text.startsWith('/>', i)) return { close: false, name: open[1]!, attrs, selfClosing: true, end: i + 2 }
    if (text[i] === '>') return { close: false, name: open[1]!, attrs, selfClosing: false, end: i + 1 }
    const name = /^[A-Za-z_][\w.-]*/.exec(text.slice(i, i + 64))
    if (!name) return undefined
    i += name[0].length
    // There may be whitespace around the equals sign (width ="300")
    let eq = i
    while (eq < text.length && /\s/.test(text[eq]!)) eq++
    if (text[eq] !== '=') {
      attrs[name[0]] = 'true'
      continue
    }
    i = eq + 1
    while (i < text.length && /\s/.test(text[i]!)) i++
    const q = text[i]
    if (q === '"' || q === "'") {
      const end = text.indexOf(q, i + 1)
      if (end < 0) return undefined
      attrs[name[0]] = text.slice(i + 1, end)
      i = end + 1
    } else if (q === '{') {
      let depth = 0
      let j = i
      for (; j < text.length; j++) {
        if (text[j] === '{') depth++
        else if (text[j] === '}' && --depth === 0) break
      }
      if (j >= text.length) return undefined
      attrs[name[0]] = text.slice(i + 1, j).trim().replace(/^(["'])(.*)\1$/, '$2')
      i = j + 1
    } else {
      const bare = /^[^\s>]+/.exec(text.slice(i, i + 256))
      if (!bare) return undefined
      attrs[name[0]] = bare[0].replace(/\/$/, '')
      i += attrs[name[0]]!.length
    }
  }
}

/** A tag without a closing: what follows isn't inside it, so move that out and put it after the tag. */
function unwrap(list: Node[]): void {
  for (let i = 0; i < list.length; i++) {
    const node = list[i]!
    if (node.kind !== 'tag') continue
    unwrap(node.children)
    if (!node.closed && node.children.length > 0) {
      list.splice(i + 1, 0, ...node.children)
      node.children = []
    }
  }
}

export function parseGuideText(text: string): Node[] {
  const root: Node[] = []
  const stack: TagNode[] = []
  const out = (): Node[] => (stack.length > 0 ? stack[stack.length - 1]!.children : root)
  let from = 0
  const literal = (to: number): void => {
    if (to > from) {
      const list = out()
      const last = list[list.length - 1]
      if (last && last.kind === 'text') last.text += text.slice(from, to)
      else list.push({ kind: 'text', text: text.slice(from, to) })
    }
  }
  const special = /[`<]/g
  let i = 0
  for (;;) {
    special.lastIndex = i
    const m = special.exec(text)
    if (!m) break
    i = m.index
    if (text[i] === '`') {
      const fenced = text.startsWith('```', i)
      const end = fenced ? text.indexOf('```', i + 3) : text.indexOf('`', i + 1)
      const line = text.indexOf('\n', i + 1)
      // Inline code doesn't span lines; a backtick with no closing one is an ordinary character
      if (end < 0 || (!fenced && line >= 0 && end > line)) {
        i++
        continue
      }
      const stop = end + (fenced ? 3 : 1)
      literal(i)
      out().push({ kind: 'code', text: text.slice(i, stop) })
      from = i = stop
      continue
    }
    const tag = readTag(text, i)
    if (!tag) {
      i++
      continue
    }
    if (tag.close) {
      let at = stack.length - 1
      while (at >= 0 && stack[at]!.name !== tag.name) at--
      // No matching opening: treat it as ordinary text
      if (at < 0) {
        i = tag.end
        continue
      }
      literal(i)
      stack[at]!.closed = true
      stack.length = at
    } else {
      literal(i)
      const node: TagNode = { kind: 'tag', name: tag.name, attrs: tag.attrs, children: [], closed: tag.selfClosing }
      out().push(node)
      if (!tag.selfClosing) stack.push(node)
    }
    from = i = tag.end
  }
  literal(text.length)
  unwrap(root)
  return root
}

/**
 * Turns a heading into the form after # in a link (lower case, whitespace to hyphens, punctuation removed), used to
 * recognize #sections within a page.
 */
export function guideSlug(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s+/g, '-')
}

const fileName = (src: string): string => src.split('/').pop() ?? src

/**
 * Removes the indentation common to all lines (content written inside a tag is often indented as a whole by a few
 * spaces; indentation of lines relative to each other stays).
 */
function dedent(text: string): string {
  const lines = text.split('\n')
  const indents = lines.filter((line) => line.trim().length > 0).map((line) => /^[ \t]*/.exec(line)![0].length)
  const cut = indents.length > 0 ? Math.min(...indents) : 0
  return cut === 0 ? text : lines.map((line) => line.slice(Math.min(cut, /^[ \t]*/.exec(line)![0].length))).join('\n')
}

interface RenderContext {
  entry: GuideEntry
  page: GuidePage
}

/** Where in its scene each kind of annotation points. */
const NOTE_PLACES: Readonly<Record<string, (a: Record<string, string>) => string>> = {
  BoxAnnotation: (a) => `box (${a.min ?? '?'}) to (${a.max ?? '?'})`,
  DiamondAnnotation: (a) => `point (${a.pos ?? '?'})`,
  LineAnnotation: (a) => `line ${a.points ?? `(${a.from ?? '?'}) to (${a.to ?? '?'})`}`,
  BlockAnnotation: (a) => `block (${a.pos ?? '?'})`,
  TextAnnotation: (a) => `label at (${a.pos ?? '?'})`,
}

/** The pieces that say something, joined. */
const joined = (pieces: readonly (string | undefined)[], by: string): string => pieces.filter((piece) => piece).join(by)

/** Normalized lookup key for a redirect or wiki article title. */
function redirectKey(raw: string): string {
  let decoded = raw
  try {
    decoded = decodeURIComponent(raw)
  } catch { /* keep as written */ }
  return decoded.trim().replace(/\.md$/i, '').replaceAll('_', ' ').replace(/\s+/g, ' ').toLowerCase()
}

export class GuideBook {
  /** All lines (each language counted separately). */
  readonly pages: readonly GuidePage[]
  private readonly byRef = new Map<string, GuideEntry>()
  /**
   * The pages of each book in table-of-contents order (a parent first, then what is below it, siblings by position).
   */
  private readonly byBook = new Map<string, GuideEntry[]>()
  private readonly kids = new Map<string, GuideEntry[]>()
  private readonly byItem = new Map<string, GuideEntry[]>()
  private readonly byCategory = new Map<string, GuideEntry[]>()
  private readonly byRedirect = new Map<string, { entry: GuideEntry; fragment?: string }[]>()
  private readonly aliasesByRef = new Map<string, string[]>()
  private readonly rendered = new Map<string, RenderedGuidePage>()
  private names: GuideNames = {}
  private haystacks: { lang: Language; rows: { entry: GuideEntry; title: string; about: string; body: string; text: string }[] } | undefined

  constructor(pages: readonly GuidePage[], redirects: readonly GuideRedirect[] = []) {
    this.pages = pages
    for (const page of pages) {
      const ref = `${page.book}:${page.path}`
      const had = this.byRef.get(ref)
      if (!had) this.byRef.set(ref, { book: page.book, path: page.path, ref, page })
      else if (isChinese(page) && !isChinese(had.page)) {
        had.english = had.page
        had.page = page
      } else if (!isChinese(page) && isChinese(had.page)) had.english ??= page
    }
    const books = new Map<string, GuideEntry[]>()
    for (const entry of this.byRef.values()) {
      pushTo(books, entry.book, entry)
      for (const id of new Set(entry.page.items.map((ref) => ref.id))) pushTo(this.byItem, id, entry)
      for (const category of entry.page.categories) pushTo(this.byCategory, `${entry.book}\n${category.toLowerCase()}`, entry)
    }
    for (const r of redirects) {
      const entry = this.byRef.get(`${r.book}:${r.path}`)
      const key = redirectKey(r.title)
      if (!entry || key.length === 0) continue
      pushTo(this.byRedirect, key, { entry, ...(r.fragment ? { fragment: r.fragment } : {}) })
      if (!r.fragment && redirectKey(entry.page.title) !== key && redirectKey(entry.english?.title ?? '') !== key) {
        pushTo(this.aliasesByRef, entry.ref, r.title)
      }
    }
    // Order among siblings: those with a Chinese version first and English-only ones after, each by the position
    // written in the page, then by path
    const order = (a: GuideEntry, b: GuideEntry): number =>
      Number(!isChinese(a.page)) - Number(!isChinese(b.page)) || (a.page.position ?? 1e9) - (b.page.position ?? 1e9) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
    for (const [book, list] of [...books].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      const roots: GuideEntry[] = []
      for (const entry of list) {
        const parent = this.parentOf(entry)
        if (!parent) roots.push(entry)
        else pushTo(this.kids, parent.ref, entry)
      }
      for (const children of this.kids.values()) children.sort(order)
      const ordered: GuideEntry[] = []
      const seen = new Set<GuideEntry>()
      const walk = (entry: GuideEntry): void => {
        if (seen.has(entry)) return
        seen.add(entry)
        ordered.push(entry)
        for (const child of this.kids.get(entry.ref) ?? []) walk(child)
      }
      // The book's top page (index.md) comes first
      const top = (e: GuideEntry): number => (e.path === 'index.md' ? 0 : 1)
      for (const root of roots.sort((a, b) => top(a) - top(b) || order(a, b))) walk(root)
      // Pages whose parents form a loop (there shouldn't be any): list them anyway, lose nothing
      for (const entry of list) walk(entry)
      this.byBook.set(book, ordered)
    }
    for (const list of this.byCategory.values()) list.sort(order)
  }

  /**
   * Where names of items and quests come from (attached once the other data has been read). Attaching voids text
   * rendered earlier.
   */
  bind(names: GuideNames): void {
    this.names = names
    this.rendered.clear()
    this.haystacks = undefined
  }

  /** Number of pages in total (one path in two languages counts as one). */
  get size(): number {
    return this.byRef.size
  }

  books(english: boolean = englishNames()): GuideBookInfo[] {
    return [...this.byBook].map(([book, list]) => ({
      book,
      title: list[0] ? shownPage(list[0], english).title : book,
      pages: list.length,
      englishOnly: list.filter((e) => !isChinese(e.page)).length,
    }))
  }

  /** All pages of a book in table-of-contents order. */
  entries(book: string): readonly GuideEntry[] {
    return this.byBook.get(book) ?? []
  }

  /** The top pages of a book (those without a parent). */
  roots(book: string): GuideEntry[] {
    return this.entries(book).filter((e) => this.parentOf(e) === undefined)
  }

  get(ref: string): GuideEntry | undefined {
    return this.byRef.get(ref)
  }

  /** Resolves a title or acronym redirect (optionally scoped to `book`) to its guide entry and section anchor. */
  resolveRedirect(raw: string, book?: string): { entry: GuideEntry; anchor?: string } | undefined {
    const hits = this.byRedirect.get(redirectKey(raw))
    const hit = hits?.find((h) => book === undefined || h.entry.book === book)
    return hit ? { entry: hit.entry, ...(hit.fragment !== undefined ? { anchor: hit.fragment } : {}) } : undefined
  }

  parentOf(entry: GuideEntry): GuideEntry | undefined {
    return entry.page.parent !== undefined && entry.page.parent !== entry.path ? this.byRef.get(`${entry.book}:${entry.page.parent}`) : undefined
  }

  childrenOf(entry: GuideEntry): readonly GuideEntry[] {
    return this.kids.get(entry.ref) ?? []
  }

  /**
   * Pages that describe this item (the page itself says so). Without meta only the id counts. Those with a Chinese
   * version come first (in English: those with an English version first), and curated pack pages come ahead of Wiki
   * pages.
   */
  about(id: string, meta?: number): GuideEntry[] {
    const list = (this.byItem.get(id) ?? []).filter((e) => e.page.items.some((ref) => refMatches(ref, id, meta)))
    const later = (e: GuideEntry): number => (inOtherLanguageOnly(e) ? 1 : 0)
    const fromWiki = (e: GuideEntry): number => (shownPage(e).source === 'wiki' ? 1 : 0)
    return [...list].sort((a, b) => later(a) - later(b) || fromWiki(a) - fromWiki(b))
  }

  // ── Names ──

  /**
   * Writes an item as "name [id/meta]" with its name from the item table; only [id/meta] when the table doesn't have
   * it.
   */
  itemText(raw: string, metaAttr?: string): string {
    const item = parseGuideItem(raw)
    const meta = item.meta ?? (metaAttr !== undefined && /^\d+$/.test(metaAttr) ? Number(metaAttr) : undefined)
    const key = `${item.id}${meta !== undefined ? `/${meta}` : ''}${item.nbt !== undefined ? ` ${item.nbt}` : ''}`
    const info = this.names.items?.get(item.id, meta)
    const name = info ? gameName(info) : undefined
    if (item.id === FLUID_DISPLAY_ID && meta !== undefined) {
      const fluids = this.names.fluids?.ofDisplayItem(item.id, meta) ?? []
      if (fluids.length === 1) return `${gameName(fluids[0]!)} [fluid ${fluids[0]!.fluid}]`
      return name !== undefined ? `${name} (fluid) [${key}]` : `[${key}]`
    }
    return name !== undefined ? `${name} [${key}]` : `[${key}]`
  }

  private questText(raw: string): string {
    const id = questIdFromGuide(raw)
    const quest = id !== undefined ? this.names.quests?.get(id) : undefined
    if (quest) return _('"{{quest}}" [quest {{id}}]', { quest: gameName(quest), id: quest.id })
    return `[quest ${id ?? raw}]`
  }

  // ── Turning into words ──

  /**
   * Turns a page into words. english: ask for the English version (a choice only for pages that exist in both
   * languages). The result is kept and given directly the next time. (Without `english`: the version in the bot's
   * language.)
   */
  render(entry: GuideEntry, english: boolean = englishNames()): RenderedGuidePage {
    const page = shownPage(entry, english)
    // The names in it follow the bot's language too
    const key = `${entry.ref}\n${page.lang}\n${currentBotLanguage()}`
    const had = this.rendered.get(key)
    if (had) return had
    const text = this.renderNodes(parseGuideText(page.text), { entry, page })
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    const sections: GuideSection[] = []
    let fenced = false
    let offset = 0
    for (const line of text.split('\n')) {
      if (line.startsWith('```')) fenced = !fenced
      const heading = fenced ? null : /^(#{1,6})\s+(.*?)\s*#*$/.exec(line)
      if (heading) sections.push({ level: heading[1]!.length, title: heading[2]!, offset })
      offset += line.length + 1
    }
    const out = { text, sections }
    this.rendered.set(key, out)
    return out
  }

  private renderNodes(nodes: readonly Node[], ctx: RenderContext): string {
    return nodes
      .map((node, at) => {
        if (node.kind === 'code') return node.text
        if (node.kind === 'text') return this.renderText(node.text, ctx)
        // The icon is right next to a link to the same item ("icon + name" in the game): mention it only once
        if (node.name === 'ItemImage' && node.children.length === 0) {
          const beside = (step: 1 | -1): Node | undefined => {
            let i = at + step
            while (i >= 0 && i < nodes.length && nodes[i]!.kind === 'text' && (nodes[i] as { text: string }).text.trim().length === 0) i += step
            return nodes[i]
          }
          const same = (other: Node | undefined): boolean => other !== undefined && other.kind === 'tag' && other.name === 'ItemLink' && other.attrs.id === node.attrs.id
          if (same(beside(1)) || same(beside(-1))) return ''
        }
        return this.renderTag(node, ctx)
      })
      .join('')
  }

  /** Ordinary text: images become a sentence, and links between pages become a form that can be read directly. */
  private renderText(text: string, ctx: RenderContext): string {
    return text
      .replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_all, alt: string, src: string, title: string | undefined) => {
        const what = joined([alt.trim(), title?.trim()], ' — ')
        return `[image shown here in the game: ${what.length > 0 ? `${what} (${fileName(src)})` : fileName(src)}]`
      })
      .replace(/\]\((?:<([^>\n]+)>|((?:[^()\s]+|\([^()\s]*\))+))((?:\s+"[^"]*")?)\)/g, (all, bracketed: string | undefined, bare: string | undefined, title: string) => {
        const target = bracketed ?? bare ?? ''
        const ref = this.resolveLink(ctx.entry, target)
        return ref !== undefined ? `](${ref}${title})` : all
      })
  }

  /**
   * Which page a link in the text (../x.md, ./a/b.md#section, /a.md, x.md, or a GTNH Wiki URL when the wiki book is
   * present) points to: book:path#section. Returns undefined when it doesn't point to a page of the guide.
   */
  resolveLink(from: GuideEntry, target: string): string | undefined {
    const wikiUrl = /^https?:\/\/wiki\.gtnewhorizons\.com\/wiki\/([^?#]+)(?:\?[^#]*)?(?:#(.*))?$/i.exec(target)
    if (wikiUrl) {
      const hit = this.resolveRedirect(wikiUrl[1]!, 'wiki')
      if (!hit) return undefined
      let frag = wikiUrl[2]
      if (frag !== undefined) {
        try {
          frag = decodeURIComponent(frag)
        } catch { /* keep as written */ }
      }
      const slug = frag ? guideSlug(frag.replaceAll('_', ' ')) : hit.anchor
      return `${hit.entry.ref}${slug ? `#${slug}` : ''}`
    }
    const hash = target.indexOf('#')
    const file = hash >= 0 ? target.slice(0, hash) : target
    const anchor = hash >= 0 ? target.slice(hash) : ''
    if (file.length === 0) return undefined
    let book = from.book
    let rest = file
    const other = /^([A-Za-z0-9_]+):(.+)$/.exec(file)
    if (other && this.byBook.has(other[1]!)) {
      book = other[1]!
      rest = `/${other[2]}`
    }
    const parts = rest.startsWith('/') ? [] : from.path.split('/').slice(0, -1)
    for (const part of rest.split('/')) {
      if (part === '' || part === '.') continue
      if (part === '..') parts.pop()
      else parts.push(part)
    }
    const ref = `${book}:${parts.join('/')}`
    return this.byRef.has(ref) ? `${ref}${anchor}` : undefined
  }

  private pageList(entries: readonly GuideEntry[]): string {
    return entries.map((e) => `- ${shownPage(e).title}${otherLanguageMark(e)} (${e.ref})`).join('\n')
  }

  /** The text of an annotation. */
  private noteText(node: TagNode, ctx: RenderContext): string {
    return [node.attrs.text ?? '', this.renderNodes(node.children, ctx)]
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim()
  }

  private renderTag(node: TagNode, ctx: RenderContext): string {
    const a = node.attrs
    const inner = (): string => this.renderNodes(node.children, ctx)
    // These normally appear only inside a scene; on their own each becomes a sentence
    const content = this.sceneContent(node)
    if (content !== undefined) return `[3D scene shown here in the game: ${content}]`
    if (node.name in NOTE_PLACES) {
      const note = this.sceneNote(node, ctx)
      return note !== undefined ? `\n${note}\n` : ''
    }
    switch (node.name) {
      case 'ItemLink':
      case 'ItemImage': {
        const item = a.id !== undefined ? this.itemText(a.id) : ''
        const label = inner().trim()
        if (label.length === 0) return item
        return item.length > 0 && !item.startsWith(`${label} [`) ? `${label} (${item})` : item || label
      }
      case 'BlockImage':
        return `[picture of the block ${a.id !== undefined ? this.itemText(a.id, a.meta) : ''} shown here in the game]`
      case 'RecipeFor':
      case 'RecipesFor':
      case 'Recipe':
      case 'RecipesUsage':
      case 'RecipeUsage': {
        const item = a.id !== undefined ? this.itemText(a.id) : '?'
        const uses = node.name === 'RecipesUsage' || node.name === 'RecipeUsage'
        const narrow = joined([
          a.handlerId !== undefined ? `handler ${a.handlerId}` : '',
          a.handlerName !== undefined ? `handler "${a.handlerName}"` : '',
          a.input !== undefined ? `with input ${this.itemText(a.input)}` : '',
          a.output !== undefined ? `with output ${this.itemText(a.output)}` : '',
          a.handlerBlacklist !== undefined ? `not the handlers ${a.handlerBlacklist}` : '',
          a.limit !== undefined ? `at most ${a.limit}` : '',
        ], '; ')
        const which = uses ? `the recipes that use ${item}` : node.name === 'RecipesFor' ? `the recipes for ${item}` : `a recipe for ${item}`
        return `[${which} ${uses || node.name === 'RecipesFor' ? 'are' : 'is'} shown here in the game${narrow ? ` (${narrow})` : ''}]`
      }
      case 'GameScene':
        return this.renderScene(node, ctx)
      case 'IsometricCamera':
        return ''
      case 'FloatingImage': {
        const what = joined([a.title, a.src !== undefined ? `(${fileName(a.src)})` : ''], ' ')
        const note = inner().replace(/\s+/g, ' ').trim()
        return `[image shown here in the game: ${what}]${note.length > 0 && note !== (a.title ?? '') ? ` ${note}` : ''}`
      }
      // Boxes used for layout: keep the text inside and remove the few spaces it was indented by to sit inside the
      // tag
      case 'Row':
      case 'Column':
        return dedent(inner())
      case 'ContentTabs':
        return `${a.title !== undefined ? `${a.title}\n` : ''}${dedent(inner())}`
      case 'Tab':
        return `${a.title !== undefined ? `\n**${a.title}**\n` : ''}${dedent(inner())}`
      case 'Tooltip': {
        const tip = inner().replace(/\s+/g, ' ').trim()
        return joined([a.label, tip ? `(${tip})` : ''], ' ')
      }
      case 'Latex': {
        const more = joined([a.tooltip !== undefined ? `(${a.tooltip})` : '', inner().trim()], '\n')
        return `${a.formula !== undefined ? `$${a.formula}$` : ''}${more.length > 0 ? `\n${more}` : ''}`
      }
      case 'FunctionGraph':
      case 'LineChart': {
        const about = joined([
          a.title,
          a.xLabel !== undefined || a.xAxisLabel !== undefined ? `x: ${a.xLabel ?? a.xAxisLabel}` : '',
          a.yLabel !== undefined || a.yAxisLabel !== undefined ? `y: ${a.yLabel ?? a.yAxisLabel}` : '',
          a.xRange !== undefined ? `x from ${a.xRange}` : a.xMax !== undefined ? `x up to ${a.xMax}` : '',
          a.categories !== undefined ? `x values ${a.categories}` : '',
        ], '; ')
        const curves = joined(node.children.map((child) => (child.kind === 'tag' ? this.renderTag(child, ctx) : '')), '\n')
        return `[graph shown here in the game${about ? `: ${about}` : ''}]${curves ? `\n${curves}` : ''}`
      }
      case 'Function':
      case 'Plot':
        return `- curve${a.label !== undefined ? ` "${a.label}"` : ''}: ${a.expr ?? '?'}${a.domain !== undefined ? ` (x in ${a.domain})` : ''}`
      case 'Series':
        return `- series${a.name !== undefined ? ` "${a.name}"` : ''}: ${a.data ?? '?'}`
      case 'KeyBind':
        return `[key binding ${a.id ?? '?'}]`
      case 'QuestLink': {
        const quest = a.id !== undefined ? this.questText(a.id) : ''
        return a.text !== undefined && a.text.length > 0 ? `${a.text} (${quest})` : quest
      }
      case 'PlayerName':
        return isChinese(ctx.page) ? '玩家' : 'player'
      case 'SubPages':
        return this.pageList(this.childrenOf(ctx.entry))
      case 'Category':
        return this.pageList(this.byCategory.get(`${ctx.entry.book}\n${(a.name ?? '').toLowerCase()}`) ?? [])
      default:
        return inner()
    }
  }

  /** What a tag places in a scene, as one sentence; undefined for a tag that places nothing. */
  private sceneContent(node: TagNode): string | undefined {
    const a = node.attrs
    const at = ['x', 'y', 'z'].some((k) => a[k] !== undefined) ? ` at (${a.x ?? 0},${a.y ?? 0},${a.z ?? 0})` : ''
    switch (node.name) {
      case 'ImportStructureLib':
        return `the structure of ${a.controller !== undefined ? this.itemText(a.controller) : '?'}${a.tier !== undefined ? `, tier ${a.tier}` : ''}`
      case 'ImportStructure':
        return `a built example (${a.src !== undefined ? fileName(a.src) : '?'})${at}`
      case 'ImportPonder':
        return `an animation (${a.src !== undefined ? fileName(a.src) : '?'})`
      case 'Block':
        return `the block ${a.id !== undefined ? this.itemText(a.id, a.meta) : '?'}${at}${a.facing !== undefined ? ` facing ${a.facing}` : ''}`
      case 'RemoveBlocks':
        return `without the blocks ${a.id !== undefined ? this.itemText(a.id, a.meta) : '?'}`
      default:
        return undefined
    }
  }

  /**
   * One annotation in a scene: where it points and what it says. Those without text (just a line or a box) aren't
   * kept.
   */
  private sceneNote(node: TagNode, ctx: RenderContext): string | undefined {
    const text = this.noteText(node, ctx)
    if (text.length === 0) return undefined
    return `- note on the scene, ${NOTE_PLACES[node.name]!(node.attrs)}: ${text}`
  }

  private renderScene(node: TagNode, ctx: RenderContext): string {
    const content: string[] = []
    const notes: (string | undefined)[] = []
    const other: string[] = []
    const visit = (children: readonly Node[]): void => {
      for (const child of children) {
        if (child.kind !== 'tag') {
          other.push((child.kind === 'code' ? child.text : this.renderText(child.text, ctx)).trim())
          continue
        }
        const placed = this.sceneContent(child)
        if (placed !== undefined) {
          content.push(placed)
          visit(child.children)
        } else if (child.name in NOTE_PLACES) notes.push(this.sceneNote(child, ctx))
        else other.push(this.renderTag(child, ctx).trim())
      }
    }
    visit(node.children)
    const head = `[3D scene shown here in the game${content.length > 0 ? `: ${content.join('; ')}` : ''}]`
    return joined([head, ...notes, ...other], '\n')
  }

  // ── Searching ──

  private index(): NonNullable<GuideBook['haystacks']>['rows'] {
    // The text searched is the version in the bot's language, so the index is built again when it changes
    const lang = currentBotLanguage()
    if (this.haystacks?.lang === lang) return this.haystacks.rows
    const rows: NonNullable<GuideBook['haystacks']>['rows'] = []
    for (const list of this.byBook.values()) {
      for (const entry of list) {
        const text = this.render(entry).text
        const about = entry.page.items
          .map((ref) => {
            const info = this.names.items?.get(ref.id, ref.meta)
            return `${info?.name ?? ''} ${info?.en ?? ''} ${ref.id}${ref.meta !== undefined ? `/${ref.meta}` : ''}`
          })
          .join('\n')
        const aliases = this.aliasesByRef.get(entry.ref) ?? []
        rows.push({ entry, title: [entry.page.title, entry.english?.title ?? '', ...aliases].join('\n').toLowerCase(), about: about.toLowerCase(), body: `${text}\n${entry.path}`.toLowerCase(), text })
      }
    }
    this.haystacks = { lang, rows }
    return rows
  }

  /**
   * Finds pages by words: every word has to be in the title, the names of the items described, or the text after tags
   * are turned into words. Title matches come first, then items described, then pages where the text has more
   * occurrences.
   */
  search(query: string, opts: { book?: string } = {}): GuideHit[] {
    const words = query
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 0)
    if (words.length === 0) return []
    const hits: (GuideHit & { count: number; order: number })[] = []
    this.index().forEach((row, order) => {
      if (opts.book !== undefined && row.entry.book !== opts.book) return
      if (!words.every((w) => row.title.includes(w) || row.about.includes(w) || row.body.includes(w))) return
      const score = words.every((w) => row.title.includes(w)) ? 3 : words.every((w) => row.about.includes(w)) ? 2 : 1
      let count = 0
      for (const w of words) for (let at = row.body.indexOf(w); at >= 0 && count < 50; at = row.body.indexOf(w, at + w.length)) count++
      const at = Math.min(...words.map((w) => row.body.indexOf(w)).filter((n) => n >= 0 && n < row.text.length), Infinity)
      const hit: GuideHit & { count: number; order: number } = { entry: row.entry, score, count, order }
      if (Number.isFinite(at)) {
        const from = Math.max(0, at - 50)
        const to = Math.min(row.text.length, at + 110)
        hit.snippet = `${from > 0 ? '…' : ''}${row.text.slice(from, to).replace(/\s+/g, ' ').trim()}${to < row.text.length ? '…' : ''}`
      }
      hits.push(hit)
    })
    hits.sort((a, b) => b.score - a.score || b.count - a.count || a.order - b.order)
    return hits.map(({ entry, score, snippet }) => ({ entry, score, ...(snippet !== undefined ? { snippet } : {}) }))
  }

  /** Tags still left in the text after rendering (the unknown ones) and how often each occurs. For checking. */
  leftoverTags(): Map<string, number> {
    const counts = new Map<string, number>()
    for (const list of this.byBook.values()) {
      for (const entry of list) {
        for (const english of entry.english ? [false, true] : [false]) {
          const text = this.render(entry, english).text.replace(/```[\s\S]*?```|`[^`\n]*`/g, '')
          for (const m of text.matchAll(/<\/?([A-Za-z][A-Za-z0-9]*)(?=[\s/>])/g)) counts.set(m[1]!, (counts.get(m[1]!) ?? 0) + 1)
        }
      }
    }
    return counts
  }
}
