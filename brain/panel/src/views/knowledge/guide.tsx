'use client'

// "Knowledge → Guide": the in-game guide bundled with the modpack (the book a player opens with G), read-only. On the
// left, a book's contents (a tree built from each page's parent) or the pages a search found; on the right, one page.
// What it shows is the text the brain renders the guide into, the same as it reads with read_guide: items are written
// "name [id/meta]", and recipe boxes, 3D scenes and pictures are one sentence each about what the game shows there.
// Links between pages (book:path) go to that page; the address carries the page (#knowledge/guide:<page>), so the
// browser's Back returns to the page before.

import { dotted } from '@/lib/format'
import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { groupBy } from 'rambda'
import { Badge, Empty, LoadError } from '@/components/ui'
import { N_, _, currentLanguage, t, useTranslation } from '@/i18n'
import { ApiError, api, errorText, sessionLost } from '@/lib/api'
import { type Block, type Inline, linkTarget, parseBlocks, parseInline, plainText, slugOf } from '@/lib/markdown'
import { aboutBot, createStore } from '@/lib/store'
import { own } from '@/lib/table'
import { Loading } from './common'

interface GuideBook {
  book: string
  title: string
  pages: number
  englishOnly: number
}

interface BooksAnswer {
  available: boolean
  pages: number
  books: GuideBook[]
}

/** A page as the contents and the search list it. */
interface GuideEntry {
  path: string
  book: string
  title: string
  /** The language of the version given: zh_cn or en_us. */
  lang: string
  /** The same path also has an English version. */
  english?: boolean
  parent?: string
}

interface GuideItem {
  id: string
  meta?: number
  metas?: (number | number[])[]
}

interface GuidePage extends GuideEntry {
  author?: string
  date?: string
  items?: GuideItem[]
  children?: GuideEntry[]
  sections?: { level: number; title: string }[]
  /** The body, Markdown. */
  text: string
}

interface SearchHit extends GuideEntry {
  /** 3: in the title, 2: an item it covers, 1: only in the text. */
  score: number
  snippet?: string
}

interface SearchAnswer {
  q: string
  matched: number
  hits: SearchHit[]
  error?: string
}

interface GuideView {
  books: BooksAnswer | null
  /** Why the books or a book's contents did not load, with what retries it. */
  failed: { message: string; retry: () => void } | null
  /** The book whose contents are on the left, and those contents. */
  book: string | null
  list: GuideEntry[] | null
  /** The page being read; english: its English version is the one shown. */
  path: string | null
  page: GuidePage | null
  english: boolean
  /** Why the page asked for is not there. */
  error: string | null
  /** The search: its words, what it found, in this book or all of them. */
  query: string
  hits: SearchAnswer | null
  scope: 'book' | 'all'
  /** The pages in the contents that are expanded. */
  open: ReadonlySet<string>
  /** Names of the items pages cover, by id/meta (null: asked, none known). */
  names: Readonly<Record<string, string | null>>
  /** Bumped when there is somewhere to scroll after drawing: to a section, or (page) back to the top of a page opened. */
  scroll: { seq: number; page: boolean }
}

const store = createStore<GuideView>({
  books: null,
  failed: null,
  book: null,
  list: null,
  path: null,
  page: null,
  english: false,
  error: null,
  query: '',
  hits: null,
  scope: 'book',
  open: new Set(),
  names: {},
  scroll: { seq: 0, page: false },
})

// The steps below change the view as they go and draw it when they are done, so a half-done change (a book chosen,
// its page not yet there) is never drawn. `hold` keeps a change for the next draw; `render` draws everything kept.
let pending: Partial<GuideView> = {}
const view = (): GuideView => ({ ...store.get(), ...pending })
const hold = (patch: Partial<GuideView>) => {
  pending = { ...pending, ...patch }
}
const render = (patch: Partial<GuideView> = {}) => {
  const kept = pending
  pending = {}
  store.set((v) => ({ ...v, ...kept, ...patch, failed: null }))
}
const fail = (message: string, retry: () => void) => {
  const kept = pending
  pending = {}
  store.set((v) => ({ ...v, ...kept, failed: { message, retry } }))
}

