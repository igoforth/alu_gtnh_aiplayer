// What rough pictures are drawn from: a box in which every position is one kind of block (or air). A draft and a
// region of the world are both turned into this first and then drawn by views.ts.

import type { Draft } from '../design/draft.ts'
import { MARKER_PREFIX, UNLOADED_ID, isAir } from './looks.ts'
import type { BlockKind } from './looks.ts'
import { isRecord } from '../util.ts'

export interface VoxelGrid {
  /** x runs west to east (east is positive), y is height, z runs north to south (south is positive). */
  size: { x: number; y: number; z: number }
  /** World coordinates of the position (0, 0, 0). A draft has no location, so it is 0, 0, 0. */
  origin: { x: number; y: number; z: number }
  /** kinds[0] is always air. */
  kinds: BlockKind[]
  /** cells[(y * size.z + z) * size.x + x] is an index into kinds. */
  cells: Uint16Array
}

/** At most this many blocks per side: the limit of world.blocks. */
export const AREA_MAX_SIDE = 64

/**
 * The data is wrong (the world.blocks the body returned doesn't follow the agreed format): the message is for the
 * model.
 */
export class GridError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GridError'
  }
}

const AIR: BlockKind = { id: 'minecraft:air', meta: 0 }

export function gridFromDraft(draft: Draft): VoxelGrid {
  // In a draft's cells n means kinds[n - 1] and 0 is empty: with one air put in front, the indices line up
  return { size: { ...draft.size }, origin: { x: 0, y: 0, z: 0 }, kinds: [AIR, ...draft.kinds], cells: draft.cells }
}

/**
 * Response of world.blocks → box. The response comes from the body, so it is checked against the agreed format: sizes
 * are integers from 1 to 64, palette entry 0 is air, and runs alternate "index, run length" and fill the box exactly.
 * Boxes we stored ourselves (StoredBlocks in render/scene.ts) look the same; when reading them back, maxSide is
 * larger (a draft can have up to 256 per side).
 */
export function gridFromBlocks(raw: unknown, maxSide: number = AREA_MAX_SIDE): VoxelGrid & { unloaded: number } {
  if (!isRecord(raw)) throw new GridError('the answer is not an object')
  const whole = (v: unknown, what: string): number => {
    if (typeof v !== 'number' || !Number.isInteger(v)) throw new GridError(`${what} is not a whole number`)
    return v
  }
  const side = (v: unknown, what: string): number => {
    const n = whole(v, what)
    if (n < 1 || n > maxSide) throw new GridError(`${what} is ${n}; it must be 1 to ${maxSide}`)
    return n
  }
  const size = { x: side(raw.sx, 'sx'), y: side(raw.sy, 'sy'), z: side(raw.sz, 'sz') }
  const origin = { x: whole(raw.x, 'x'), y: whole(raw.y, 'y'), z: whole(raw.z, 'z') }
  if (!Array.isArray(raw.palette) || raw.palette.length === 0 || raw.palette.length > 65535) throw new GridError('the palette is missing')
  const kinds: BlockKind[] = raw.palette.map((entry: unknown, i: number) => {
    if (!isRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0) throw new GridError(`palette entry ${i} has no block id`)
    // GTNH can expose extended block metadata (e.g. gt.blockores2/24032); do not turn distinct world kinds into meta 0.
    const meta = typeof entry.meta === 'number' && Number.isInteger(entry.meta) && entry.meta >= 0 && entry.meta <= 0x7fffffff ? entry.meta : 0
    return { id: entry.id, meta }
  })
  if (!isAir(kinds[0]!)) throw new GridError('palette entry 0 must be air')
  if (!Array.isArray(raw.runs) || raw.runs.length % 2 !== 0) throw new GridError('the runs are missing')
  const volume = size.x * size.y * size.z
  const cells = new Uint16Array(volume)
  let at = 0
  for (let i = 0; i < raw.runs.length; i += 2) {
    const index: unknown = raw.runs[i]
    const count: unknown = raw.runs[i + 1]
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= kinds.length) throw new GridError('a run names a block that is not in the palette')
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || at + count > volume) throw new GridError('the runs do not match the size of the area')
    if (index !== 0) cells.fill(index, at, at + count)
    at += count
  }
  if (at !== volume) throw new GridError('the runs do not match the size of the area')
  const unloadedIndex = kinds.findIndex((k) => k.id === UNLOADED_ID)
  let unloaded = 0
  if (unloadedIndex > 0) for (const cell of cells) if (cell === unloadedIndex) unloaded++
  return { size, origin, kinds, cells, unloaded }
}

