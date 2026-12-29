// read_guide: reads the in-game guide that comes with the pack (the one players open with G). Read-only; both lines
// have it.
// Four ways to ask: which books and pages there are (contents), search by words, find the pages about an item, read a
// page (its tags already turned into text, see packdata/guide.ts).
// Other tools (find_item, inspect_block, find_machines, find_structure) add a line "the guide has a page on this"
// when they mention an item (guideNote).

import { N_ } from '../i18n/agent.ts'
import { guideSlug, inOtherLanguageOnly, otherLanguageMark, shownPage } from '../packdata/guide.ts'
import type { GuideBook, GuideEntry } from '../packdata/guide.ts'
import type { ItemTable } from '../packdata/items.ts'
import { englishNames } from '../packdata/names.ts'
import { displayName, itemKey } from './format.ts'
import { writtenId } from './query.ts'
import { bool, int, obj, str } from './schema.ts'
import { DEFAULT_RESULT_MAX_CHARS, fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'

const NO_GUIDE = 'This brain has no in-game guide: its packdata has no guide pages.'
const HITS_PER_PAGE = 10
/** Room left for the header and the closing lines when reading a page. */
const READ_OVERHEAD = 700

const isEnglish = (e: GuideEntry): boolean => !e.page.lang.toLowerCase().startsWith('zh')
const mark = otherLanguageMark
const title = (e: GuideEntry): string => shownPage(e).title
/** The language the guide is given in (the bot's) and the other one, as words for the model. */
const languages = (): { own: string; other: string } => (englishNames() ? { own: 'English', other: 'Chinese' } : { own: 'Chinese', other: 'English' })

/**
 * The line added when an item is mentioned: what the guide page about it is called and how to read it. Returns
 * undefined when no page is about it (or there is no guide).
 * When more than one page is about it, the first is written, with how many more there are and how to list them.
 */
export function guideNote(guide: GuideBook | undefined, id: string | undefined, meta?: number): string | undefined {
  if (!guide || id === undefined) return undefined
  const pages = guide.about(id, meta)
  const first = pages[0]
  if (!first) return undefined
  const more = pages.length > 1 ? ` (+${pages.length - 1} more: read_guide {query: "${meta !== undefined ? `${id}/${meta}` : id}"})` : ''
  return `in the guide: "${title(first)}"${mark(first)} — read_guide {path: "${first.ref}"}${more}`
}

/**
 * Which item of the item table a block in the world is. The meta the body gives is the one in the world (facing and
 * the like), and for machines it isn't their meta as an item:
 * first the English name from the body is matched under the same id; only when that fails and it has no tile entity
 * (an ordinary block's meta is the item's) is id + meta used.
 */
export function itemOfBlock(items: ItemTable | undefined, block: { id?: string | undefined; meta?: number | undefined; name?: string | undefined; tileEntity?: boolean | undefined }): { id: string; meta?: number } | undefined {
  if (typeof block.id !== 'string') return undefined
  const english = typeof block.name === 'string' ? displayName(block.name) : undefined
  const named = english !== undefined ? items?.byEnglishName(block.id, english) : undefined
  if (named) return { id: named.id, meta: named.meta }
  if (block.tileEntity === true) return undefined
  return { id: block.id, ...(typeof block.meta === 'number' ? { meta: block.meta } : {}) }
}

function entryData(guide: GuideBook, e: GuideEntry): Record<string, unknown> {
  const parent = guide.parentOf(e)
  const page = shownPage(e)
  return {
    path: e.ref,
    book: e.book,
    title: page.title,
    lang: page.lang,
    ...(e.english ? { english: true } : {}),
    ...(parent ? { parent: parent.ref } : {}),
    ...(e.page.items.length > 0 ? { items: e.page.items } : {}),
  }
}

/** Without any arguments: which books there are, how many pages each has, and the chapters at the top. */
function listBooks(guide: GuideBook): ToolResult {
  const books = guide.books()
  const { own, other } = languages()
  const otherOnly = (book: string): number => guide.entries(book).filter(inOtherLanguageOnly).length
  const lines = books.map((b) => {
    const roots = guide.roots(b.book)
    // The chapters below the top page (index.md), plus other pages without a parent
    const top = roots.flatMap((r) => (r.path === 'index.md' && guide.childrenOf(r).length > 0 ? guide.childrenOf(r) : [r]))
    const only = otherOnly(b.book)
    const onlyText = only > 0 ? `, ${only} of them in ${other} only` : ''
    if (b.pages === 1) return `- ${b.book} "${b.title}": 1 page (${roots[0]?.ref ?? b.book})`
    return `- ${b.book} "${b.title}": ${b.pages} pages${onlyText}. Top: ${top
      .slice(0, 10)
      .map(title)
      .join(', ')}${top.length > 10 ? `, … (${top.length})` : ''}`
  })
  const total = books.reduce((n, b) => n + b.pages, 0)
  const allOnly = books.reduce((n, b) => n + otherOnly(b.book), 0)
  return {
    content: [
      `The in-game guide of this pack (the book players open with G): ${books.length} book(s), ${total} pages. A page that exists in ${own} is given in ${own}${allOnly > 0 ? `; ${allOnly} exist in ${other} only` : ''}.`,
      ...lines,
    ].join('\n'),
    data: { books },
  }
}

/**
 * The contents of a book (or the part below one of its pages): a line per page, with indentation for the levels. When
 * it doesn't fit, the deeper levels are folded and it says how many pages are below.
 */
function listPages(guide: GuideBook, book: string, under: string | undefined, cap: number): ToolResult {
  const all = guide.entries(book)
  if (all.length === 0) return fail(`There is no book "${book}" in the guide. Its books: ${guide.books().map((b) => b.book).join(', ')}.`)
  let roots = guide.roots(book)
  let scope = ''
  if (under !== undefined) {
    const at = guide.get(under.includes(':') ? under : `${book}:${under}`)
    if (!at || at.book !== book) return fail(`There is no page "${under}" in the book ${book}. read_guide {book: "${book}"} lists its pages.`)
    roots = [at]
    scope = ` under "${title(at)}"`
  }
  const below = (e: GuideEntry): number => guide.childrenOf(e).reduce((n, c) => n + 1 + below(c), 0)
  const count = roots.reduce((n, r) => n + 1 + below(r), 0)
  const data = { book, pages: (under !== undefined ? roots.flatMap((r) => [r, ...descendants(guide, r)]) : [...all]).map((e) => entryData(guide, e)) }
  const head = `Pages of the guide book ${book}${scope}: ${count}. Each line is title — path; read one with path: "${book}:<path>".${all.some(inOtherLanguageOnly) ? ` ${englishNames() ? '[zh]' : '[en]'}: in ${languages().other} only.` : ''}`
  const budget = Math.max(200, cap - head.length - 200)
  // Try the whole tree first; when it doesn't fit, fold it level by level, and a folded page says how many pages are
  // below it
  for (let depth = 12; depth >= 1; depth--) {
    const lines: string[] = []
    const walk = (e: GuideEntry, level: number): void => {
      const kids = guide.childrenOf(e)
      const folded = level >= depth && kids.length > 0
      lines.push(`${'  '.repeat(level)}- ${title(e)}${mark(e)} — ${e.path}${folded ? ` (+${below(e)} below: under: "${e.path}")` : ''}`)
      if (!folded) for (const kid of kids) walk(kid, level + 1)
    }
    for (const root of roots) walk(root, 0)
    const text = lines.join('\n')
    if (text.length <= budget || depth === 1) {
      if (text.length <= budget) return { content: `${head}\n${text}`, data, keepWhole: true }
      // Still doesn't fit with a single level left: give as much as fits and say how many lines remain
      let used = 0
      const shown = lines.filter((line) => (used += line.length + 1) <= budget)
      return { content: `${head}\n${shown.join('\n')}\n… ${lines.length - shown.length} more line(s) did not fit: ask under one of the pages above, or search with query.`, data, keepWhole: true }
    }
  }
  return { content: head, data }
}

function descendants(guide: GuideBook, e: GuideEntry): GuideEntry[] {
  return guide.childrenOf(e).flatMap((c) => [c, ...descendants(guide, c)])
}

function searchPages(guide: GuideBook, query: string, book: string | undefined, page: number): ToolResult {
  if (book !== undefined && guide.entries(book).length === 0) return fail(`There is no book "${book}" in the guide. Its books: ${guide.books().map((b) => b.book).join(', ')}.`)
  const hits = guide.search(query, book !== undefined ? { book } : {})
  const where = book !== undefined ? ` in the book ${book}` : ''
  const data = { matched: hits.length, hits: hits.map((h) => ({ ...entryData(guide, h.entry), score: h.score, ...(h.snippet !== undefined ? { snippet: h.snippet } : {}) })) }
  if (hits.length === 0) return { content: `No guide page${where} has all the words of "${query}" in its title, its text or the name of the item it is about. The guide is searched in the language of each page (${languages().own} where there is one).`, data }
  const pages = Math.ceil(hits.length / HITS_PER_PAGE)
  if (page > pages) return fail(`"${query}" matches ${hits.length} guide page(s): there is no page ${page} of the results (${pages} page(s)).`)
  const shown = hits.slice((page - 1) * HITS_PER_PAGE, page * HITS_PER_PAGE)
  const lines = shown.map((h) => `- ${title(h.entry)}${mark(h.entry)} — ${h.entry.ref}${h.snippet !== undefined ? `\n    ${h.snippet}` : ''}`)
  const first = (page - 1) * HITS_PER_PAGE + 1
  const head =
    hits.length > shown.length
      ? `${hits.length} guide pages${where} match "${query}"; these are ${first}–${first + shown.length - 1} (page ${page} of ${pages}), title matches first. Read one with path.`
      : `${hits.length} guide page(s)${where} match "${query}", title matches first. Read one with path.`
  return { content: [head, ...lines].join('\n'), data, keepWhole: true }
}

function pagesAbout(ctx: ToolContext, guide: GuideBook, id: string, meta: number | undefined): ToolResult {
  const pages = guide.about(id, meta)
  const item = guide.itemText(meta !== undefined ? `${id}:${meta}` : id)
  const data = { pages: pages.map((e) => entryData(guide, e)) }
  if (pages.length === 0) {
    const known = ctx.packdata?.items?.get(id, meta)
    return {
      content: `No guide page names ${known ? item : itemKey({ id, ...(meta !== undefined ? { meta } : {}) })} as its subject${meta !== undefined && guide.about(id).length > 0 ? ` (other metas of ${id} have pages: "query" ${id} alone lists them)` : ''}. A page can still mention it in its text: its name as "query" searches the text.`,
      data,
    }
  }
  return { content: [`${pages.length} guide page(s) about ${item}. Read one with path.`, ...pages.map((e) => `- ${title(e)}${mark(e)} — ${e.ref}`)].join('\n'), data }
}

/** The page written in path: book:path (or a title/acronym redirect), optionally with #section; a missing .md is added. */
function findPage(guide: GuideBook, raw: string, book: string | undefined): { entry: GuideEntry; anchor?: string } | undefined {
  const hash = raw.indexOf('#')
  const anchor = hash >= 0 ? raw.slice(hash + 1) : undefined
  const file = (hash >= 0 ? raw.slice(0, hash) : raw).trim().replace(/^\.?\//, '')
  const refs = [file, `${file}.md`, ...(book !== undefined ? [`${book}:${file}`, `${book}:${file}.md`] : [])]
  for (const ref of refs) {
    const entry = guide.get(ref)
    if (entry) return { entry, ...(anchor !== undefined && anchor.length > 0 ? { anchor } : {}) }
  }
  const prefixed = /^([A-Za-z0-9_]+):(.+)$/.exec(file)
  const redirected = prefixed ? guide.resolveRedirect(prefixed[2]!, prefixed[1]!) : guide.resolveRedirect(file, book)
  if (redirected) {
    const chosenAnchor = anchor !== undefined && anchor.length > 0 ? anchor : redirected.anchor
    return { entry: redirected.entry, ...(chosenAnchor !== undefined ? { anchor: chosenAnchor } : {}) }
  }
  return undefined
}

function readPage(guide: GuideBook, i: { path: string; book?: string; offset?: number; english?: boolean }, cap: number): ToolResult {
  const found = findPage(guide, i.path, i.book)
  if (!found) {
    // List the pages with the same file name (the path was remembered wrongly)
    const name = (i.path.split('#')[0] ?? '').split(/[:/]/).pop()?.replace(/\.md$/, '') ?? ''
    const near = name.length > 1 ? guide.books().flatMap((b) => guide.entries(b.book).filter((e) => e.path.split('/').pop()?.replace(/\.md$/, '') === name)) : []
    return fail(
      `There is no guide page "${i.path}". A page is written book:path, e.g. "gregtech:index.md".${near.length > 0 ? ` Pages with that file name: ${near.slice(0, 6).map((e) => `${e.ref} "${title(e)}"`).join(', ')}.` : ''} read_guide {book} lists a book's pages; {query} searches.`,
    )
  }
  const { entry } = found
  // Without "english": the version in the bot's language
  const english = (i.english ?? englishNames()) && entry.english !== undefined
  const page = english ? entry.english! : entry.page
  const rendered = guide.render(entry, english)
  const text = rendered.text
  const parent = guide.parentOf(entry)
  const kids = guide.childrenOf(entry)

  // Where to start reading: offset, or the section after the # in path
  let offset = Math.min(Math.max(0, i.offset ?? 0), text.length)
  let anchorNote = ''
  if (found.anchor !== undefined && i.offset === undefined) {
    const want = found.anchor.toLowerCase()
    const section = rendered.sections.find((s) => s.title.toLowerCase() === want || guideSlug(s.title) === want)
    if (section) offset = section.offset
    else anchorNote = ` No heading of this page matches "#${found.anchor}": this is from the top.`
  }

  const about = page.items.map((ref) => guide.itemText(ref.meta !== undefined ? `${ref.id}:${ref.meta}` : ref.id) + (ref.metas ? ` (metas ${ref.metas.map((m) => (typeof m === 'number' ? m : `${m[0]}–${m[1]}`)).join(', ')})` : ''))
  const others = page.items.flatMap((ref) => guide.about(ref.id, ref.meta)).filter((e, n, all) => e !== entry && all.indexOf(e) === n)
  const lang = isEnglish(entry)
    ? 'English (there is no Chinese version)'
    : !englishNames()
      ? english ? 'the English version' : `Chinese${entry.english ? '; english: true gives the English version' : ''}`
      : entry.english === undefined ? 'Chinese (there is no English version)' : english ? 'English; english: false gives the Chinese version' : 'the Chinese version'
  const head = [
    `Guide page "${page.title}" — ${entry.ref}, ${lang}.${page.date !== undefined || page.author !== undefined ? ` Written${page.date !== undefined ? ` ${page.date}` : ''}${page.author !== undefined ? ` by ${page.author}` : ''}.` : ''}${anchorNote}`,
    about.length > 0 ? `About: ${about.slice(0, 8).join(', ')}${about.length > 8 ? `, … (${about.length})` : ''}.` : '',
    parent ? `Under: "${title(parent)}" (${parent.ref}).` : '',
    kids.length > 0 ? `Sub-pages: ${kids.length}${kids.length <= 6 ? ` — ${kids.map((k) => `"${title(k)}" (${k.ref})`).join(', ')}` : ` (read_guide {book: "${entry.book}", under: "${entry.path}"})`}.` : '',
    others.length > 0 ? `Other pages about the same item: ${others.slice(0, 4).map((e) => `"${title(e)}"${mark(e)} (${e.ref})`).join(', ')}.` : '',
  ].filter((line) => line.length > 0)

  const data = {
    ...entryData(guide, entry),
    lang: page.lang,
    ...(page.author !== undefined ? { author: page.author } : {}),
    ...(page.date !== undefined ? { date: page.date } : {}),
    ...(page.quests.length > 0 ? { quests: page.quests } : {}),
    children: kids.map((k) => k.ref),
    sections: rendered.sections,
    text,
  }

  const headText = head.join('\n')
  const budget = Math.max(1000, cap - headText.length - READ_OVERHEAD)
  let end = text.length
  if (end - offset > budget) {
    // Break at the end of a paragraph where possible
    const hard = offset + budget
    const blank = text.lastIndexOf('\n\n', hard)
    const line = text.lastIndexOf('\n', hard)
    end = blank > offset + budget * 0.6 ? blank : line > offset + budget * 0.3 ? line : hard
  }
  const body = text.slice(offset, end).trim()
  const partial = offset > 0 || end < text.length
  const tail: string[] = []
  if (partial) {
    tail.push(`[chars ${offset}–${end} of ${text.length} of this page.${end < text.length ? ` The rest: the same path with offset: ${end}.` : ' This is the end of the page.'}]`)
    // The sections and where each begins: given when reading from the start or jumping to a section, not repeated
    // when reading on
    if ((i.offset === undefined || i.offset === 0) && rendered.sections.length > 1) {
      const outline = rendered.sections.filter((s) => rendered.sections.length <= 40 || s.level <= 2)
      tail.push(`Its sections (offset: heading): ${outline.map((s) => `${s.offset}: ${'#'.repeat(s.level)} ${s.title}`).join(' · ')}`)
    }
  }
  return { content: [headText, '---', body, ...(tail.length > 0 ? ['---', ...tail] : [])].join('\n'), data, keepWhole: true }
}

export const readGuide: Tool = {
  name: 'read_guide',
  description:
    'The in-game guide of this pack (GuideNH: the book players open with G; your owner reads the same pages): what machines are for, how multiblocks are built and run, power, AE2, Thaumcraft, what a version changed. ' +
    'No arguments: its books. book: its pages. query: search titles, text and item names; an item id as query: the pages about that item. path: read a page.',
  inputSchema: obj({
    path: str('A page, "book:path" as listed; "#heading" starts at that section.', { maxLength: 300 }),
    offset: int('With path: start at this character (a long page says where its rest starts).', { min: 0 }),
    english: bool(N_('With path: false gives the Chinese version, where a page has both (the English one is given otherwise).')),
    query: str('Words to search for, or an item id ("mod:name/meta"; "mod:name": any meta of it).', { maxLength: 200 }),
    book: str('A book of the guide.', { maxLength: 60 }),
    under: str('With book: only below this page (its path).', { maxLength: 300 }),
    page: int('With query: page of the results.', { min: 1 }),
  }),
  async run(ctx, i: { path?: string; offset?: number; english?: boolean; query?: string; book?: string; under?: string; page?: number }): Promise<ToolResult> {
    const guide = ctx.packdata?.guide
    if (!guide) return fail(NO_GUIDE)
    const cap = ctx.maxResultChars?.() ?? DEFAULT_RESULT_MAX_CHARS
    const book = i.book?.trim()
    if (i.path !== undefined && i.path.trim().length > 0) return readPage(guide, { path: i.path.trim(), ...(book !== undefined ? { book } : {}), ...(i.offset !== undefined ? { offset: i.offset } : {}), ...(i.english !== undefined ? { english: i.english } : {}) }, cap)
    if (i.query !== undefined && i.query.trim().length > 0) {
      const item = writtenId(i.query)
      if (item && findPage(guide, i.query.trim(), book)) return fail(`"${i.query.trim()}" is a page of the guide: read it with "path".`)
      return item ? pagesAbout(ctx, guide, item.id, item.meta) : searchPages(guide, i.query.trim(), book, i.page ?? 1)
    }
    if (book !== undefined && book.length > 0) return listPages(guide, book, i.under?.trim() || undefined, cap)
    return listBooks(guide)
  },
}