/** The section to scroll to this time (what follows # in the link). */
let pendingAnchor: string | null = null
/** The last scroll request carried out. */
let scrolled = 0
aboutBot(() => {
  pending = {}
  pendingAnchor = null
  scrolled = 0
})
const scrollAfter = (page: boolean): Partial<GuideView> => ({ scroll: { seq: store.get().scroll.seq + 1, page } })

const ALERTS: Record<string, [string, string]> = {
  NOTE: [N_('Note'), 'note'],
  TIP: [N_('Tip'), 'tip'],
  IMPORTANT: [N_('Important'), 'important'],
  WARNING: [N_('Warning'), 'warning'],
  CAUTION: [N_('Caution'), 'caution'],
}

/** How many books, how many pages: "1 book", "70 pages". */
const booksText = (n: number): string => (n === 1 ? _('1 book') : _('{{n}} books', { n }))
const pagesText = (n: number): string => (n === 1 ? _('1 page') : _('{{n}} pages', { n }))

/** A page's address. */
export const guideHash = (path: string, anchor?: string): string => `#knowledge/guide:${encodeURIComponent(anchor ? `${path}#${anchor}` : path)}`

/** Expands the top pages of a book's contents. */
const openTops = (list: GuideEntry[], open: ReadonlySet<string>): Set<string> => new Set([...open, ...list.filter((p) => !p.parent).map((p) => p.path)])

/** Entering the guide. arg is what the address has after guide: (a page, optionally with #section); without one it stays where it was. */
async function showGuide(arg: string | undefined): Promise<void> {
  if (arg) {
    const at = arg.indexOf('#')
    const path = at >= 0 ? arg.slice(0, at) : arg
    pendingAnchor = at >= 0 ? arg.slice(at + 1) : null
    const v = view()
    if (path !== v.path || !v.page) await openPage(path)
    else render(scrollAfter(false))
  }
  if (!view().books) await loadBooks()
  else render()
}

/** Added to a request for titles: an English panel asks for the English ones. */
const titlesIn = (): string => (currentLanguage() === 'eng' ? 'english=1' : '')

async function loadBooks(): Promise<void> {
  try {
    const data = await api<BooksAnswer>('GET', `/guide?${titlesIn()}`)
    hold({ books: data })
    const v = view()
    if (data.available && !v.book) await chooseBook(v.page?.book ?? data.books.find((b) => b.book === 'gregtech')?.book ?? data.books[0]?.book)
    else render()
  } catch (e) {
    if (!sessionLost(e)) fail(_('Could not load the guide: {{message}}', { message: errorText(e) }), () => void loadBooks())
  }
}

async function chooseBook(book: string | undefined): Promise<void> {
  if (!book) return render()
  try {
    const data = await api<{ list?: GuideEntry[] }>('GET', `/guide?book=${encodeURIComponent(book)}&${titlesIn()}`)
    const list = data.list ?? []
    // The top pages start expanded
    hold({ book, list, open: openTops(list, view().open) })
    const v = view()
    if (!v.path || !list.some((p) => p.path === v.path)) {
      const first = list.find((p) => !p.parent) ?? list[0]
      // Nothing being read yet: open the book's first page, through the address
      if (first && !v.page) {
        location.hash = guideHash(first.path)
        return
      }
    }
    render()
  } catch (e) {
    if (!sessionLost(e)) fail(_('Could not load the contents of this book: {{message}}', { message: errorText(e) }), () => void chooseBook(book))
  }
}

/** english: ask for the English version (the server gives the default one when the page has none). An English panel asks for it first. */
async function openPage(path: string, english = currentLanguage() === 'eng'): Promise<void> {
  try {
    const page = await api<GuidePage>('GET', `/guide/page?path=${encodeURIComponent(path)}${english ? '&english=1' : ''}`)
    // Reading the English version of a page that also has the default one
    hold({ path, page, english: english && page.english === true, error: null })
    // The contents go to this page's book, opened down to it
    if (view().book !== page.book) {
      hold({ book: page.book })
      const data = await api<{ list?: GuideEntry[] }>('GET', `/guide?book=${encodeURIComponent(page.book)}&${titlesIn()}`)
      const list = data.list ?? []
      hold({ list, open: openTops(list, view().open) })
      // Another book: what was searched in "this book" follows it
      const v = view()
      if (v.query.trim() && v.scope === 'book') await search(v.query)
    }
    hold({ open: new Set([...view().open, ...ancestors(path, view().list).map((p) => p.path)]) })
    void loadItemNames(page)
  } catch (e) {
    if (sessionLost(e)) return
    hold({
      path,
      page: null,
      error:
        e instanceof ApiError && e.status === 404
          ? _('The guide has no such page ({{path}})', { path })
          : _('Could not load this page: {{message}}', { message: errorText(e) }),
    })
  }
  // Another page: go to the section asked for; without one, back to the top of the page if it has scrolled out of sight
  render(scrollAfter(true))
}

