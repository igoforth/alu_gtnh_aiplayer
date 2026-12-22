// Local item table: items.jsonl, one item per line (format in docs/PACKDATA.md).
// Gives items their display names (things in the quest book, inventory, chests and recipes all rely on it) and finds
// items by display name, English name, id or ore dictionary name.

import { editDistance } from './fluids.ts'
import { ANY_META } from './recipes.ts'

export interface PackItemInfo {
  id: string
  meta: number
  /** Display name in the pack's language. */
  name: string
  /** English name; may be absent (left out when it is the same as the display name). */
  en?: string
  ores?: string[]
  /**
   * How many variants under the same id + meta are told apart only by attached data (GregTech tools of different
   * materials).
   */
  variants?: number
}

export interface ItemSearchResult {
  /** Closest match first; one page starting at offset. */
  hits: PackItemInfo[]
  /** How many match in total. */
  total: number
}

export class ItemTable {
  private readonly byKey = new Map<string, PackItemInfo>()
  private readonly list: PackItemInfo[] = []
  /**
   * A piece of lower-case text per item (display name, English name, id/meta, ore dictionary names) in which words
   * are looked for when searching.
   */
  private haystacks: string[] | undefined
  private ores: Map<string, PackItemInfo[]> | undefined
  private english: Map<string, PackItemInfo | null> | undefined
  private englishAnyId: Map<string, PackItemInfo | null> | undefined
  private searchKeys: ((query: string, limit: number) => string[] | undefined) | undefined

  constructor(items: Iterable<PackItemInfo>) {
    for (const item of items) {
      const key = `${item.id}/${item.meta}`
      if (this.byKey.has(key)) continue
      this.byKey.set(key, item)
      this.list.push(item)
    }
  }

  /** Attach an optional FTS5 lookup returning matching `<registry>@<meta>` subject keys. */
  setSearchKeys(fn: (query: string, limit: number) => string[] | undefined): void {
    this.searchKeys = fn
  }

  get size(): number {
    return this.byKey.size
  }

  /** All items (in the order of the file). */
  all(): readonly PackItemInfo[] {
    return this.list
  }

  /** Without meta (any variant works), takes the one with meta 0 for the name. */
  get(id: string, meta?: number): PackItemInfo | undefined {
    return this.byKey.get(`${id}/${meta === undefined || meta === ANY_META ? 0 : meta}`)
  }

  /**
   * The English display name given by the server → the entry in the item table: the one under the same id whose
   * English name is exactly that.
   * For blocks in the world (chests, machines) only the id and English name are known, and their meta isn't the
   * item's meta, so they are matched by name.
   * Not accepted (returns undefined) when one English name belongs to several items with different display names;
   * accepted when the display names are the same too (for example when the item table also has an "any meta" entry of
   * the same name).
   */
  byEnglishName(id: string, english: string): PackItemInfo | undefined {
    this.english ??= this.englishIndex((item) => `${item.id}\n${(item.en ?? item.name).toLowerCase()}`)
    return this.english.get(`${id}\n${english.toLowerCase()}`) ?? undefined
  }

  /**
   * For things with only an English display name and not even an id (the body's "pipe attached next to it", "which
   * container it is in"): the one in the whole item table whose English name is exactly that.
   * Not accepted when several items share the English name but have different display names.
   */
  byEnglishNameAlone(english: string): PackItemInfo | undefined {
    this.englishAnyId ??= this.englishIndex((item) => (item.en ?? item.name).toLowerCase())
    return this.englishAnyId.get(english.toLowerCase()) ?? undefined
  }

  private englishIndex(keyOf: (item: PackItemInfo) => string): Map<string, PackItemInfo | null> {
    const index = new Map<string, PackItemInfo | null>()
    for (const item of this.list) {
      const key = keyOf(item)
      const seen = index.get(key)
      if (seen === undefined) index.set(key, item)
      // Same English name but different display names: recorded as null and neither is accepted; an "any meta" entry
      // gives way to one that names its meta
      else if (seen !== null && seen.name !== item.name) index.set(key, null)
      else if (seen !== null && seen.meta === ANY_META) index.set(key, item)
    }
    return index
  }

  /**
   * Whether there is an ore dictionary name starting with this prefix (followed by a capital letter or digit: ingot
   * matches ingotSteel).
   */
  hasOrePrefix(prefix: string): boolean {
    this.withOre('')
    for (const ore of this.ores!.keys()) if (ore.startsWith(prefix) && /[A-Z0-9]/.test(ore.charAt(prefix.length))) return true
    return false
  }

  /** Items registered under this ore dictionary name. */
  withOre(ore: string): readonly PackItemInfo[] {
    if (!this.ores) {
      this.ores = new Map()
      for (const item of this.list) {
        for (const name of item.ores ?? []) {
          const list = this.ores.get(name)
          if (list) list.push(item)
          else this.ores.set(name, [item])
        }
      }
    }
    return this.ores.get(ore) ?? []
  }

