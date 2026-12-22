// Rough pictures: draws a box (grid.ts) as a PNG by block colors. There are four ways to look at it:
//   iso    an isometric view from diagonally above (standing at one of the four corners), drawing the top and two
//   sides of every exposed block with different brightness for the three faces;
//   top    from straight above, drawing the topmost block of each column, brighter the higher it is;
//   side   level from one side (an elevation), drawing the nearest block at each position, darker the farther away it
//   is;
//   layer  a single layer, seen from above.
// The picture includes a caption and a legend. It is a schematic drawn in colors, not what the game looks like: there
// are no textures, and blocks that aren't full are just drawn smaller.

import { cropGrid, countKinds } from './grid.ts'
import type { VoxelGrid } from './grid.ts'
import { MARKER_PREFIX, UNLOADED_ID, isAir, kindKey } from './looks.ts'
import type { BlockKind, BlockLook, BlockLooks } from './looks.ts'
import { encodePng } from './png.ts'
import { BLACK, GLYPH_ADVANCE, Raster, mix, shade, textWidth } from './raster.ts'
import type { RGB } from './raster.ts'

export const CORNERS = ['southeast', 'southwest', 'northwest', 'northeast'] as const
/**
 * Which corner one stands at in the isometric view. Standing at the southeast corner means looking northwest, seeing
 * the south and east faces.
 */
export type Corner = (typeof CORNERS)[number]
export const SIDES = ['south', 'west', 'north', 'east'] as const
/** Which side one stands on in the elevation. Standing on the south side means looking north, seeing the south face. */
export type Side = (typeof SIDES)[number]

export type ViewSpec = { view: 'iso'; from: Corner } | { view: 'top' } | { view: 'side'; from: Side } | { view: 'layer'; layer: number }

export interface RenderOptions {
  /**
   * The longest side of the whole picture is at most this many pixels (1024 by default). With a large range each
   * block is drawn smaller.
   */
  maxSize?: number
  /** Only the picture itself, without caption, coordinates and legend (used for small thumbnails on the panel). */
  plain?: boolean
  /** First line of the caption: what is drawn. ASCII only. */
  title?: string
}

export interface LegendEntry {
  kind: BlockKind
  /** How many positions in the range drawn. */
  count: number
  look: BlockLook
}

export interface Picture {
  png: Buffer
  width: number
  height: number
  /** How many pixels a block is drawn with (half the width of the rhombus in the isometric view). */
  cell: number
  /** The blocks in the range drawn, most numerous first. */
  legend: LegendEntry[]
}

export const PICTURE_MAX_SIZE = 1024
/**
 * Brightness of the three faces in the isometric view: the top in its original color, the left face a little darker,
 * the right one darkest. This is what makes the shape readable.
 */
export const ISO_SHADE = { top: 1, left: 0.8, right: 0.62 } as const
/**
 * How dark the farthest things in an elevation get relative to the original; how dark the lowest places in a top view
 * get.
 */
export const DEPTH_SHADE = { side: 0.58, top: 0.8 } as const
const BACKGROUND: RGB = [238, 242, 247]
const INK: RGB = [28, 32, 40]
const FAINT: RGB = [110, 118, 130]
const PAD = 10
const TEXT_SCALE = 2
const CHAR = GLYPH_ADVANCE * TEXT_SCALE
const LINE = 20
/** The legend on the picture lists at most this many kinds; the rest are summed up in one sentence. */
const LEGEND_SHOWN = 12
const LEGEND_NAME_CHARS = 20
const LEGEND_COLUMN = (LEGEND_NAME_CHARS + 9) * CHAR + 22
/**
 * Minimum width of a picture with a caption: room for two columns of legend, and so that the caption doesn't have
 * just a few words per line.
 */
const MIN_WIDTH = 2 * LEGEND_COLUMN + 2 * PAD
const CELL_MAX = 32

