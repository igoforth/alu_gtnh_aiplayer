// Looking at a large area (a base): the body sees only so far at a time (world.stock 64 blocks each way,
// world.containers 32);
// when more has to be looked at, it is cut here into pieces the body can see, each asked once, and the answers are
// put together.
// The body looks at a cube (radius applies horizontally and vertically), so the pieces are cubes too: side by side
// without overlapping, so that a container falls into only one of them.
// Vertically they are cut to 0–255 (the height of the world). The result says truthfully how many pieces there were,
// which area they cover together, and how long it took.

import type { BlockPos } from '../bridge/protocol.ts'
import { formatPos } from './format.ts'
import { whereItStands } from './recipe-book.ts'
import type { ToolContext } from './types.ts'
import type { At } from './where.ts'

/** How many blocks each way can be looked at when searching containers and stock: enough to cover a base. */
export const BASE_RADIUS = 160
/** How many pieces the body is asked about at the same time. */
const PARALLEL = 6
/** When it took longer than this, the result says so. */
const SLOW_MS = 5000

export interface Spot3 extends BlockPos {
  dim?: number
}

export interface Box3 {
  x1: number
  y1: number
  z1: number
  x2: number
  y2: number
  z2: number
}

export interface Pieces {
  /** The center of each piece; each is the cube of radius blocks each way around it. */
  centers: Spot3[]
  radius: number
  /** The area these pieces cover together. */
  box: Box3
}

/** The cube of radius blocks each way around at (the piece the body looks at in one query). */
export function cube(at: { x: number; y: number; z: number }, radius: number): Box3 {
  return { x1: at.x - radius, y1: at.y - radius, z1: at.z - radius, x2: at.x + radius, y2: at.y + radius, z2: at.z + radius }
}

/**
 * Cuts an axis from lo to hi into stretches of 2r+1 blocks: the center of each. When it doesn't divide evenly, the
 * excess is split between both ends.
 */
function axis(lo: number, hi: number, r: number): number[] {
  const side = 2 * r + 1
  const n = Math.ceil((hi - lo + 1) / side)
  const start = lo - Math.floor((n * side - (hi - lo + 1)) / 2)
  return Array.from({ length: n }, (_, k) => start + k * side + r)
}

/**
 * Cuts the area of radius blocks each way around center into cubes of piece blocks each way (vertically only 0–255).
 */
export function pieces(center: Spot3, radius: number, piece: number): Pieces {
  const ylo = Math.max(0, center.y - radius)
  const yhi = Math.min(255, center.y + radius)
  const xs = axis(center.x - radius, center.x + radius, piece)
  const ys = axis(ylo, yhi, piece)
  const zs = axis(center.z - radius, center.z + radius, piece)
  const centers: Spot3[] = []
  for (const y of ys) for (const x of xs) for (const z of zs) centers.push({ x, y, z, ...(center.dim !== undefined ? { dim: center.dim } : {}) })
  return {
    centers,
    radius: piece,
    box: { x1: xs[0]! - piece, x2: xs.at(-1)! + piece, y1: Math.max(0, ys[0]! - piece), y2: Math.min(255, ys.at(-1)! + piece), z1: zs[0]! - piece, z2: zs.at(-1)! + piece },
  }
}

/**
 * When a box may have at most side blocks per side (the limit for drawing and scanning the ground), the pieces a
 * larger one is cut into: the two corners of each, in the order x, z, y.
 * A sentence for the model: how many pieces, and the coordinates of each, so they can be called one by one without
 * trial and error.
 */
export function boxPieces(box: Box3, side: number, limit = Number.POSITIVE_INFINITY): Box3[] {
  // Compute the piece from its number without laying out the whole axis first: with absurdly large coordinates (over
  // a hundred million blocks, or so large that adding side changes nothing), laying out an axis would hang the
  // process
  const axis = (a: number, b: number) => ({ lo: Math.min(a, b), hi: Math.max(a, b), n: Math.ceil((Math.abs(b - a) + 1) / side) })
  const ax = axis(box.x1, box.x2)
  const ay = axis(box.y1, box.y2)
  const az = axis(box.z1, box.z2)
  const total = ax.n * ay.n * az.n
  const piece = (a: { lo: number; hi: number }, k: number): [number, number] => {
    const start = a.lo + k * side
    return [start, Math.min(a.hi, start + side - 1)]
  }
  const out: Box3[] = []
  for (let i = 0; i < total && out.length < limit; i++) {
    const [x1, x2] = piece(ax, i % ax.n)
    const [z1, z2] = piece(az, Math.floor(i / ax.n) % az.n)
    const [y1, y2] = piece(ay, Math.floor(i / (ax.n * az.n)))
    out.push({ x1, y1, z1, x2, y2, z2 })
  }
  return out
}

/** How many pieces a box makes at side blocks per side (computed, not laid out piece by piece). */
export function pieceCount(box: Box3, side: number): number {
  const n = (a: number, b: number): number => Math.ceil((Math.abs(b - a) + 1) / side)
  return n(box.x1, box.x2) * n(box.y1, box.y2) * n(box.z1, box.z2)
}

/**
 * "Which pieces were looked at": how many, how large each is, which area they cover together; with how long it took
 * when it was slow.
 */
export function piecesText(p: Pieces, ms: number): string {
  const side = 2 * p.radius + 1
  const b = p.box
  return `in ${p.centers.length} piece(s) of ${side}×${side}×${side} blocks covering x ${b.x1}..${b.x2}, y ${b.y1}..${b.y2}, z ${b.z1}..${b.z2}${ms >= SLOW_MS ? `; looking took ${Math.round(ms / 100) / 10} s` : ''}`
}

/** Asks about at most PARALLEL pieces at a time; the results are in the order of the pieces. */
export async function eachPiece<T>(centers: readonly Spot3[], ask: (center: Spot3) => Promise<T>): Promise<T[]> {
  const out: T[] = new Array(centers.length)
  let next = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const n = next++
      if (n >= centers.length) return
      out[n] = await ask(centers[n]!)
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, centers.length) }, worker))
  return out
}

/**
 * Cutting into pieces needs real coordinates: at when given (in the dimension it is in now), otherwise where it
 * stands; undefined when it isn't in the game.
 */
export async function spotOf(ctx: ToolContext, at: At | undefined): Promise<{ spot: Spot3; of: string } | undefined> {
  if (at) {
    const status = await ctx.bridge.botStatus(ctx.botName)
    return { spot: { x: at.x, y: at.y, z: at.z, ...(status.dim !== undefined ? { dim: status.dim } : {}) }, of: formatPos(at) }
  }
  const me = await whereItStands(ctx)
  return me ? { spot: me, of: 'you' } : undefined
}