/** The pages above a page in the contents, top first. */
function ancestors(path: string, list: GuideEntry[] | null): GuideEntry[] {
  const byPath = new Map((list ?? []).map((p) => [p.path, p]))
  const out: GuideEntry[] = []
  let p = byPath.get(byPath.get(path)?.parent ?? '')
  while (p && out.length < 20) {
    out.unshift(p)
    p = byPath.get(p.parent ?? '')
  }
  return out
}

const firstMeta = (metas: GuideItem['metas']): number => {
  const m = metas?.[0]
  return Array.isArray(m) ? (m[0] ?? 0) : (m ?? 0)
}
const itemKey = (it: GuideItem): string => `${it.id}/${it.meta ?? firstMeta(it.metas)}`

/** The names of the items a page covers (it lists them): asked all at once. */
async function loadItemNames(page: GuidePage): Promise<void> {
  const known = view().names
  const keys = (page.items ?? []).map(itemKey).filter((k) => !(k in known))
  if (keys.length === 0) return
  try {
    const names = (await api<{ names?: Record<string, string> }>('GET', `/items/names?q=${encodeURIComponent(keys.slice(0, 100).join(','))}`)).names ?? {}
    const next = { names: { ...view().names, ...Object.fromEntries(keys.map((k) => [k, names[k] ?? null])) } }
    if (view().page === page) render(next)
    else hold(next)
  } catch {
    /* without names the ids show */
  }
}

async function search(q: string): Promise<void> {
  hold({ query: q })
  if (!q.trim()) return render({ hits: null })
  try {
    const params = new URLSearchParams({ q, limit: '60' })
    const v = view()
    if (v.scope === 'book' && v.book) params.set('book', v.book)
    if (currentLanguage() === 'eng') params.set('english', '1')
    hold({ hits: await api<SearchAnswer>('GET', `/guide/search?${params}`) })
  } catch (e) {
    if (!sessionLost(e)) hold({ hits: { q, matched: 0, hits: [], error: errorText(e) } })
  }
  render()
}

/** Goes to the section the address named (by anchor, then by title). True when it found it. */
function scrollToAnchor(root: HTMLElement | null): boolean {
  if (!pendingAnchor || !root) return false
  const want = pendingAnchor
  pendingAnchor = null
  const heads = [...root.querySelectorAll<HTMLElement>('.gbody [data-slug]')]
  const target =
    heads.find((x) => x.dataset.slug === want) ?? heads.find((x) => x.dataset.slug === slugOf(want)) ?? heads.find((x) => x.textContent?.trim() === want.trim())
  if (!target) return false
  target.scrollIntoView({ block: 'start' })
  target.classList.add('flash')
  setTimeout(() => target.classList.remove('flash'), 1600)
  return true
}

// ── The body: blocks and inline parts → elements ──

const WRAPS = { strong: 'strong', em: 'em', del: 'del', u: 'u', kbd: 'kbd', sup: 'sup', sub: 'sub', span: 'span' } as const