/** The blocks in the range drawn and their counts, most numerous first; air doesn't count. */
export function legendOf(grid: VoxelGrid, looks: BlockLooks): LegendEntry[] {
  const counts = countKinds(grid)
  const out: LegendEntry[] = []
  grid.kinds.forEach((kind, i) => {
    if (i === 0 || counts[i] === 0 || isAir(kind)) return
    out.push({ kind, count: counts[i]!, look: looks.of(kind) })
  })
  // Position markers come first (the legend on the picture only has room for the first dozen or so, and markers must
  // not be pushed out)
  return out.sort((a, b) => Number(b.look.marker === true) - Number(a.look.marker === true) || b.count - a.count || kindKey(a.kind).localeCompare(kindKey(b.kind)))
}

/**
 * Name in the legend: ASCII only (the picture's font can only draw ASCII), with "minecraft:" left out for vanilla
 * blocks and the middle of overlong names cut.
 */
export function legendLabel(entry: LegendEntry): string {
  const { kind, look } = entry
  if (kind.id === UNLOADED_ID) return 'not loaded'
  if (kind.id.startsWith(MARKER_PREFIX)) return kind.meta === 0 ? `YOU (${kind.id.slice(1)})` : `player ${kind.id.slice(1)}`
  let name = kindKey(kind).replace(/^minecraft:/, '')
  if (name.length > LEGEND_NAME_CHARS) name = `${name.slice(0, 9)}..${name.slice(-(LEGEND_NAME_CHARS - 11))}`
  return `${name}${look.source === 'hash' ? ' ?' : look.source === 'guess' ? ' ~' : ''}`
}

interface Prepared {
  looks: BlockLook[]
  /** Opaque full blocks: they hide everything behind them. */
  solid: Uint8Array
}

function prepare(grid: VoxelGrid, looks: BlockLooks): Prepared {
  const all = grid.kinds.map((k) => looks.of(k))
  const solid = new Uint8Array(grid.kinds.length)
  grid.kinds.forEach((kind, i) => {
    if (i !== 0 && !isAir(kind) && all[i]!.shape === 'full' && all[i]!.alpha >= 1) solid[i] = 1
  })
  return { looks: all, solid }
}

// ── Isometric view ──

/**
 * Picture coordinates (i, k) → box coordinates (x, z). i goes down to the right, k down to the left; the corner
 * nearest the camera is the one where both are largest.
 */
function isoAxes(grid: VoxelGrid, from: Corner): { vx: number; vz: number; x: (i: number, k: number) => number; z: (i: number, k: number) => number; left: Side; right: Side } {
  const { x: sx, z: sz } = grid.size
  switch (from) {
    case 'southeast':
      return { vx: sx, vz: sz, x: (i) => i, z: (_i, k) => k, left: 'south', right: 'east' }
    case 'southwest':
      return { vx: sz, vz: sx, x: (_i, k) => sx - 1 - k, z: (i) => i, left: 'west', right: 'south' }
    case 'northwest':
      return { vx: sx, vz: sz, x: (i) => sx - 1 - i, z: (_i, k) => sz - 1 - k, left: 'north', right: 'west' }
    case 'northeast':
      return { vx: sz, vz: sx, x: (_i, k) => k, z: (i) => sz - 1 - i, left: 'east', right: 'north' }
  }
}

/**
 * The space a block that isn't full takes within a position: how far it is inset on each side along x and z, and how
 * high it rises from the ground (all as fractions of a block).
 */
function boxOf(shape: BlockLook['shape'], u: number): { inset: number; height: number } {
  switch (shape) {
    case 'full':
      return { inset: 0, height: 1 }
    case 'slab':
      return { inset: 0, height: 0.5 }
    case 'small':
      return { inset: 0.25, height: 0.5 }
    case 'flat':
      return { inset: 0, height: Math.max(0.125, 1 / u) }
    case 'post':
      return { inset: 0.3, height: 1 }
  }
}

/**
 * How much is empty at the top of the isometric view (in units of one block): the upper back corner of the box often
 * has nothing, and that part isn't drawn to save space.
 * Returns 0 for a completely empty box.
 */
function isoHeadroom(grid: VoxelGrid, from: Corner): number {
  const axes = isoAxes(grid, from)
  const { x: sx, y: sy, z: sz } = grid.size
  let top = Infinity
  for (let k = 0; k < axes.vz; k++) {
    for (let i = 0; i < axes.vx; i++) {
      // The highest block in this column decides how far up the column reaches
      for (let y = sy - 1; y >= 0; y--) {
        if (grid.cells[(y * sz + axes.z(i, k)) * sx + axes.x(i, k)] === 0) continue
        top = Math.min(top, sy + (i + k) / 2 - (y + 1))
        break
      }
    }
  }
  return Number.isFinite(top) ? Math.max(0, Math.floor(top)) : 0
}