  /**
   * Finds items by name. query is split into words at whitespace, and every word has to appear in the display name,
   * English name, id or ore dictionary names (ignoring case).
   * Order: names that are exactly query first, then those starting with it, those containing it, and those matching
   * only by id or ore dictionary name; within each group shorter names come first.
   */
  search(query: string, opts: { limit?: number; offset?: number } = {}): ItemSearchResult {
    const whole = query.trim().toLowerCase()
    const words = whole.split(/\s+/).filter((w) => w.length > 0)
    if (words.length === 0) return { hits: [], total: 0 }
    // Fast FTS5 candidate narrowing for single-term SQLite queries when available.
    let candidateIndices: number[] | undefined
    if (this.searchKeys && words.length === 1) {
      const keys = this.searchKeys(whole, 5000)
      if (keys && keys.length > 0 && keys.length < this.list.length) {
        const seen = new Set<string>()
        for (const k of keys) {
          const hashAt = k.indexOf('#')
          const base = hashAt >= 0 ? k.slice(0, hashAt) : k
          const at = base.lastIndexOf('@')
          seen.add(at > 0 ? `${base.slice(0, at)}/${base.slice(at + 1)}` : base)
        }
        candidateIndices = []
        for (let n = 0; n < this.list.length; n++) {
          const it = this.list[n]!
          if (seen.has(`${it.id}/${it.meta}`)) candidateIndices.push(n)
        }
      }
    }
    this.haystacks ??= this.list.map((i) => `${i.name}\n${i.en ?? ''}\n${i.id}/${i.meta}\n${(i.ores ?? []).join(' ')}`.toLowerCase())
    const found: { item: PackItemInfo; score: number }[] = []
    const checkOne = (n: number): void => {
      const hay = this.haystacks![n]!
      if (!words.every((w) => hay.includes(w))) return
      const item = this.list[n]!
      if (item.meta === ANY_META) return
      const name = item.name.toLowerCase()
      const en = (item.en ?? '').toLowerCase()
      const rank = name === whole || en === whole ? 0 : name.startsWith(whole) || en.startsWith(whole) ? 1 : words.every((w) => name.includes(w) || en.includes(w)) ? 2 : 3
      found.push({ item, score: rank * 1000 + Math.min(999, item.name.length) })
    }
    if (candidateIndices) {
      for (const n of candidateIndices) checkOne(n)
      // FTS only indexes `names`; if nothing matched or query looks like an id/ore, fall back to full scan.
      if (found.length === 0) {
        for (let n = 0; n < this.list.length; n++) checkOne(n)
      }
    } else {
      for (let n = 0; n < this.list.length; n++) checkOne(n)
    }
    found.sort((a, b) => a.score - b.score)
    const offset = Math.max(0, opts.offset ?? 0)
    return { hits: found.slice(offset, offset + Math.max(1, opts.limit ?? 12)).map((f) => f.item), total: found.length }
  }

  /**
   * Items whose name differs from query by only a character or two (for a misremembered or mistyped character),
   * closest first; only one of each name is kept.
   * Used only when a search found nothing at all, so going over the whole table each time doesn't matter.
   */
  closest(query: string, limit = 5): PackItemInfo[] {
    const text = query.trim().toLowerCase()
    if (text.length < 2) return []
    const max = text.length >= 5 ? 2 : 1
    const found: { item: PackItemInfo; d: number }[] = []
    const seen = new Set<string>()
    for (const item of this.list) {
      if (item.meta === ANY_META || seen.has(item.name)) continue
      const d = Math.min(editDistance(text, item.name.toLowerCase(), max), item.en ? editDistance(text, item.en.toLowerCase(), max) : max + 1)
      if (d > max) continue
      seen.add(item.name)
      found.push({ item, d })
    }
    return found
      .sort((a, b) => a.d - b.d || a.item.name.localeCompare(b.item.name))
      .slice(0, limit)
      .map((f) => f.item)
  }
}

/** One line of items.jsonl. Returns undefined when it can't be recognized (no id or name). */
export function parseItem(raw: unknown): PackItemInfo | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || r.id.length === 0 || typeof r.name !== 'string' || r.name.length === 0) return undefined
  const item: PackItemInfo = { id: r.id, meta: typeof r.meta === 'number' ? r.meta : 0, name: r.name }
  if (typeof r.en === 'string' && r.en.length > 0) item.en = r.en
  if (Array.isArray(r.ores)) {
    const ores = r.ores.filter((o): o is string => typeof o === 'string' && o.length > 0)
    if (ores.length > 0) item.ores = ores
  }
  if (typeof r.variants === 'number' && r.variants > 0) item.variants = r.variants
  return item
}