function inlineNode(n: Inline, page: GuidePage, key: number): ReactNode {
  if (n.t === 'text') return n.v
  if (n.t === 'br') return <br key={key} />
  if (n.t === 'code') return <code key={key}>{n.v}</code>
  if (n.t === 'abbr') {
    return (
      <abbr key={key} title={n.title}>
        {inlineNodes(n.c, page)}
      </abbr>
    )
  }
  if (n.t === 'item') {
    return (
      <span
        key={key}
        className="gid font-mono text-[10.5px] leading-[normal] font-normal text-faint ml-0.5 whitespace-nowrap before:content-['['] after:content-[']']"
        title={_('Item id: {{id}}', { id: n.id })}
      >
        {n.id}
      </span>
    )
  }
  if (n.t === 'game') {
    return (
      <span key={key} className="ggame [display:inline] py-0.25 px-1.5 border border-dashed border-line-strong rounded-[5px] bg-[#13171b] text-muted text-md">
        <span className="ggame-kind text-faint text-xs mr-1.5 after:content-['：'] lang-en:after:content-[':_']">
          {n.kind ? _('{{kind}} in the game', { kind: n.kind }) : _('In the game here')}
        </span>
        {inlineNodes(n.c, page)}
      </span>
    )
  }
  if (n.t === 'link') {
    const target = linkTarget(n.href)
    const inner = inlineNodes(n.c, page)
    if (!target) return <span key={key}>{inner}</span>
    if (target.kind === 'web') {
      return (
        <a
          key={key}
          href={target.url}
          target="_blank"
          rel="noopener noreferrer"
          title={_('{{url}} (opens in a new tab; an external site)', { url: target.url })}
        >
          {inner}
          <span className="text-faint">{' ↗'}</span>
        </a>
      )
    }
    if (target.kind === 'anchor') {
      return (
        <a key={key} href={guideHash(page.path, target.anchor)}>
          {inner}
        </a>
      )
    }
    return (
      <a key={key} href={guideHash(target.path, target.anchor)} title={target.path}>
        {inner}
      </a>
    )
  }
  const Tag = WRAPS[n.t]
  return <Tag key={key}>{inlineNodes(n.c, page)}</Tag>
}

const inlineNodes = (nodes: Inline[], page: GuidePage): ReactNode[] => nodes.map((n, i) => inlineNode(n, page, i))
const inlineText = (text: string, page: GuidePage): ReactNode[] => inlineNodes(parseInline(text), page)