/** Look only at this range (indices in the box, both ends inclusive; an end that isn't given goes to the edge). */
export interface GridBox {
  x1?: number
  x2?: number
  y1?: number
  y2?: number
  z1?: number
  z2?: number
}

/**
 * The range given → the actual range in something of this size: an end that isn't given goes to the edge, and what
 * reaches outside is cropped.
 * Throws a GridError (with a message for the model, in English) when the ends are the wrong way round or the range is
 * entirely outside; of: what it is a range of, for that message.
 */
export function rangeWithin(size: { x: number; y: number; z: number }, box: GridBox, of = ''): Required<GridBox> {
  const range = (axis: 'x' | 'y' | 'z'): [number, number] => {
    const max = size[axis] - 1
    const lo = box[`${axis}1`] ?? 0
    const hi = box[`${axis}2`] ?? max
    if (lo > hi) throw new GridError(`${axis}1 (${lo}) is above ${axis}2 (${hi})`)
    if (hi < 0 || lo > max) throw new GridError(`${axis} ${lo} to ${hi} is outside${of}, which spans ${axis} 0 to ${max}`)
    return [Math.max(0, lo), Math.min(max, hi)]
  }
  const [x1, x2] = range('x')
  const [y1, y2] = range('y')
  const [z1, z2] = range('z')
  return { x1, x2, y1, y2, z1, z2 }
}

/** Cuts out a part. Throws a GridError when the range is entirely outside the box. */
export function cropGrid(grid: VoxelGrid, box: GridBox): VoxelGrid {
  const { x1, x2, y1, y2, z1, z2 } = rangeWithin(grid.size, box)
  if (x1 === 0 && y1 === 0 && z1 === 0 && x2 === grid.size.x - 1 && y2 === grid.size.y - 1 && z2 === grid.size.z - 1) return grid
  const size = { x: x2 - x1 + 1, y: y2 - y1 + 1, z: z2 - z1 + 1 }
  const cells = new Uint16Array(size.x * size.y * size.z)
  for (let y = 0; y < size.y; y++) {
    for (let z = 0; z < size.z; z++) {
      const from = ((y + y1) * grid.size.z + z + z1) * grid.size.x + x1
      cells.set(grid.cells.subarray(from, from + size.x), (y * size.z + z) * size.x)
    }
  }
  return { size, origin: { x: grid.origin.x + x1, y: grid.origin.y + y1, z: grid.origin.z + z1 }, kinds: grid.kinds, cells }
}

/**
 * Marks a position on the picture: itself (who 0) or another player (who 1). The coordinates are world coordinates,
 * the block the feet are in.
 */
export interface Marker {
  name: string
  who: 0 | 1
  x: number
  y: number
  z: number
}

/** The marker's id in the legend: "@Alu". */
export function markerId(name: string): string {
  return `${MARKER_PREFIX}${name}`
}

/**
 * Puts position markers into the box: two blocks, feet and head, only in air (no block is covered). Those outside the
 * box aren't placed. Returns those that were.
 * Doesn't modify the box passed in.
 */
export function withMarkers(grid: VoxelGrid, markers: readonly Marker[]): { grid: VoxelGrid; placed: Marker[] } {
  const placed: Marker[] = []
  let cells = grid.cells
  let kinds = grid.kinds
  for (const marker of markers) {
    const x = Math.floor(marker.x) - grid.origin.x
    const z = Math.floor(marker.z) - grid.origin.z
    if (x < 0 || x >= grid.size.x || z < 0 || z >= grid.size.z) continue
    let put = false
    for (let dy = 0; dy < 2; dy++) {
      const y = Math.floor(marker.y) - grid.origin.y + dy
      if (y < 0 || y >= grid.size.y) continue
      const at = (y * grid.size.z + z) * grid.size.x + x
      if (cells[at] !== 0) continue
      if (!put) {
        if (cells === grid.cells) {
          cells = grid.cells.slice()
          kinds = [...grid.kinds]
        }
        kinds.push({ id: markerId(marker.name), meta: marker.who })
        put = true
      }
      cells[at] = kinds.length - 1
    }
    if (put) placed.push(marker)
  }
  return { grid: cells === grid.cells ? grid : { ...grid, kinds, cells }, placed }
}

/** How many positions each kind of block takes (same indices as kinds). */
export function countKinds(grid: VoxelGrid): Uint32Array {
  const counts = new Uint32Array(grid.kinds.length)
  for (const cell of grid.cells) counts[cell]!++
  return counts
}
