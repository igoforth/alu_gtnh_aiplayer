// The in-game guide's body (the Markdown the brain renders it into) → a structure of blocks and inline parts. The guide
// page builds React elements from that structure, never an HTML string: the text comes from the modpack, and only a few
// of its HTML tags are recognised (<br> <u> <kbd> <a title> <sup> <details>); any other tag shows as text.
// Nothing here touches the DOM or React, so tests run it directly (tests/markdown.test.ts).
//
// Blocks: heading { level, text, slug } · para { text } · list { ordered, start, tight, items: [{ blocks }] }
//         quote { alert?, blocks } (alert is NOTE/TIP/IMPORTANT/WARNING/CAUTION from > [!NOTE] and the like) · code { lang, text }
//         table { align, head, rows } (cells are source text) · hr · details { summary, blocks }
// Inline: text { v } · strong / em / del / u / kbd / sup / sub / span { c } · code { v } · br
//         link { href, c } · abbr { title, c } (<a title="translator's note">) · item { id } (the [id/meta] in "name [id/meta]")
//         game { kind, c } ([… shown here in the game …]: a picture, a recipe box or a 3D scene in the game)

import { _ } from '@/i18n'

export type Block =
  | { type: 'heading'; level: number; text: string; slug: string }
  | { type: 'para'; text: string }
  | { type: 'hr' }
  | { type: 'code'; lang: string; text: string }
  | { type: 'list'; ordered: boolean; start: number; tight: boolean; items: { blocks: Block[] }[] }
  | { type: 'quote'; alert?: Alert; blocks: Block[] }
  | { type: 'table'; align: Align[]; head: string[]; rows: string[][] }
  | { type: 'details'; summary: string; blocks: Block[] }

export type Alert = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION'
export type Align = 'left' | 'center' | 'right' | ''

/** Inline parts that only wrap other parts, each drawn as the element of the same name. */
export type WrapKind = 'strong' | 'em' | 'del' | 'u' | 'kbd' | 'sup' | 'sub' | 'span'

export type Inline =
  | { t: 'text'; v: string }
  | { t: 'br' }
  | { t: 'code'; v: string }
  | { t: WrapKind; c: Inline[] }
  | { t: 'link'; href: string; c: Inline[] }
  | { t: 'abbr'; title: string; c: Inline[] }
  | { t: 'item'; id: string }
  | { t: 'game'; kind: string; c: Inline[] }

export type LinkTarget = { kind: 'web'; url: string } | { kind: 'anchor'; anchor: string } | { kind: 'page'; path: string; anchor?: string }