function isoSize(grid: VoxelGrid, from: Corner, u: number, headroom: number): { width: number; height: number } {
  const { vx, vz } = isoAxes(grid, from)
  return { width: (vx + vz) * u, height: Math.ceil(((vx + vz) * u) / 2 + (grid.size.y - headroom) * u) }
}

function drawIso(grid: VoxelGrid, p: Prepared, from: Corner, u: number, headroom: number): Raster {
  const axes = isoAxes(grid, from)
  const { vx, vz } = axes
  const { x: sx, y: sy, z: sz } = grid.size
  const { width, height } = isoSize(grid, from, u, headroom)
  const out = new Raster(width, height, BACKGROUND)
  const cells = grid.cells
  const at = (i: number, y: number, k: number): number => {
    if (i < 0 || i >= vx || y < 0 || y >= sy || k < 0 || k >= vz) return 0
    return cells[(y * sz + axes.z(i, k)) * sx + axes.x(i, k)]!
  }
  const ox = vz * u
  const oy = (sy - headroom) * u
  // Where the point (i, y, k) of the box lands on the picture
  const px = (i: number, k: number): number => ox + (i - k) * u
  const py = (i: number, y: number, k: number): number => oy + ((i + k) * u) / 2 - y * u
  const outline = u >= 10
  const face = (points: number[], color: RGB, alpha: number): void => {
    out.fillPolygon(points, color, alpha)
    if (!outline) return
    const edge = shade(color, 0.8)
    for (let n = 0; n < points.length; n += 2) {
      const m = (n + 2) % points.length
      out.line(points[n]!, points[n + 1]!, points[m]!, points[m + 1]!, edge, alpha * 0.7)
    }
  }
  /**
   * Whether to draw this face: only when the other side is empty, isn't a full block, or is a different see-through
   * block.
   */
  const shows = (self: number, other: number): boolean => {
    if (other === 0) return true
    if (p.solid[other]) return false
    return !(other === self && p.looks[self]!.shape === 'full')
  }

  // Far ones first, near ones after
  for (let k = 0; k < vz; k++) {
    for (let i = 0; i < vx; i++) {
      for (let y = 0; y < sy; y++) {
        const cell = at(i, y, k)
        if (cell === 0) continue
        const look = p.looks[cell]!
        const full = look.shape === 'full'
        const top = !full || shows(cell, at(i, y + 1, k))
        const left = !full || shows(cell, at(i, y, k + 1))
        const right = !full || shows(cell, at(i + 1, y, k))
        if (!top && !left && !right) continue
        const { inset, height: h } = boxOf(look.shape, u)
        const i0 = i + inset
        const i1 = i + 1 - inset
        const k0 = k + inset
        const k1 = k + 1 - inset
        const y1 = y + h
        if (top) face([px(i0, k0), py(i0, y1, k0), px(i1, k0), py(i1, y1, k0), px(i1, k1), py(i1, y1, k1), px(i0, k1), py(i0, y1, k1)], shade(look.top, ISO_SHADE.top), look.alpha)
        if (left) face([px(i0, k1), py(i0, y1, k1), px(i1, k1), py(i1, y1, k1), px(i1, k1), py(i1, y, k1), px(i0, k1), py(i0, y, k1)], shade(look.side, ISO_SHADE.left), look.alpha)
        if (right) face([px(i1, k1), py(i1, y1, k1), px(i1, k0), py(i1, y1, k0), px(i1, k0), py(i1, y, k0), px(i1, k1), py(i1, y, k1)], shade(look.side, ISO_SHADE.right), look.alpha)
      }
    }
  }
  return out
}

// ── Seen straight on: top view and elevation ──

/** The two axes of a flat picture: column column, row row, depth layer inward → index in the box. */
interface FlatAxes {
  columns: number
  rows: number
  depths: number
  index: (column: number, row: number, depth: number) => number
  /** World coordinates along the horizontal and vertical axes (for the tick labels). */
  across: { axis: 'x' | 'z'; value: (column: number) => number }
  down: { axis: 'y' | 'z'; value: (row: number) => number }
  /**
   * Whether it is seen from above (decides how blocks that aren't full are shrunk and how brightness is worked out).
   */
  fromAbove: boolean
}

