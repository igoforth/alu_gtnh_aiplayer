// Text preview of a draft: drawn as characters layer by layer (or vertical section by vertical section), with a
// legend. For the model to check its own design.
// A large draft isn't dumped all at once: as many slices as fit the character budget are shown, with a note on which
// ones aren't and how to ask for them.

import { kindKey, materialsOf } from './draft.ts'
import type { Draft, DraftKind } from './draft.ts'

/**
 * The axis to slice along: y gives horizontal layers (seen from above), z and x give vertical sections (elevations).
 */
export type Axis = 'x' | 'y' | 'z'

/** Look only at this range (both ends inclusive); an end that isn't given goes to the edge. */
export interface Box {
  x1?: number
  x2?: number
  y1?: number
  y2?: number
  z1?: number
  z2?: number
}

export interface PreviewOptions {
  along: Axis
  box?: Box
  /** The cells drawn take roughly no more than this many characters. */
  budget: number
  /** Gives blocks their display names (when the item table has them). */
  nameOf?: (kind: DraftKind) => string | undefined
  /**
   * Characters are assigned in this order (kindKey of the blocks, most used first). Without it, by how much this
   * draft uses.
   * When only part of a blueprint on the server was read, pass the material list of the whole: a character then
   * stands for the same block when looking at different parts one after another.
   */
  order?: readonly string[]
}

/** A slice is drawn at most this wide; wider rows are hard to read in alignment. */
export const PREVIEW_MAX_COLUMNS = 128
const SYMBOLS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789#%&*+=@$'
const EMPTY = '.'
const OTHER = '?'

/** The requested range is wrong: the message is for the model. */
export class PreviewError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PreviewError'
  }
}

function range(draft: Draft, box: Box, axis: Axis): [number, number] {
  const max = draft.size[axis] - 1
  const lo = box[`${axis}1`] ?? 0
  const hi = box[`${axis}2`] ?? max
  if (lo > hi) throw new PreviewError(`${axis}1 (${lo}) is above ${axis}2 (${hi})`)
  if (hi < 0 || lo > max) throw new PreviewError(`${axis} ${lo} to ${hi} is outside the draft, which spans ${axis} 0 to ${max}`)
  return [Math.max(0, lo), Math.min(max, hi)]
}

/**
 * Which character stands for each kind of block: assigned from most to least used, and "?" for all the rest once they
 * run out.
 * They are assigned once for the whole draft, so a character always stands for the same block when looking at
 * different layers one after another.
 */
export function symbolsOf(draft: Draft, given?: readonly string[]): string[] {
  const order = given ?? materialsOf(draft).map(kindKey)
  const symbol = new Map(order.map((key, i) => [key, SYMBOLS[i] ?? OTHER]))
  return draft.kinds.map((kind) => symbol.get(kindKey(kind)) ?? OTHER)
}

const VIEWS: Record<Axis, { rows: Axis; columns: Axis; intro: (r: [number, number], c: [number, number]) => string }> = {
  y: {
    rows: 'z',
    columns: 'x',
    intro: (r, c) => `Horizontal layers seen from above, from the bottom layer up. Rows run north to south (z ${r[0]} to ${r[1]}), columns west to east (x ${c[0]} to ${c[1]}).`,
  },
  z: {
    rows: 'y',
    columns: 'x',
    intro: (r, c) => `Upright slices seen from the south, from the northmost slice on. Rows run from the top down (y ${r[1]} to ${r[0]}), columns west to east (x ${c[0]} to ${c[1]}).`,
  },
  x: {
    rows: 'y',
    columns: 'z',
    intro: (r, c) => `Upright slices seen from the west, from the westmost slice on. Rows run from the top down (y ${r[1]} to ${r[0]}), columns north to south (z ${c[0]} to ${c[1]}).`,
  },
}