/** A link between guide pages (book:path, optionally with #section), to the web, or to a #section of this page. Anything else is null (shown as plain text). */
export function linkTarget(href: unknown): LinkTarget | null {
  const raw = String(href ?? '').trim()
  if (/^https?:\/\//i.test(raw)) return { kind: 'web', url: raw }
  if (raw.startsWith('#') && raw.length > 1) return { kind: 'anchor', anchor: safeDecode(raw.slice(1)) }
  const m = /^([a-z0-9_]+):([^\s#]+)(?:#(.*))?$/i.exec(raw)
  if (m) return { kind: 'page', path: `${m[1]}:${m[2]}`, ...(m[3] ? { anchor: safeDecode(m[3]) } : {}) }
  return null
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** A section title → its anchor on the page, written as GitHub does: lower case, punctuation dropped, whitespace as -. */
export function slugOf(title: unknown): string {
  return String(title)
    .trim()
    .toLowerCase()
    .replace(/<[^>]*>/g, '')
    .replace(/[^\p{L}\p{N}\s_-]/gu, '')
    .replace(/\s/g, '-')
}

// ── Blocks ──

const FENCE = /^\s*(```|~~~)\s*([^`\s]*)\s*$/
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-*:?\s*)*\|?\s*$/
const ALERT = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i

const indentOf = (line: string): number => (/^\s*/.exec(line)?.[0] ?? '').replace(/\t/g, '    ').length
const blank = (line: string): boolean => line.trim().length === 0

/** Removes the indent all the lines share (the inside of a <details> is often indented two spaces as a whole). */
function dedent(lines: string[]): string[] {
  const widths = lines.filter((l) => !blank(l)).map(indentOf)
  const cut = widths.length > 0 ? Math.min(...widths) : 0
  return lines.map((l) => (blank(l) ? '' : l.replace(/\t/g, '    ').slice(cut)))
}

/** Whether this line starts a block of its own (a paragraph ends before it). */
function startsBlock(line: string, next: string | undefined): boolean {
  return (
    FENCE.test(line) ||
    HEADING.test(line) ||
    HR.test(line) ||
    /^\s*>/.test(line) ||
    LIST_ITEM.test(line) ||
    /^\s*<details\b/i.test(line) ||
    (/^\s*\|/.test(line) && next !== undefined && TABLE_RULE.test(next) && next.includes('-'))
  )
}

export function parseBlocks(text: unknown): Block[] {
  return blocksOf(
    String(text ?? '')
      .replace(/\r\n?/g, '\n')
      .split('\n'),
  )
}

function blocksOf(lines: string[]): Block[] {
  const out: Block[] = []
  let i = 0
  while (i < lines.length) {
    const line = lines[i] ?? ''
    if (blank(line)) {
      i++
      continue
    }
    // Code
    const fence = FENCE.exec(line)
    if (fence) {
      const body: string[] = []
      const close = new RegExp(`^\\s*${fence[1]}\\s*$`)
      i++
      while (i < lines.length && !close.test(lines[i] ?? '')) body.push(lines[i++] ?? '')
      i++
      out.push({ type: 'code', lang: fence[2] ?? '', text: dedent(body).join('\n') })
      continue
    }
    // <details><summary>…</summary> … </details>
    if (/^\s*<details\b/i.test(line)) {
      const body: string[] = []
      let depth = 0
      for (; i < lines.length; i++) {
        const at = lines[i] ?? ''
        depth += (at.match(/<details\b/gi) ?? []).length
        depth -= (at.match(/<\/details>/gi) ?? []).length
        body.push(at)
        if (depth <= 0) {
          i++
          break
        }
      }
      let inner = body
        .join('\n')
        .replace(/^\s*<details\b[^>]*>/i, '')
        .replace(/<\/details>\s*$/i, '')
      let summary = ''
      const sm = /^\s*<summary>([\s\S]*?)<\/summary>/i.exec(inner)
      if (sm) {
        summary = (sm[1] ?? '').trim()
        inner = inner.slice(sm[0].length)
      }
      out.push({ type: 'details', summary, blocks: blocksOf(dedent(inner.split('\n'))) })
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      const title = heading[2] ?? ''
      out.push({ type: 'heading', level: (heading[1] ?? '#').length, text: title, slug: slugOf(title) })
      i++
      continue
    }
    if (HR.test(line)) {
      out.push({ type: 'hr' })
      i++
      continue
    }
    // A table: a head row, an alignment row, then one row per line
    const rule = lines[i + 1]
    if (/^\s*\|/.test(line) && rule !== undefined && TABLE_RULE.test(rule) && rule.includes('-')) {
      const head = cellsOf(line)
      const align = cellsOf(rule).map((c): Align => (/^:-*:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : /^:-/.test(c) ? 'left' : ''))
      const rows: string[][] = []
      i += 2
      while (i < lines.length && /^\s*\|/.test(lines[i] ?? '')) rows.push(cellsOf(lines[i++] ?? ''))
      out.push({ type: 'table', align, head, rows })
      continue
    }
    // A quote (> [!WARNING] and the like make a callout)
    if (/^\s*>/.test(line)) {
      const body: string[] = []
      while (i < lines.length && /^\s*>/.test(lines[i] ?? '')) body.push((lines[i++] ?? '').replace(/^\s*> ?/, ''))
      const alert = ALERT.exec(body[0]?.trim() ?? '')
      out.push({ type: 'quote', ...(alert ? { alert: (alert[1] ?? '').toUpperCase() as Alert } : {}), blocks: blocksOf(alert ? body.slice(1) : body) })
      continue
    }
    if (LIST_ITEM.test(line)) {
      const [list, next] = listAt(lines, i)
      out.push(list)
      i = next
      continue
    }
    // A paragraph: up to a blank line or the next block
    const para = [line.trim()]
    i++
    while (i < lines.length && !blank(lines[i] ?? '') && !startsBlock(lines[i] ?? '', lines[i + 1])) para.push((lines[i++] ?? '').trim())
    out.push({ type: 'para', text: para.join('\n') })
  }
  return out
}

/** A table row → its cells (\| is a bar in the text). */
function cellsOf(line: string): string[] {
  let row = line.trim()
  if (row.startsWith('|')) row = row.slice(1)
  if (row.endsWith('|') && !row.endsWith('\\|')) row = row.slice(0, -1)
  const cells: string[] = []
  let cell = ''
  for (let n = 0; n < row.length; n++) {
    if (row[n] === '\\' && row[n + 1] === '|') {
      cell += '|'
      n++
    } else if (row[n] === '|') {
      cells.push(cell.trim())
      cell = ''
    } else cell += row[n]
  }
  cells.push(cell.trim())
  return cells
}

/**
 * The list starting at line `start`: the items at its level. Deeper indented lines belong to the item above, and an
 * item's lines are read as blocks again, which is how nested lists come out.
 */
function listAt(lines: string[], start: number): [Block, number] {
  const first = LIST_ITEM.exec(lines[start] ?? '') as RegExpExecArray
  const base = indentOf(first[1] ?? '')
  const ordered = /\d/.test(first[2] ?? '')
  const items: { lines: string[]; width: number }[] = []
  let tight = true
  let i = start
  let item: { lines: string[]; width: number } | null = null
  while (i < lines.length) {
    const line = lines[i] ?? ''
    const m = LIST_ITEM.exec(line)
    if (m && indentOf(m[1] ?? '') <= base + 1 && /\d/.test(m[2] ?? '') === ordered) {
      item = { lines: [m[3] ?? ''], width: indentOf(m[1] ?? '') + (m[2] ?? '').length + 1 }
      items.push(item)
      i++
      continue
    }
    if (blank(line)) {
      // After blank lines, only what still belongs to this list (its next item, or an indented continuation) is inside it
      let j = i
      while (j < lines.length && blank(lines[j] ?? '')) j++
      const after = lines[j]
      const am = after !== undefined ? LIST_ITEM.exec(after) : null
      const continues =
        after !== undefined && (indentOf(after) > base + 1 || (am !== null && indentOf(am[1] ?? '') <= base + 1 && /\d/.test(am[2] ?? '') === ordered))
      if (!continues) break
      tight = false
      item?.lines.push('')
      i++
      continue
    }
    if (indentOf(line) > base + 1) {
      item?.lines.push(line.replace(/\t/g, '    ').slice(Math.min(item.width, indentOf(line))))
      i++
      continue
    }
    // An unindented continuation line (the line before is not blank and this one starts no block): still this item's text
    if (!blank(lines[i - 1] ?? '') && !startsBlock(line, lines[i + 1])) {
      item?.lines.push(line.trim())
      i++
      continue
    }
    break
  }
  return [
    { type: 'list', ordered, start: ordered ? Number.parseInt(first[2] ?? '1', 10) : 1, tight, items: items.map((it) => ({ blocks: blocksOf(it.lines) })) },
    i,
  ]
}

// ── Inline ──

const ITEM_REF = /^[A-Za-z0-9_.-]+:[^\s\][]+$/
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" }
const PAIRED_TAGS = new Set(['u', 'kbd', 'sup', 'sub', 'b', 'strong', 'i', 'em', 's', 'del', 'a', 'span', 'code', 'font', 'small', 'big', 'center'])
const TAG_KIND: Record<string, WrapKind> = {
  b: 'strong',
  strong: 'strong',
  i: 'em',
  em: 'em',
  s: 'del',
  del: 'del',
  u: 'u',
  kbd: 'kbd',
  sup: 'sup',
  sub: 'sub',
}

/** From the [ at `open`, the matching ] (pairs in between are skipped); -1 when there is none. */
function closeBracket(text: string, open: number, l = '[', r = ']'): number {
  let depth = 0
  for (let n = open; n < text.length; n++) {
    if (text[n] === '\\') {
      n++
      continue
    }
    if (text[n] === l) depth++
    else if (text[n] === r && --depth === 0) return n
  }
  return -1
}

/** The next `mark` not after a backslash; -1 when there is none. */
function findMark(text: string, mark: string, from: number): number {
  for (let n = from; n <= text.length - mark.length; n++) {
    if (text[n] === '\\') {
      n++
      continue
    }
    if (text.startsWith(mark, n)) return n
  }
  return -1
}

export function parseInline(text: unknown): Inline[] {
  const out: Inline[] = []
  const src = String(text ?? '')
  let buf = ''
  const flush = () => {
    if (buf) out.push({ t: 'text', v: buf })
    buf = ''
  }
  for (let i = 0; i < src.length; ) {
    const ch = src[i] ?? ''
    // Backslash escapes
    if (ch === '\\' && i + 1 < src.length && /[\\`*_{}[\]()#+\-.!|~<>]/.test(src[i + 1] ?? '')) {
      buf += src[i + 1]
      i += 2
      continue
    }
    if (ch === '\n') {
      flush()
      out.push({ t: 'br' })
      i++
      continue
    }
    if (ch === '`') {
      const end = src.indexOf('`', i + 1)
      if (end > i) {
        flush()
        out.push({ t: 'code', v: src.slice(i + 1, end) })
        i = end + 1
        continue
      }
    }
    // **bold** __bold__ ~~struck~~ *italic*
    const pair = src.startsWith('**', i) ? '**' : src.startsWith('__', i) ? '__' : src.startsWith('~~', i) ? '~~' : ch === '*' ? '*' : null
    if (pair) {
      const end = findMark(src, pair, i + pair.length)
      const inner = end > i + pair.length ? src.slice(i + pair.length, end) : ''
      if (inner && !/^\s/.test(inner) && !/\s$/.test(inner)) {
        flush()
        out.push({ t: pair === '~~' ? 'del' : pair === '*' ? 'em' : 'strong', c: parseInline(inner) })
        i = end + pair.length
        continue
      }
    }
    // ![picture](address): the brain has already replaced the picture with a sentence; only the caption is left
    if (ch === '!' && src[i + 1] === '[') {
      const close = closeBracket(src, i + 1)
      if (close > 0 && src[close + 1] === '(') {
        const end = closeBracket(src, close + 1, '(', ')')
        if (end > 0) {
          flush()
          out.push(...parseInline(src.slice(i + 2, close)))
          i = end + 1
          continue
        }
      }
    }
    if (ch === '[') {
      const close = closeBracket(src, i)
      if (close > 0) {
        const inner = src.slice(i + 1, close)
        // [text](link)
        if (src[close + 1] === '(') {
          const end = closeBracket(src, close + 1, '(', ')')
          if (end > 0) {
            flush()
            const href = src
              .slice(close + 2, end)
              .trim()
              .replace(/\s+"[^"]*"$/, '')
            out.push({ t: 'link', href, c: parseInline(inner) })
            i = end + 1
            continue
          }
        }
        // name [id/meta]: an item's id
        if (ITEM_REF.test(inner)) {
          flush()
          out.push({ t: 'item', id: inner })
          i = close + 1
          continue
        }
        // [… shown here in the game …]: a picture, a recipe box… in the game
        if (/shown here in the game/.test(inner)) {
          flush()
          out.push(gamePart(inner))
          i = close + 1
          continue
        }
      }
    }
    if (ch === '<') {
      const tag = /^<(\/?)([a-z]+)\b([^<>]*?)\/?>/i.exec(src.slice(i))
      if (tag) {
        const name = (tag[2] ?? '').toLowerCase()
        if (name === 'br' && !tag[1]) {
          flush()
          out.push({ t: 'br' })
          i += tag[0].length
          continue
        }
        if (!tag[1] && PAIRED_TAGS.has(name)) {
          const closeAt = src.toLowerCase().indexOf(`</${name}>`, i + tag[0].length)
          if (closeAt > 0) {
            flush()
            const c = parseInline(src.slice(i + tag[0].length, closeAt))
            const attrs = tag[3] ?? ''
            const attr = (key: string): string | undefined => {
              const m = new RegExp(`\\b${key}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i').exec(attrs)
              return m ? (m[2] ?? m[3]) : undefined
            }
            if (name === 'a') {
              const href = attr('href')
              const title = attr('title')
              out.push(href ? { t: 'link', href, c } : title ? { t: 'abbr', title: decodeEntities(title), c } : { t: 'span', c })
            } else if (name === 'code') out.push({ t: 'code', v: src.slice(i + tag[0].length, closeAt) })
            else out.push({ t: TAG_KIND[name] ?? 'span', c })
            i = closeAt + name.length + 3
            continue
          }
        }
      }
    }
    if (ch === '&') {
      const m = /^&(#?[a-z0-9]+);/i.exec(src.slice(i, i + 10))
      const entity = m?.[1] ?? ''
      if (m && (ENTITIES[entity.toLowerCase()] !== undefined || /^#\d+$/.test(entity))) {
        buf += ENTITIES[entity.toLowerCase()] ?? String.fromCodePoint(Number(entity.slice(1)))
        i += m[0].length
        continue
      }
    }
    buf += ch
    i++
  }
  flush()
  return out
}

function decodeEntities(text: string): string {
  return text.replace(
    /&(#?[a-z0-9]+);/gi,
    (all, name: string) => ENTITIES[name.toLowerCase()] ?? (/^#\d+$/.test(name) ? String.fromCodePoint(Number(name.slice(1))) : all),
  )
}

/** What the game shows here: the brain writes it as an English sentence; this tells which kind it is and names it in the panel's language. Items inside are still recognised. */
function gamePart(inner: string): Inline {
  const forms: [RegExp, string][] = [
    [/^image shown here in the game(?::\s*([\s\S]*))?$/, _('Image')],
    [/^3D scene shown here in the game(?::\s*([\s\S]*))?$/, _('3D scene')],
    [/^graph shown here in the game(?::\s*([\s\S]*))?$/, _('Graph')],
    [/^picture of the block ([\s\S]*?) shown here in the game$/, _('Block appearance')],
    [/^([\s\S]*?) (?:is|are) shown here in the game(?: \(([\s\S]*)\))?$/, _('Recipe')],
  ]
  for (const [re, kind] of forms) {
    const m = re.exec(inner.trim())
    if (!m) continue
    const what = [m[1], m[2]].filter((x) => x?.trim()).join(_('; '))
    return { t: 'game', kind, c: parseInline(what) }
  }
  return { t: 'game', kind: '', c: parseInline(inner) }
}

/** The plain words of some body text (for a search hit's snippet): Markdown marks and item ids dropped, links as their text. */
export function plainText(text: unknown): string {
  const flat = (nodes: Inline[]): string =>
    nodes.map((n) => (n.t === 'text' || n.t === 'code' ? n.v : n.t === 'br' ? ' ' : n.t === 'item' ? '' : 'c' in n ? flat(n.c) : '')).join('')
  return flat(
    parseInline(
      String(text ?? '')
        .replace(/(^|\s)(#{1,6}|>|[-*+]|\d+\.)\s+/g, '$1')
        .replace(/\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/gi, ''),
    ),
  )
    .replace(/\s+/g, ' ')
    .replace(/\s*([，。；：、（）！？])\s*/g, '$1')
    .trim()
}