function topAxes(grid: VoxelGrid): FlatAxes {
  const { x: sx, y: sy, z: sz } = grid.size
  return {
    columns: sx,
    rows: sz,
    depths: sy,
    index: (c, r, d) => ((sy - 1 - d) * sz + r) * sx + c,
    across: { axis: 'x', value: (c) => grid.origin.x + c },
    down: { axis: 'z', value: (r) => grid.origin.z + r },
    fromAbove: true,
  }
}

function sideAxes(grid: VoxelGrid, from: Side): FlatAxes {
  const { x: sx, y: sy, z: sz } = grid.size
  const down = { axis: 'y' as const, value: (r: number) => grid.origin.y + sy - 1 - r }
  const cell = (x: number, r: number, z: number): number => ((sy - 1 - r) * sz + z) * sx + x
  switch (from) {
    case 'south': // looking north: east is on the right
      return { columns: sx, rows: sy, depths: sz, index: (c, r, d) => cell(c, r, sz - 1 - d), across: { axis: 'x', value: (c) => grid.origin.x + c }, down, fromAbove: false }
    case 'north': // looking south: west is on the right
      return { columns: sx, rows: sy, depths: sz, index: (c, r, d) => cell(sx - 1 - c, r, d), across: { axis: 'x', value: (c) => grid.origin.x + sx - 1 - c }, down, fromAbove: false }
    case 'east': // looking west: north is on the right
      return { columns: sz, rows: sy, depths: sx, index: (c, r, d) => cell(sx - 1 - d, r, sz - 1 - c), across: { axis: 'z', value: (c) => grid.origin.z + sz - 1 - c }, down, fromAbove: false }
    case 'west': // looking east: south is on the right
      return { columns: sz, rows: sy, depths: sx, index: (c, r, d) => cell(d, r, c), across: { axis: 'z', value: (c) => grid.origin.z + c }, down, fromAbove: false }
  }
}

/**
 * At most this many layers are stacked along one line of sight (see-through blocks and those that aren't full are
 * stacked up to the first opaque full block).
 */
const RAY_LAYERS = 6