/** The draft's legend plus slices. */
export function renderPreview(draft: Draft, opts: PreviewOptions): string {
  const box = opts.box ?? {}
  const view = VIEWS[opts.along]
  const slices = range(draft, box, opts.along)
  const rows = range(draft, box, view.rows)
  const columns = range(draft, box, view.columns)
  const notes: string[] = []

  // When one slice doesn't fit, crop it first: columns if too wide, rows if too many
  const asked = { rows: [...rows] as [number, number], columns: [...columns] as [number, number] }
  if (columns[1] - columns[0] + 1 > PREVIEW_MAX_COLUMNS) columns[1] = columns[0] + PREVIEW_MAX_COLUMNS - 1
  const width = columns[1] - columns[0] + 1
  const fit = Math.max(1, Math.floor(opts.budget / (width + 1)))
  // Rows of a vertical section are drawn from top to bottom, so cropping keeps the upper ones
  if (rows[1] - rows[0] + 1 > fit) {
    if (view.rows === 'y') rows[0] = rows[1] - fit + 1
    else rows[1] = rows[0] + fit - 1
  }
  if (columns[1] !== asked.columns[1]) {
    notes.push(`Only ${view.columns} ${columns[0]} to ${columns[1]} is drawn of ${view.columns} ${asked.columns[0]} to ${asked.columns[1]}: give ${view.columns}1 and ${view.columns}2 for the rest.`)
  }
  if (rows[0] !== asked.rows[0] || rows[1] !== asked.rows[1]) {
    notes.push(`Only ${view.rows} ${rows[0]} to ${rows[1]} is drawn of ${view.rows} ${asked.rows[0]} to ${asked.rows[1]}: give ${view.rows}1 and ${view.rows}2 for the rest.`)
  }

  const symbols = symbolsOf(draft, opts.order)
  const used = new Set<number>()
  const { x: sx, z: sz } = draft.size
  const at = (pos: Record<Axis, number>): number => draft.cells[pos.x + (pos.y * sz + pos.z) * sx]!
  const drawSlice = (n: number): string => {
    const lines: string[] = []
    const pos = { x: 0, y: 0, z: 0 }
    pos[opts.along] = n
    const down = view.rows === 'y'
    for (let i = 0; i <= rows[1] - rows[0]; i++) {
      pos[view.rows] = down ? rows[1] - i : rows[0] + i
      let line = ''
      for (let c = columns[0]; c <= columns[1]; c++) {
        pos[view.columns] = c
        const cell = at(pos)
        if (cell !== 0) used.add(cell)
        line += cell === 0 ? EMPTY : symbols[cell - 1]!
      }
      lines.push(line)
    }
    return lines.join('\n')
  }

  // Identical adjacent slices are described together (the layers of a wall are usually exactly alike); show as many
  // groups as fit the budget
  const groups: { from: number; to: number; text: string }[] = []
  let spent = 0
  let next = slices[0]
  for (; next <= slices[1]; next++) {
    const text = drawSlice(next)
    const last = groups[groups.length - 1]
    if (last && last.text === text) {
      last.to = next
      continue
    }
    if (groups.length > 0 && spent + text.length > opts.budget) break
    groups.push({ from: next, to: next, text })
    spent += text.length + 20
  }
  if (next <= slices[1]) {
    notes.push(`Not drawn: ${opts.along} ${next} to ${slices[1]}. Ask again with ${opts.along}1 and ${opts.along}2 to see them.`)
  }

  const legend = [`${EMPTY} empty`]
  let others = 0
  materialsOf(draft).forEach((m) => {
    const index = draft.kinds.findIndex((k) => k.id === m.id && k.meta === m.meta)
    if (!used.has(index + 1)) return
    if (symbols[index] === OTHER) {
      others++
      return
    }
    const name = opts.nameOf?.(m)
    legend.push(`${symbols[index]} ${kindKey(m)}${name ? ` "${name}"` : ''}`)
  })
  if (others > 0) legend.push(`${OTHER} one of ${others} other kinds of block (too many kinds for one letter each)`)

  const out = [`Legend: ${legend.join('; ')}`, view.intro(rows, columns)]
  for (const g of groups) {
    const isEmpty = !/[^.\n]/.test(g.text)
    const label = g.from === g.to ? `${opts.along}=${g.from}` : `${opts.along}=${g.from} to ${opts.along}=${g.to} (${g.to - g.from + 1} alike)`
    out.push(isEmpty ? `${label}: empty` : `${label}:\n${g.text}`)
  }
  out.push(...notes)
  return out.join('\n')
}
