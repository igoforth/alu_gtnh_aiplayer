// Fluid table: a fluid's registry name (molten.steel, used by the body for what is in a tank and by fin / fout in the
// recipe book) ↔ its display name in the pack's language and its English name.
//
// No fluid table is exported separately; it is put together here from two existing sources:
//   - every fluid that appears in the recipe book carries its display name in the pack's language (name in fin /
//     fout);
//   - for every fluid, NEI creates a "fluid display" item in the item table (NotEnoughItems:neiFluidDisplay, with the
//     fluid's runtime number as meta), which has the name in the pack's language and the English one. It isn't
//     something that can be held, just the picture standing for the fluid on recipe screens.
// The two are matched by the display name (in the real Chinese modpack, 1413 of 1419 fluids match). One name can
// belong to several fluids ("熔融钢", molten steel, is both GregTech's molten.steel and Tinkers' steel.molten); all of
// them are listed then, and whoever asks chooses.

import { pushTo } from '../util.ts'
import type { ItemTable } from './items.ts'

/** NEI's "fluid display" item: the picture that stands for a fluid on recipe screens. */
export const FLUID_DISPLAY_ID = 'NotEnoughItems:neiFluidDisplay'

export interface FluidInfo {
  /** Registry name. */
  fluid: string
  /** Display name in the pack's language (from the recipe book). */
  name: string
  en?: string
}

/** Edit distance between two short strings; stops counting beyond max (returns max + 1). */
export function editDistance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const row = [i]
    let best = i
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
      row.push(v)
      if (v < best) best = v
    }
    if (best > max) return max + 1
    prev = row
  }
  return prev[b.length]!
}

/**
 * The things whose name (in either language) differs from query by only a character or two, closest first; `once`
 * keeps only one of each name.
 */
export function closestNamed<T extends { name: string; en?: string }>(things: Iterable<T>, query: string, limit: number, once = false): T[] {
  const text = query.trim().toLowerCase()
  if (text.length < 2) return []
  const max = text.length >= 5 ? 2 : 1
  const found: { thing: T; d: number }[] = []
  const seen = new Set<string>()
  for (const thing of things) {
    if (once && seen.has(thing.name)) continue
    const d = Math.min(...[thing.name, thing.en].map((name) => (name ? editDistance(text, name.toLowerCase(), max) : max + 1)))
    if (d > max) continue
    seen.add(thing.name)
    found.push({ thing, d })
  }
  return found
    .sort((a, b) => a.d - b.d || a.thing.name.localeCompare(b.thing.name))
    .slice(0, limit)
    .map((f) => f.thing)
}

export class FluidTable {
  private readonly byKey = new Map<string, FluidInfo>()
  private readonly byName = new Map<string, FluidInfo[]>()
  /** Meta of a fluid display item → its display name; display name → the metas of those items. */
  private readonly displayName = new Map<number, string>()
  private readonly displayMetas = new Map<string, number[]>()

  /**
   * fluids: fluids that appear in the recipe book (registry name, display name). items: the item table (for the
   * English names of the fluid display items); optional.
   */
  constructor(fluids: Iterable<readonly [string, string]>, items?: ItemTable) {
    const english = new Map<string, string>()
    for (const item of items?.all() ?? []) {
      if (item.id !== FLUID_DISPLAY_ID) continue
      this.displayName.set(item.meta, item.name)
      pushTo(this.displayMetas, item.name, item.meta)
      if (item.en && !english.has(item.name)) english.set(item.name, item.en)
    }
    for (const [fluid, name] of fluids) {
      if (this.byKey.has(fluid)) continue
      const en = english.get(name)
      const info: FluidInfo = { fluid, name, ...(en !== undefined && en !== name ? { en } : {}) }
      this.byKey.set(fluid, info)
      pushTo(this.byName, name.toLowerCase(), info)
    }
  }

  get size(): number {
    return this.byKey.size
  }

  get(fluid: string): FluidInfo | undefined {
    return this.byKey.get(fluid)
  }

  /**
   * Finds fluids by name. query is split into words at whitespace, and every word has to appear in the registry name,
   * the display name or the English name (ignoring case).
   * exact: those whose registry, display or English name is exactly the whole query; partial: the other matches,
   * shorter names first.
   */
  search(query: string): { exact: FluidInfo[]; partial: FluidInfo[] } {
    const whole = query.trim().toLowerCase()
    const words = whole.split(/\s+/).filter((w) => w.length > 0)
    const exact: FluidInfo[] = []
    const partial: FluidInfo[] = []
    if (words.length === 0) return { exact, partial }
    for (const info of this.byKey.values()) {
      const key = info.fluid.toLowerCase()
      const name = info.name.toLowerCase()
      const en = (info.en ?? '').toLowerCase()
      if (key === whole || name === whole || en === whole) exact.push(info)
      else if (words.every((w) => key.includes(w) || name.includes(w) || en.includes(w))) partial.push(info)
    }
    partial.sort((a, b) => a.name.length - b.name.length || a.fluid.localeCompare(b.fluid))
    return { exact, partial }
  }

  /** Fluids whose name differs from query by only a character or two (for a misremembered character), closest first. */
  closest(query: string, limit = 5): FluidInfo[] {
    return closestNamed(this.byKey.values(), query, limit)
  }

  /**
   * Whether this item is an NEI fluid display item, and if so which fluid it stands for (several when they share a
   * name; empty when none matches).
   */
  ofDisplayItem(id: string, meta: number): FluidInfo[] | undefined {
    if (id !== FLUID_DISPLAY_ID) return undefined
    const name = this.displayName.get(meta)
    return name === undefined ? [] : (this.byName.get(name.toLowerCase()) ?? [])
  }

  /**
   * The fluid display items that stand for this fluid (non-GregTech recipe pages draw fluids as items, so recipe
   * lookups have to include them).
   */
  displayItems(fluid: string): { id: string; meta: number }[] {
    const info = this.byKey.get(fluid)
    if (!info) return []
    return (this.displayMetas.get(info.name) ?? []).map((meta) => ({ id: FLUID_DISPLAY_ID, meta }))
  }
}