function drawFlat(grid: VoxelGrid, p: Prepared, axes: FlatAxes, c: number, gridLines: boolean): Raster {
  const { columns, rows, depths } = axes
  const out = new Raster(columns * c, rows * c, BACKGROUND)
  const cells = grid.cells

  // How deep the first thing "filling a whole position" is along each line of sight (-1: empty all the way):
  // brightness is worked out from it
  const surface = new Int16Array(columns * rows).fill(-1)
  let near = Infinity
  let far = -Infinity
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < columns; col++) {
      for (let d = 0; d < depths; d++) {
        const cell = cells[axes.index(col, r, d)]!
        if (cell === 0) continue
        const shape = p.looks[cell]!.shape
        if (shape === 'small' || shape === 'post') continue
        surface[r * columns + col] = d
        near = Math.min(near, d)
        far = Math.max(far, d)
        break
      }
    }
  }
  const span = far - near
  /**
   * Brightness: in a top view, high places are bright and low ones dark, and a place whose northern neighbor is
   * higher is darker still (like a shadow); in an elevation, far things are dark
   */
  const light = (col: number, r: number, d: number): number => {
    const t = span > 0 ? (d - near) / span : 0
    if (!axes.fromAbove) return 1 - (1 - DEPTH_SHADE.side) * t
    let f = 1 - (1 - DEPTH_SHADE.top) * t
    const mine = surface[r * columns + col]!
    const north = r > 0 ? surface[(r - 1) * columns + col]! : -1
    if (mine >= 0 && north >= 0) f *= north < mine ? 0.86 : north > mine ? 1.07 : 1
    return f
  }

  const stack: number[] = []
  for (let r = 0; r < rows; r++) {
    for (let col = 0; col < columns; col++) {
      stack.length = 0
      for (let d = 0; d < depths && stack.length < RAY_LAYERS * 2; d++) {
        const cell = cells[axes.index(col, r, d)]!
        if (cell === 0) continue
        // Several positions of the same see-through block in a row (a pool of water) count as one layer, otherwise it
        // gets deeper and deeper
        if (stack.length > 0 && stack[stack.length - 2] === cell && !p.solid[cell]) continue
        stack.push(cell, d)
        if (p.solid[cell]) break
      }
      // Draw from the inside out
      for (let n = stack.length - 2; n >= 0; n -= 2) {
        const look = p.looks[stack[n]!]!
        const color = shade(axes.fromAbove ? look.top : look.side, light(col, r, stack[n + 1]!))
        let x = col * c
        let y = r * c
        let w = c
        let h = c
        // In a top view a position marker fills the whole position, since otherwise it is too small to see
        const narrow = look.marker && axes.fromAbove ? 0 : look.shape === 'post' ? 0.3 : look.shape === 'small' ? 0.25 : 0
        if (narrow > 0) {
          const inset = Math.min(Math.floor((c - 1) / 2), Math.round(c * narrow))
          x += inset
          w -= inset * 2
          if (axes.fromAbove) {
            y += inset
            h -= inset * 2
          }
        }
        if (!axes.fromAbove) {
          // In an elevation low things sit at the bottom of the position
          const tall = look.shape === 'slab' || look.shape === 'small' ? Math.max(1, Math.round(c / 2)) : look.shape === 'flat' ? Math.max(1, Math.round(c / 8)) : c
          y += c - tall
          h = tall
        }
        out.fillRect(x, y, w, h, color, look.alpha)
      }
    }
  }
  if (gridLines && c >= 6) {
    for (let col = 0; col <= columns; col++) out.fillRect(Math.min(col * c, columns * c - 1), 0, 1, rows * c, BLACK, 0.13)
    for (let r = 0; r <= rows; r++) out.fillRect(0, Math.min(r * c, rows * c - 1), columns * c, 1, BLACK, 0.13)
  }
  return out
}

// ── Putting the picture together: caption, coordinates, legend ──

function wrap(text: string, maxChars: number): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of text.split(' ')) {
    if (line.length > 0 && line.length + 1 + word.length > maxChars) {
      lines.push(line)
      line = word
    } else {
      line = line.length > 0 ? `${line} ${word}` : word
    }
  }
  if (line.length > 0) lines.push(line)
  return lines
}

/** How many blocks apart the ticks are: labels don't crowd each other, and it is a round number. */
function tickStep(cell: number, needPx: number): number {
  const raw = Math.ceil(needPx / cell)
  return [1, 2, 5, 10, 20, 50, 100].find((n) => n >= raw) ?? 100
}

const SIDE_NAME: Record<Side, string> = { south: 'SOUTH', west: 'WEST', north: 'NORTH', east: 'EAST' }
const TICK_LEFT = 6 * CHAR
const TICK_TOP = LINE + 6

interface Plan {
  width: number
  height: number
  caption: string[]
  legendColumns: number
  legendRows: number
  drawing: { x: number; y: number; width: number; height: number }
}

/**
 * Draws a box as a PNG. The box must have at least one position (all air is fine, and gives an empty picture).
 * The size of each block is decided here: as large as fits in maxSize, at most 32 pixels.
 */