function blockNode(b: Block, page: GuidePage, key: number): ReactNode {
  switch (b.type) {
    case 'heading': {
      const Tag = `h${Math.min(6, b.level + 2)}` as 'h3'
      return (
        <Tag key={key} className="ghead" data-slug={b.slug}>
          {inlineText(b.text, page)}
        </Tag>
      )
    }
    case 'para':
      return <p key={key}>{inlineText(b.text, page)}</p>
    case 'hr':
      return <hr key={key} />
    case 'code':
      return (
        <pre key={key} className="code">
          <code>{b.text}</code>
        </pre>
      )
    case 'list': {
      const items = b.items.map((it, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: the items of a list in the text, in its order
        <li key={i}>{blockNodes(it.blocks, page)}</li>
      ))
      return b.ordered ? (
        <ol key={key} className={b.tight ? 'tight' : ''} start={b.start !== 1 ? b.start : undefined}>
          {items}
        </ol>
      ) : (
        <ul key={key} className={b.tight ? 'tight' : ''}>
          {items}
        </ul>
      )
    }
    case 'quote': {
      const [label, tone] = (b.alert && ALERTS[b.alert]) || []
      return (
        <blockquote key={key} className={tone ? `galert ${tone}` : ''}>
          {label ? (
            <p className="galert-title font-bold text-md mt-1 in-[.galert.note]:text-accent in-[.galert.tip]:text-ok in-[.galert.important]:text-model in-[.galert.warning]:text-warn in-[.galert.caution]:text-bad">
              {t(label)}
            </p>
          ) : null}
          {blockNodes(b.blocks, page)}
        </blockquote>
      )
    }
    case 'table': {
      const align = (n: number) => (b.align[n] ? { textAlign: b.align[n] } : undefined)
      return (
        <div key={key} className="gtable overflow-x-auto my-2.5">
          <table>
            <thead>
              <tr>
                {b.head.map((c, n) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: the columns of a table, in their order
                  <th key={n} style={align(n)}>
                    {inlineText(c, page)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {b.rows.map((row, r) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: the rows of a table, in their order
                <tr key={r}>
                  {row.map((c, n) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: the columns of a table, in their order
                    <td key={n} style={align(n)}>
                      {inlineText(c, page)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )
    }
    case 'details':
      return (
        <details key={key} className="fold gdetails my-2.5 py-1 px-2.5 border border-line rounded-md">
          <summary>{inlineText(b.summary || _('Expand'), page)}</summary>
          {blockNodes(b.blocks, page)}
        </details>
      )
  }
}

const blockNodes = (blocks: Block[], page: GuidePage): ReactNode[] => blocks.map((b, i) => blockNode(b, page, i))

// ── Drawing ──

function HitList({ v, hits }: { v: GuideView; hits: SearchAnswer }) {
  const { _ } = useTranslation()
  if (hits.error) return <p className="error">{hits.error}</p>
  if (hits.hits.length === 0) return <Empty title={_('Nothing found')} hint={_('Try other words, or search "All books".')} />
  const why: Record<number, string> = { 3: _('the title'), 2: _('the items it covers'), 1: _('the text') }
  return (
    <div>
      <p className="hint">
        {hits.matched > hits.hits.length
          ? _('Found {{matched}} pages; showing the first {{shown}}.', { matched: hits.matched, shown: hits.hits.length })
          : hits.matched === 1
            ? _('Found 1 page.')
            : _('Found {{matched}} pages.', { matched: hits.matched })}
      </p>
      <ul className="picks max-h-[calc(100vh_-_280px)] phone:max-h-60" aria-label={_('Pages found')}>
        {hits.hits.map((hit) => (
          <li key={hit.path}>
            <a className="pick" href={guideHash(hit.path)} aria-current={hit.path === v.path ? 'true' : 'false'}>
              <span className="flex gap-2 items-baseline flex-wrap wrap-anywhere">
                <span>{hit.title}</span>
                {hit.lang === 'en_us' ? <Badge text={_('English')} /> : null}
                <span className="muted small">{_('Matched in {{where}}', { where: why[hit.score] ?? why[1] })}</span>
              </span>
              {hit.snippet ? <span className="line-clamp-2 text-xs text-muted">{plainText(hit.snippet)}</span> : null}
              {v.scope === 'all' ? <span className="line-clamp-2 text-xs text-muted mono">{hit.book}</span> : null}
            </a>
          </li>
        ))}
      </ul>
    </div>
  )
}

/** The contents: a book's pages as a tree built from each page's parent; branches expand and collapse. */
function Tree({ v, books }: { v: GuideView; books: BooksAnswer }) {
  const { _ } = useTranslation()
  const list = v.list ?? []
  if (list.length === 0) return <Empty title={_('This book is empty')} />
  const paths = new Set(list.map((p) => p.path))
  const children = groupBy((p: GuideEntry) => (p.parent && paths.has(p.parent) ? p.parent : ''))(list)
  const toggle = (path: string) => {
    const open = new Set(view().open)
    if (open.has(path)) open.delete(path)
    else open.add(path)
    render({ open })
  }
  const branch = (key: string, depth: number): ReactNode => (
    <ul
      className={depth === 0 ? 'list-none m-0 p-0' : 'list-none m-0 p-0 pl-3.5 border-l border-l-line ml-2'}
      role={depth === 0 ? 'tree' : 'group'}
      aria-label={depth === 0 ? _('Contents') : undefined}
    >
      {(own(children, key) ?? []).map((p) => {
        const kids = own(children, p.path) ?? []
        const open = v.open.has(p.path)
        return (
          <li key={p.path} role="treeitem" aria-expanded={kids.length > 0 ? (open ? 'true' : 'false') : undefined}>
            <div className="gnode flex items-baseline gap-1 py-0.25">
              {kids.length > 0 ? (
                <button
                  type="button"
                  className="gtoggle"
                  aria-label={open ? _('Collapse') : _('Expand')}
                  aria-expanded={open ? 'true' : 'false'}
                  onClick={() => toggle(p.path)}
                >
                  {open ? '▾' : '▸'}
                </button>
              ) : (
                <span className="gtoggle" aria-hidden="true" />
              )}
              <a href={guideHash(p.path)} aria-current={p.path === v.path ? 'page' : undefined}>
                {p.title}
              </a>
              {p.lang === 'en_us' ? (
                <span className="text-[10.5px] text-warn border border-[#5a4619] rounded-[3px] px-0.75 ml-1" title={_('This page is only in English')}>
                  {_('EN')}
                </span>
              ) : null}
              {kids.length > 0 ? <span className="text-[11px] text-faint">{String(kids.length)}</span> : null}
            </div>
            {kids.length > 0 && open ? branch(p.path, depth + 1) : null}
          </li>
        )
      })}
    </ul>
  )
  return (
    <nav
      className="max-h-[calc(100vh_-_250px)] overflow-y-auto pr-1 phone:max-h-65 phone:border phone:border-line phone:rounded-md phone:p-1"
      aria-label={_('Contents of {{book}}', { book: books.books.find((b) => b.book === v.book)?.title ?? '' })}
    >
      {branch('', 0)}
    </nav>
  )
}

/** The search box. What is typed is searched after a pause of 300 ms. */
function SearchBox({ query }: { query: string }) {
  const { _ } = useTranslation()
  const [text, setText] = useState(query)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  return (
    <input
      id="guide-q"
      type="search"
      value={text}
      placeholder={_('Search: separate words with spaces')}
      aria-label={_('Search the guide')}
      autoComplete="off"
      onChange={(ev) => {
        const q = ev.target.value
        setText(q)
        clearTimeout(timer.current)
        timer.current = setTimeout(() => void search(q), 300)
      }}
    />
  )
}

function SideColumn({ v, books }: { v: GuideView; books: BooksAnswer }) {
  const { _ } = useTranslation()
  return (
    <div className="guide-side flex flex-col gap-2 sticky top-0 min-w-0 phone:static">
      {/* Keyed by the book shown: the choice stays on the picked book while its contents load, and follows a page opened in another book */}
      <select
        key={v.book ?? ''}
        aria-label={_('Which book')}
        defaultValue={v.book ?? undefined}
        onChange={(ev) => {
          hold({ path: null, page: null })
          void chooseBook(ev.target.value).then(() => {
            if (view().hits) void search(view().query)
          })
        }}
      >
        {books.books.map((b) => (
          <option key={b.book} value={b.book}>
            {b.englishOnly > 0
              ? _('{{title}} ({{pages}}, {{englishOnly}} only in English)', { title: b.title, pages: pagesText(b.pages), englishOnly: b.englishOnly })
              : _('{{title}} ({{pages}})', { title: b.title, pages: pagesText(b.pages) })}
          </option>
        ))}
      </select>
      <div className="row guide-search flex-nowrap">
        <SearchBox query={v.query} />
        <select
          aria-label={_('Where to search')}
          value={v.scope}
          onChange={(ev) => {
            render({ scope: ev.target.value === 'all' ? 'all' : 'book' })
            if (view().query.trim()) void search(view().query)
          }}
        >
          <option value="book">{_('This book')}</option>
          <option value="all">{_('All books')}</option>
        </select>
      </div>
      {v.hits ? <HitList v={v} hits={v.hits} /> : <Tree v={v} books={books} />}
    </div>
  )
}

function Article({ v, page }: { v: GuideView; page: GuidePage }) {
  const { _ } = useTranslation()
  const blocks = useMemo(() => {
    const parsed = parseBlocks(page.text)
    // The body often starts with the title itself: not twice
    const first = parsed[0]
    if (first?.type === 'heading' && first.text.trim() === page.title.trim()) parsed.shift()
    return parsed
  }, [page])
  const crumbs = ancestors(page.path, v.list)
  const sections = (page.sections ?? []).filter((s) => s.level <= 2 && s.title.trim() !== page.title.trim())
  const items = page.items ?? []
  const children = page.children ?? []
  return (
    <article className="card detail guide-page pt-4.5 pb-5.5 px-5.5" aria-label={page.title}>
      {crumbs.length > 0 ? (
        <nav className="text-sm mb-1" aria-label={_('Position in the contents')}>
          {crumbs.map((c) => (
            <Fragment key={c.path}>
              <a href={guideHash(c.path)}>{c.title}</a>
              <span className="text-faint">{' › '}</span>
            </Fragment>
          ))}
        </nav>
      ) : null}
      <div className="row gtitle">
        <h2 className="fill">{page.title}</h2>
        {page.lang === 'en_us' ? <Badge text={v.english ? _('English original') : _('English only')} tone="warn" /> : null}
        {page.english ? (
          <a
            className="small"
            href="#"
            onClick={(ev) => {
              ev.preventDefault()
              void openPage(page.path, !v.english)
            }}
          >
            {v.english ? _('Read in Chinese') : _('Read the English original')}
          </a>
        ) : null}
      </div>
      <p className="hint mono">{dotted([page.path, page.author && _('by {{author}}', { author: page.author }), page.date])}</p>
      {items.length > 0 ? (
        <p className="gitems flex flex-wrap gap-1 items-center">
          <span className="muted">{_('This page covers: ')}</span>
          {items.slice(0, 24).map((it, n) => (
            <span
              // biome-ignore lint/suspicious/noArrayIndexKey: the items a page lists, in its order; one may come twice
              key={n}
              className="chip"
              title={`${it.id}${it.meta !== undefined ? `/${it.meta}` : it.metas ? ` ${JSON.stringify(it.metas)}` : ''}`}
            >
              {v.names[itemKey(it)] ?? it.id.split(':').pop()}
            </span>
          ))}
          {items.length > 24 ? <span className="muted">{` ${_('and more, {{n}} in all', { n: items.length })}`}</span> : null}
        </p>
      ) : null}
      {sections.length >= 3 ? (
        <nav className="flex flex-wrap gap-x-3 gap-y-1 py-1.5 px-2.5 mt-2 mb-1 border border-line rounded-md text-md" aria-label={_('Sections of this page')}>
          {sections.map((s, n) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: the sections of a page, in its order; two may share a title
            <a key={n} href={guideHash(page.path, slugOf(s.title))} className={s.level > 1 ? 'sub text-sm text-[#9fc2ff]' : ''}>
              {s.title}
            </a>
          ))}
        </nav>
      ) : null}
      <div className="gbody text-[14.5px] leading-[1.75] max-w-205">{blockNodes(blocks, page)}</div>
      {children.length > 0 ? (
        <div className="gkids mt-4.5 pt-2.5 border-t border-t-line">
          <h3>{_('Subpages')}</h3>
          <ul className="plain">
            {children.map((c) => (
              <li key={c.path}>
                <a href={guideHash(c.path)}>{c.title}</a>
                {c.lang === 'en_us' ? <span className="text-[10.5px] text-warn border border-[#5a4619] rounded-[3px] px-0.75 ml-1">{_('EN')}</span> : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </article>
  )
}

function PageColumn({ v }: { v: GuideView }) {
  const { _ } = useTranslation()
  if (v.error) {
    return (
      <div className="card detail guide-page pt-4.5 pb-5.5 px-5.5">
        <Empty title={v.error} hint={_('Click a page in the contents on the left.')} />
      </div>
    )
  }
  if (!v.page) {
    return (
      <div className="card detail guide-page pt-4.5 pb-5.5 px-5.5">
        <Empty title={_('Click a page in the contents on the left')} hint="" />
      </div>
    )
  }
  return <Article v={v} page={v.page} />
}

export function GuidePane({ visit, arg }: { visit: number; arg: string | undefined }) {
  const { _ } = useTranslation()
  const v = store.use()
  const split = useRef<HTMLDivElement>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: every visit to the tab loads it again, as entering the page did
  useEffect(() => {
    void showGuide(arg)
  }, [visit, arg])
  useEffect(() => {
    if (v.scroll.seq === scrolled) return
    scrolled = v.scroll.seq
    if (scrollToAnchor(split.current) || !v.scroll.page) return
    const article = split.current?.querySelector('.guide-page')
    if (article && article.getBoundingClientRect().top < 0) article.scrollIntoView({ block: 'start' })
  }, [v.scroll])

  if (v.failed) return <LoadError message={v.failed.message} retry={v.failed.retry} />
  const books = v.books
  if (!books) return <Loading />
  if (!books.available) {
    return (
      <Empty title={_('This brain has no in-game guide data')} hint={_('The local packdata has no guide pages (see "In-game guide" in docs/PACKDATA.md).')} />
    )
  }
  return (
    <>
      <p className="muted">
        {_(
          'The in-game guide bundled with the modpack (the book a player opens with G in the game): {{books}}, {{pages}}. This is the text the brain renders it into, the same as what it reads with read_guide: items are written as "name [id]", and pictures, recipe boxes and 3D scenes are one sentence of description each.',
          { books: booksText(books.books.length), pages: pagesText(books.pages) },
        )}
      </p>
      <div ref={split} className="split guide">
        <SideColumn v={v} books={books} />
        <PageColumn v={v} />
      </div>
    </>
  )
}
