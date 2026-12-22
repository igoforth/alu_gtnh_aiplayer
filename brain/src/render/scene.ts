// The data for the 3D preview: what is at each position of a box, plus how to draw each kind of block (which cell of
// the atlas its texture is in, the color to use without a texture, whether it is see-through, how large it is).
// The panel draws it in the browser with WebGL as a 3D view that can be dragged around (render/viewer3d.js).
// For storage and transfer the box itself is written like world.blocks: lowest corner, number of blocks per side,
// palette, and a sequence of "index, run length".

import type { TextureAtlas } from '../packdata/textures.ts'
import { countKinds } from './grid.ts'
import type { VoxelGrid } from './grid.ts'
import { isAir, kindKey } from './looks.ts'
import type { BlockKind, BlockLooks, Shape } from './looks.ts'
import type { RGB } from './raster.ts'

/** A box as stored on disk, the same as the protocol's world.blocks response (read back with gridFromBlocks). */
export interface StoredBlocks {
  x: number
  y: number
  z: number
  sx: number
  sy: number
  sz: number
  palette: BlockKind[]
  runs: number[]
}

function runsOf(cells: Uint16Array): number[] {
  const runs: number[] = []
  for (let i = 0; i < cells.length; ) {
    let j = i + 1
    while (j < cells.length && cells[j] === cells[i]) j++
    runs.push(cells[i]!, j - i)
    i = j
  }
  return runs
}

export function blocksOfGrid(grid: VoxelGrid): StoredBlocks {
  return { x: grid.origin.x, y: grid.origin.y, z: grid.origin.z, sx: grid.size.x, sy: grid.size.y, sz: grid.size.z, palette: grid.kinds, runs: runsOf(grid.cells) }
}

export interface SceneKind {
  /** "minecraft:wool/14"; position markers are "@name". */
  key: string
  /** Display name; absent when it can't be found. */
  name?: string
  /** How many positions in the box. */
  count: number
  /** The color used without a texture, also the swatch in the legend: side and top. */
  side: RGB
  top: RGB
  alpha: number
  shape: Shape
  /** Experimental first-person mesh: holes in opaque textures must not hide adjacent faces. */
  cutout?: boolean
  marker?: true
  /**
   * Whether the color is real (false: it isn't in the color table and was computed from the name, only to tell blocks
   * apart).
   */
  known: boolean
  /** Which cell of the atlas the textures of the side and top are in. Without them it is drawn in color. */
  tex?: number
  texTop?: number
  /** The color the texture has to be tinted with (the top of grass, leaves). */
  tint?: RGB
  tintTop?: RGB
}

export interface Scene {
  size: { x: number; y: number; z: number }
  origin: { x: number; y: number; z: number }
  /** Same indices as the palette indices in runs; number 0 (air) and other kinds of air are null. */
  kinds: (SceneKind | null)[]
  /** "Palette index, run length", with x running fastest, then z, then y. */
  runs: number[]
  /** The texture atlas. Without it everything is drawn in color. */
  atlas?: { url: string; tile: number; columns: number; rows: number }
}

export interface SceneOptions {
  nameOf?: (kind: BlockKind) => string | undefined
  textures?: TextureAtlas
  /** Where the panel gets the atlas image. Only used when textures is given. */
  atlasUrl?: string
}

export function sceneOf(grid: VoxelGrid, looks: BlockLooks, opts: SceneOptions = {}): Scene {
  const counts = countKinds(grid)
  const tiles = opts.textures?.tiles
  const kinds = grid.kinds.map((kind, i): SceneKind | null => {
    if (i === 0 || isAir(kind)) return null
    const look = looks.of(kind)
    const out: SceneKind = { key: kindKey(kind), count: counts[i]!, side: look.side, top: look.top, alpha: look.alpha, shape: look.shape, known: look.source !== 'hash' }
    const name = look.marker ? undefined : opts.nameOf?.(kind)
    if (name !== undefined) out.name = name
    if (look.marker) out.marker = true
    const side = look.tex !== undefined ? tiles?.get(look.tex) : undefined
    if (side !== undefined) {
      out.tex = side
      if (look.tint) out.tint = look.tint
      // Texture of the top: a separate one if there is one, falling back to the side's when the atlas doesn't have it
      const top = look.texTop !== undefined ? tiles?.get(look.texTop) : undefined
      if (top !== undefined && top !== side) out.texTop = top
      if (look.tintTop && top !== undefined) out.tintTop = look.tintTop
    }
    return out
  })
  const scene: Scene = { size: { ...grid.size }, origin: { ...grid.origin }, kinds, runs: runsOf(grid.cells) }
  if (opts.textures && opts.atlasUrl !== undefined) {
    scene.atlas = { url: opts.atlasUrl, tile: opts.textures.tile, columns: opts.textures.columns, rows: opts.textures.rows }
  }
  return scene
}
