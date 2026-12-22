// Item tooltips (tooltips.jsonl, format in the "Item tooltips" section of docs/PACKDATA.md): the lines players see
// when hovering over an item in their inventory.
// One line per item that has a tooltip: {id, meta, tip: […], shift?: […], ctrl?: […]}. tip is with no key held; shift
// and ctrl are other versions that **replace** it while that key is held, not appended after it. They are three
// separate screens and are given to the model separately.
//
// When read in, a few lines that are only interface hints and not information about the item are removed (see
// UI_ONLY_LINES); items with all three screens empty afterwards count as having no tooltip.
// It goes by id + meta, so it can be used even when it isn't from the same export as the item table.

import fs from 'node:fs'
import path from 'node:path'

export interface ItemTooltip {
  /** The lines below the name with no key held. May be empty (there is text only while a key is held). */
  tip: string[]
  /** The version that replaces it while Shift is held; absent when it is the same as tip. */
  shift?: string[]
  /** The version that replaces it while Ctrl is held. */
  ctrl?: string[]
}

/**
 * Lines that are only interface hints and aren't given to the model (the whole line is exactly this):
 * - "Hold [G] to open the guide" (长按 [G] 打开指南): this item has a page in the in-game guide. find_item and others add
 *   their own line saying "the guide has this page", and this one is a key hint for people;
 * - the two lines of Spice of Life: they are addressed to the new account used for the export, which hasn't eaten
 *   anything yet (after eating, this says how many times the food was eaten), and are the same for every food;
 * - the two lines of Ztones: key hints about holding Alt/Ctrl and scrolling to switch the block's style.
 */
export const UI_ONLY_LINES: ReadonlySet<string> = new Set(['长按 [G] 打开指南', '食物恢复的饥饿值递减开始在', '食用任何食物超过 10次 之后', 'Alt/Ctrl+Scroll to', 'Cycle Between Blocks'])

/**
 * The lines of one screen: those that are only interface hints are removed, along with blank lines left over at the
 * start and end and runs of blank lines.
 */
function cleanLines(raw: unknown): string[] {
  if (!Array.isArray(raw)) return []
  const out: string[] = []
  for (const line of raw) {
    if (typeof line !== 'string' || UI_ONLY_LINES.has(line.trim())) continue
    if (line.trim().length === 0 && (out.length === 0 || out[out.length - 1]!.trim().length === 0)) continue
    out.push(line)
  }
  while (out.length > 0 && out[out.length - 1]!.trim().length === 0) out.pop()
  return out
}

const sameLines = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((line, n) => line === b[n])

export interface TooltipHit {
  id: string
  meta: number
  /**
   * Which screen the matching line is on, and that line (the one with the first word when the words aren't on the
   * same line).
   */
  screen: 'tip' | 'shift' | 'ctrl'
  line: string
}

export class TooltipTable {
  private readonly byKey = new Map<string, ItemTooltip>()
  /** The order in the file (the same as the item table's). */
  private readonly order: { id: string; meta: number }[] = []
  private haystacks: string[] | undefined

  constructor(rows: Iterable<{ id: string; meta: number; tip?: unknown; shift?: unknown; ctrl?: unknown }>) {
    for (const row of rows) {
      const tip = cleanLines(row.tip)
      const shift = cleanLines(row.shift)
      const ctrl = cleanLines(row.ctrl)
      // A version that equals the one without keys once interface hints are removed doesn't count as another version
      const tooltip: ItemTooltip = { tip, ...(shift.length > 0 && !sameLines(shift, tip) ? { shift } : {}), ...(ctrl.length > 0 && !sameLines(ctrl, tip) ? { ctrl } : {}) }
      if (tip.length === 0 && !tooltip.shift && !tooltip.ctrl) continue
      const key = `${row.id}/${row.meta}`
      if (this.byKey.has(key)) continue
      this.byKey.set(key, tooltip)
      this.order.push({ id: row.id, meta: row.meta })
    }
  }

  /**
   * Reads tooltips.jsonl. Returns undefined when the file is missing. rows is the number of recognizable lines in the
   * file (items with a tooltip before interface hints are removed).
   */
  static load(dir: string): { table: TooltipTable; rows: number; bad: number } | undefined {
    let content: string
    try {
      content = fs.readFileSync(path.join(dir, 'tooltips.jsonl'), 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
    const rows: { id: string; meta: number; tip?: unknown; shift?: unknown; ctrl?: unknown }[] = []
    let bad = 0
    for (const line of content.split('\n')) {
      if (line.trim().length === 0) continue
      try {
        const raw = JSON.parse(line) as Record<string, unknown>
        if (typeof raw.id === 'string' && typeof raw.meta === 'number') rows.push(raw as { id: string; meta: number })
        else bad++
      } catch {
        bad++
      }
    }
    return { table: new TooltipTable(rows), rows: rows.length, bad }
  }

  /** Number of items with a tooltip (after removing lines that are only interface hints). */
  get size(): number {
    return this.byKey.size
  }

  /** How many of them have another version for Shift and for Ctrl. */
  counts(): { shift: number; ctrl: number } {
    let shift = 0
    let ctrl = 0
    for (const t of this.byKey.values()) {
      if (t.shift) shift++
      if (t.ctrl) ctrl++
    }
    return { shift, ctrl }
  }

  get(id: string, meta: number): ItemTooltip | undefined {
    return this.byKey.get(`${id}/${meta}`)
  }

  /**
   * Finds items by words in their tooltips: every word has to appear in the item's tooltip (all three screens
   * together, ignoring case). In the order of the file (the same as the item table's).
   * Item names aren't considered: ItemTable.search finds by name.
   */
  search(query: string): TooltipHit[] {
    const words = query
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 0)
    if (words.length === 0) return []
    this.haystacks ??= this.order.map((o) => {
      const t = this.byKey.get(`${o.id}/${o.meta}`)!
      return [...t.tip, ...(t.shift ?? []), ...(t.ctrl ?? [])].join('\n').toLowerCase()
    })
    const hits: TooltipHit[] = []
    for (let n = 0; n < this.order.length; n++) {
      const hay = this.haystacks[n]!
      if (!words.every((w) => hay.includes(w))) continue
      const o = this.order[n]!
      const t = this.byKey.get(`${o.id}/${o.meta}`)!
      // Gives the matching line: looked for first in the version without keys, then Shift, then Ctrl
      let found: Pick<TooltipHit, 'screen' | 'line'> | undefined
      for (const [screen, lines] of [['tip', t.tip], ['shift', t.shift ?? []], ['ctrl', t.ctrl ?? []]] as const) {
        const line = lines.find((l) => l.toLowerCase().includes(words[0]!))
        if (line !== undefined) {
          found = { screen, line }
          break
        }
      }
      hits.push({ id: o.id, meta: o.meta, ...(found ?? { screen: 'tip' as const, line: '' }) })
    }
    return hits
  }
}