export function renderView(grid: VoxelGrid, looks: BlockLooks, spec: ViewSpec, opts: RenderOptions = {}): Picture {
  const maxSize = Math.max(64, Math.min(4096, opts.maxSize ?? PICTURE_MAX_SIZE))
  const shown = spec.view === 'layer' ? cropGrid(grid, { y1: spec.layer, y2: spec.layer }) : grid
  const legend = legendOf(shown, looks)
  const flat = spec.view === 'iso' ? undefined : spec.view === 'side' ? sideAxes(shown, spec.from) : topAxes(shown)
  const headroom = spec.view === 'iso' ? isoHeadroom(shown, spec.from) : 0
  const drawingSize = (cell: number): { width: number; height: number } => (spec.view === 'iso' ? isoSize(shown, spec.from, cell, headroom) : { width: flat!.columns * cell, height: flat!.rows * cell })
  const draw = (cell: number): Raster => (spec.view === 'iso' ? drawIso(shown, prepare(shown, looks), spec.from, cell, headroom) : drawFlat(shown, prepare(shown, looks), flat!, cell, spec.view === 'layer' || cell >= 12))
  // In the isometric view the block size is even, so that half the height of the rhombus is an integer
  const cellSizes: number[] = []
  for (let cell = CELL_MAX; cell >= 1; cell -= spec.view === 'iso' && cell > 2 ? 2 : 1) cellSizes.push(cell)

  if (opts.plain) {
    const cell = cellSizes.find((c) => drawingSize(c).width <= maxSize && drawingSize(c).height <= maxSize) ?? 1
    const picture = draw(cell)
    return { png: encodePng(picture), width: picture.width, height: picture.height, cell, legend }
  }

  const unknown = legend.some((e) => e.look.source === 'hash')
  const guessed = legend.some((e) => e.look.source === 'guess')
  const legendCount = Math.min(legend.length, LEGEND_SHOWN) + (legend.length > LEGEND_SHOWN ? 1 : 0)
  const o = shown.origin
  const s = shown.size
  const where = `x ${o.x}..${o.x + s.x - 1}, y ${o.y}..${o.y + s.y - 1}, z ${o.z}..${o.z + s.z - 1}`
  const isoAx = spec.view === 'iso' ? isoAxes(shown, spec.from) : undefined
  const describe = (): string => {
    switch (spec.view) {
      case 'iso':
        return `Seen from above the ${spec.from} corner (nearest corner: x=${spec.from.endsWith('east') ? o.x + s.x - 1 : o.x}, z=${spec.from.startsWith('south') ? o.z + s.z - 1 : o.z}): faces on the left look ${isoAx!.left}, faces on the right look ${isoAx!.right}.`
      case 'top':
        return 'Seen from straight above: north is up, east is right. Higher ground is brighter. Numbers: x along the top, z down the left.'
      case 'layer':
        return `The single layer y=${o.y} seen from above: north is up, east is right. Numbers: x along the top, z down the left.`
      case 'side':
        return `Seen from the ${spec.from}, looking ${SIDE_NAME[SIDES[(SIDES.indexOf(spec.from) + 2) % 4]!].toLowerCase()}: what is farther away is darker. Numbers: ${flat!.across.axis} along the top, y down the left.`
    }
  }
  const plan = (cell: number): Plan => {
    const d = drawingSize(cell)
    const left = flat ? TICK_LEFT : 0
    const width = Math.min(Math.max(MIN_WIDTH, d.width + left + 2 * PAD), Math.max(maxSize, MIN_WIDTH))
    const chars = Math.floor((width - 2 * PAD) / CHAR)
    const caption = [
      ...(opts.title ? wrap(opts.title, chars) : []),
      ...wrap(`${where}. 1 block = ${cell} px.`, chars),
      ...wrap(describe(), chars),
      ...(unknown || guessed ? wrap(`${unknown ? '"?" = not in the colour table: its colour is made up to tell it apart. ' : ''}${guessed ? '"~" = colour guessed from the name.' : ''}`.trim(), chars) : []),
    ]
    const legendColumns = Math.max(1, Math.floor((width - 2 * PAD) / LEGEND_COLUMN))
    const legendRows = Math.ceil(legendCount / legendColumns)
    const top = PAD + caption.length * LINE + 6 + (flat ? TICK_TOP : 0)
    const below = spec.view === 'iso' ? LINE + 4 : 0
    return {
      width,
      height: top + d.height + below + (legendRows > 0 ? 8 + legendRows * LINE : 0) + PAD,
      caption,
      legendColumns,
      legendRows,
      drawing: { x: PAD + left + Math.max(0, Math.floor((width - 2 * PAD - left - d.width) / 2)), y: top, width: d.width, height: d.height },
    }
  }
  const fits = (cell: number): boolean => {
    const pl = plan(cell)
    return pl.drawing.width + (flat ? TICK_LEFT : 0) + 2 * PAD <= maxSize && pl.height <= maxSize
  }
  const cell = cellSizes.find(fits) ?? 1
  const layout = plan(cell)
  const out = new Raster(layout.width, layout.height, BACKGROUND)
  layout.caption.forEach((line, n) => out.text(PAD, PAD + n * LINE, line, n < (opts.title ? 1 : 0) ? INK : FAINT, TEXT_SCALE))
  const area = layout.drawing
  out.blit(draw(cell), area.x, area.y)

  if (flat) {
    // Coordinate ticks: the horizontal axis is labeled at the top, the vertical one at the left
    const acrossStep = tickStep(cell, 7 * CHAR)
    for (let col = 0; col < flat.columns; col++) {
      const value = flat.across.value(col)
      if (((value % acrossStep) + acrossStep) % acrossStep !== 0) continue
      const label = String(value)
      const center = area.x + col * cell + cell / 2
      const x = Math.round(center - textWidth(label, TEXT_SCALE) / 2)
      if (x < PAD || x + textWidth(label, TEXT_SCALE) > layout.width - 2) continue
      out.text(x, area.y - TICK_TOP, label, INK, TEXT_SCALE)
      out.fillRect(Math.round(center), area.y - 5, 1, 5, INK)
    }
    const downStep = tickStep(cell, LINE)
    for (let r = 0; r < flat.rows; r++) {
      const value = flat.down.value(r)
      if (((value % downStep) + downStep) % downStep !== 0) continue
      const label = String(value)
      const center = area.y + r * cell + cell / 2
      out.text(area.x - 8 - textWidth(label, TEXT_SCALE), Math.round(center - 8), label, INK, TEXT_SCALE)
      out.fillRect(area.x - 5, Math.round(center), 5, 1, INK)
    }
    out.strokeRect(area.x - 1, area.y - 1, area.width + 2, area.height + 2, FAINT)
  } else {
    // Isometric view: below the two bottom edges nearest the camera, write which way those two faces look
    const y = area.y + area.height + 4
    const leftName = SIDE_NAME[isoAx!.left]
    const rightName = SIDE_NAME[isoAx!.right]
    const split = area.x + isoAx!.vx * cell
    const centered = (name: string, middle: number): number => Math.max(PAD, Math.min(layout.width - PAD - textWidth(name, TEXT_SCALE), Math.round(middle - textWidth(name, TEXT_SCALE) / 2)))
    // When the two names are too close together (something very narrow), move them apart to the sides
    const gap = Math.max(0, (textWidth(leftName, TEXT_SCALE) + textWidth(rightName, TEXT_SCALE)) / 2 + CHAR - area.width / 2)
    out.text(centered(leftName, (area.x + split) / 2 - gap / 2), y, leftName, INK, TEXT_SCALE)
    out.text(centered(rightName, (split + area.x + area.width) / 2 + gap / 2), y, rightName, INK, TEXT_SCALE)
  }

  // The legend: swatch (upper half the color of the top, lower half the side's), name, count
  const legendTop = layout.height - PAD - layout.legendRows * LINE
  const entries = legend.slice(0, LEGEND_SHOWN)
  entries.forEach((entry, n) => {
    const x = PAD + (n % layout.legendColumns) * LEGEND_COLUMN
    const y = legendTop + Math.floor(n / layout.legendColumns) * LINE
    const backing = entry.look.alpha < 1 ? mix(BACKGROUND, entry.look.top, entry.look.alpha) : entry.look.top
    out.fillRect(x, y, 16, 8, backing)
    out.fillRect(x, y + 8, 16, 8, entry.look.alpha < 1 ? mix(BACKGROUND, entry.look.side, entry.look.alpha) : shade(entry.look.side, 0.8))
    out.strokeRect(x, y, 16, 16, FAINT)
    out.text(x + 22, y, entry.look.marker ? legendLabel(entry) : `${legendLabel(entry)} x${entry.count}`, INK, TEXT_SCALE)
  })
  if (legend.length > LEGEND_SHOWN) {
    const n = entries.length
    const rest = legend.slice(LEGEND_SHOWN)
    out.text(PAD + (n % layout.legendColumns) * LEGEND_COLUMN, legendTop + Math.floor(n / layout.legendColumns) * LINE, `+ ${rest.length} more kinds (${rest.reduce((sum, e) => sum + e.count, 0)} blocks)`, FAINT, TEXT_SCALE)
  }
  return { png: encodePng(out), width: out.width, height: out.height, cell, legend }
}
