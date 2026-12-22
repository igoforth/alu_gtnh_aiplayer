// The half of the panel's 3D preview that "turns a box into triangles" (buildMesh in src/render/viewer3d.js):
// which faces are drawn and which are hidden and left out, cutting open and looking at just one layer, translucent
// ones kept apart, which cell of the atlas the texture coordinates fall into.
// The half that draws on the screen (WebGL, camera, dragging) is looked at by hand in the browser.

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { Scene, SceneKind } from '../src/render/index.ts'

interface Mesh {
  opaque: Float32Array
  transparent: Float32Array
  faces: number
  blocks: number
  truncated: boolean
}
interface ViewerModule {
  FLOATS_PER_VERTEX: number
  expandRuns(scene: Scene): Uint16Array
  buildMesh(scene: Scene, cells: Uint16Array, opts?: { cut?: number; only?: boolean; maxFaces?: number }): Mesh
}
// The panel's script is JS that runs in the browser directly (without type declarations), so it is loaded by its
// address here
const viewer = (await import(new URL('../src/render/viewer3d.js', import.meta.url).href)) as ViewerModule
const F = viewer.FLOATS_PER_VERTEX

const kind = (key: string, extra: Partial<SceneKind> = {}): SceneKind => ({ key, count: 1, side: [100, 110, 120], top: [200, 210, 220], alpha: 1, shape: 'full', known: true, ...extra })
const STONE = kind('minecraft:stone')
const GLASS = kind('minecraft:glass', { alpha: 0.35, side: [196, 224, 236], top: [196, 224, 236] })

/** A box: blocks is "x,y,z" → index into kinds. */
function scene(size: [number, number, number], kinds: (SceneKind | null)[], blocks: Record<string, number>, atlas?: Scene['atlas']): Scene {
  const [sx, sy, sz] = size
  const runs: number[] = []
  for (let y = 0; y < sy; y++) for (let z = 0; z < sz; z++) for (let x = 0; x < sx; x++) runs.push(blocks[`${x},${y},${z}`] ?? 0, 1)
  return { size: { x: sx, y: sy, z: sz }, origin: { x: 0, y: 0, z: 0 }, kinds: [null, ...kinds], runs, ...(atlas ? { atlas } : {}) }
}

function mesh(s: Scene, opts?: { cut?: number; only?: boolean; maxFaces?: number }): Mesh {
  return viewer.buildMesh(s, viewer.expandRuns(s), opts)
}

/** Each vertex of a batch: position, texture coordinates, color (0–255), opacity, brightness. */
function vertices(data: Float32Array) {
  const out: { p: number[]; uv: number[]; rgb: number[]; a: number; light: number }[] = []
  for (let o = 0; o < data.length; o += F) {
    out.push({ p: [...data.subarray(o, o + 3)], uv: [...data.subarray(o + 3, o + 5)], rgb: [...data.subarray(o + 5, o + 8)].map((v) => Math.round(v * 255)), a: Math.round(data[o + 8]! * 100) / 100, light: Math.round(data[o + 9]! * 100) / 100 })
  }
  return out
}

/**
 * Which way each face (a group of 6 vertices) looks: the axis on which all vertices are in the same plane, and that
 * coordinate, such as "y=1".
 */
function planes(data: Float32Array): string[] {
  const all = vertices(data)
  const out: string[] = []
  for (let n = 0; n < all.length; n += 6) {
    const face = all.slice(n, n + 6)
    const axis = [0, 1, 2].find((a) => face.every((v) => v.p[a] === face[0]!.p[a]))!
    out.push(`${'xyz'[axis]}=${face[0]!.p[axis]}`)
  }
  return out.sort()
}

describe('3D preview: turning a box into triangles', () => {
  it('A block has six faces of two triangles each; the positions follow the order "x fastest, then z, y last"', () => {
    // In a 3×1×2 box only the cell (2, 0, 1) has a block
    const s = scene([3, 1, 2], [STONE], { '2,0,1': 1 })
    const m = mesh(s)
    assert.deepEqual([m.faces, m.blocks, m.truncated, m.opaque.length, m.transparent.length], [6, 1, false, 6 * 6 * F, 0])
    assert.deepEqual(planes(m.opaque), ['x=2', 'x=3', 'y=0', 'y=1', 'z=1', 'z=2'])
    const all = vertices(m.opaque)
    assert.ok(all.every((v) => v.p[0]! >= 2 && v.p[0]! <= 3 && v.p[1]! >= 0 && v.p[1]! <= 1 && v.p[2]! >= 1 && v.p[2]! <= 2))
    // The two triangles of each face together are exactly a 1×1 square (area 1)
    for (let n = 0; n < all.length; n += 6) {
      let area = 0
      for (const tri of [all.slice(n, n + 3), all.slice(n + 3, n + 6)]) {
        const [a, b, c] = tri.map((v) => v.p)
        const u = [b![0]! - a![0]!, b![1]! - a![1]!, b![2]! - a![2]!]
        const w = [c![0]! - a![0]!, c![1]! - a![1]!, c![2]! - a![2]!]
        area += Math.hypot(u[1]! * w[2]! - u[2]! * w[1]!, u[2]! * w[0]! - u[0]! * w[2]!, u[0]! * w[1]! - u[1]! * w[0]!) / 2
      }
      assert.ok(Math.abs(area - 1) < 1e-6, `face ${n / 6} has area ${area}`)
      // The side shared by both triangles is the face's diagonal (otherwise they would overlap and leave a corner
      // out)
      const shared = all.slice(n, n + 3).filter((v) => all.slice(n + 3, n + 6).some((w) => w.p.join() === v.p.join()))
      assert.equal(shared.length, 2)
      assert.ok(Math.abs(Math.hypot(...shared[0]!.p.map((c, i) => c - shared[1]!.p[i]!)) - Math.SQRT2) < 1e-6, `face ${n / 6}`)
    }
    // Without a texture the texture coordinates are -1; the top has the top color at full brightness, the sides the
    // side color
    const top = all.filter((v) => v.p[1] === 1 && v.light === 1)
    assert.equal(top.length, 6)
    assert.ok(top.every((v) => v.uv[0] === -1 && v.rgb.join() === '200,210,220' && v.a === 1))
    assert.deepEqual([...new Set(all.filter((v) => v.light !== 1).map((v) => v.rgb.join()))], ['100,110,120'])
    assert.deepEqual([...new Set(all.map((v) => v.light))].sort(), [0.5, 0.62, 0.8, 1])
  })

  it("Between two opaque blocks side by side the two inner faces aren't drawn; air and empty entries of the palette aren't drawn", () => {
    const s = scene([2, 1, 1], [STONE, null], { '0,0,0': 1, '1,0,0': 1 })
    assert.equal(mesh(s).faces, 10)
    assert.ok(!planes(mesh(s).opaque).includes('x=1'))
    // Empty entries in the palette (other kinds of air) count as air
    assert.deepEqual([mesh(scene([2, 1, 1], [STONE, null], { '0,0,0': 1, '1,0,0': 2 })).faces, mesh(scene([2, 1, 1], [STONE, null], { '0,0,0': 1, '1,0,0': 2 })).blocks], [6, 1])
  })

  it('Cutting open: it draws only up to a layer, with the top faces of the layer laid open; with a single layer both upper and lower faces are drawn', () => {
    // A column three blocks high
    const column = scene([1, 3, 1], [STONE], { '0,0,0': 1, '0,1,0': 1, '0,2,0': 1 })
    const whole = mesh(column)
    assert.deepEqual([whole.faces, whole.blocks], [14, 3])
    // Drawn only up to layer 1 (counted from 0): two blocks, whose top face shows now
    const cut = mesh(column, { cut: 1 })
    assert.deepEqual([cut.faces, cut.blocks], [10, 2])
    assert.ok(planes(cut.opaque).includes('y=2') && !planes(cut.opaque).includes('y=3'))
    // Only layer 1: one block, six faces
    const only = mesh(column, { cut: 1, only: true })
    assert.deepEqual([only.faces, only.blocks, planes(only.opaque).filter((p) => p.startsWith('y'))], [6, 1, ['y=1', 'y=2']])
    // A layer number that is too high counts as the top
    assert.equal(mesh(column, { cut: 99 }).faces, 14)
  })

  it("Translucent ones such as glass are a batch of their own (drawn later); they don't hide the faces of blocks behind them, and between two of the same kind side by side nothing is drawn", () => {
    // Stone, glass, glass in a row
    const s = scene([3, 1, 1], [STONE, GLASS], { '0,0,0': 1, '1,0,0': 2, '2,0,0': 2 })
    const m = mesh(s)
    // The face of the stone toward the glass is drawn as usual (it is visible through the glass)
    assert.equal(m.opaque.length, 6 * 6 * F)
    assert.ok(planes(m.opaque).includes('x=1'))
    // Two glass blocks: the face toward the stone isn't drawn, nor those between them, leaving 4 + 5 = 9 faces with
    // their own opacity
    assert.equal(m.transparent.length, 9 * 6 * F)
    assert.deepEqual(planes(m.transparent).filter((p) => p.startsWith('x')), ['x=3'])
    assert.ok(vertices(m.transparent).every((v) => v.a === 0.35))
    assert.deepEqual([m.faces, m.blocks], [15, 3])
  })

  it("Blocks that aren't full cubes are drawn as a smaller box with all six faces, and don't hide the faces of blocks next to them", () => {
    const torch = kind('minecraft:torch', { shape: 'small' })
    const slab = kind('minecraft:stone_slab', { shape: 'slab' })
    const s = scene([3, 1, 1], [STONE, torch, slab], { '0,0,0': 1, '1,0,0': 2, '2,0,0': 3 })
    const m = mesh(s)
    assert.equal(m.faces, 18)
    // A torch in the middle of cell 1: a quarter narrower on each side in x and z, half a block high
    const small = vertices(m.opaque).filter((v) => v.p[0]! >= 1.2 && v.p[0]! <= 1.8)
    assert.deepEqual([Math.min(...small.map((v) => v.p[0]!)), Math.max(...small.map((v) => v.p[0]!)), Math.max(...small.map((v) => v.p[1]!)), Math.min(...small.map((v) => v.p[2]!))], [1.25, 1.75, 0.5, 0.25])
    assert.equal(small.length, 36)
    // A slab: a full block wide, half a block high
    const half = vertices(m.opaque).filter((v) => v.p[0]! >= 2)
    assert.deepEqual([half.length, Math.max(...half.map((v) => v.p[1]!)), Math.min(...half.map((v) => v.p[0]!)), Math.max(...half.map((v) => v.p[0]!))], [36, 0.5, 2, 3])
  })

  it('With an atlas: the texture coordinates of textured faces fall into their cell (the top face uses the one for the top, dyed ones carry the dye); blocks without a texture use their color as before', () => {
    const atlas = { url: '/api/textures/atlas.png', tile: 16, columns: 4, rows: 2 }
    // Grass block: the side is cell 5 (column 1, row 1), the top cell 2, tinted green; next to it one without a
    // texture
    const grass = kind('minecraft:grass', { tex: 5, texTop: 2, tintTop: [145, 189, 89] })
    const leaves = kind('minecraft:leaves', { tex: 7, tint: [72, 181, 24] })
    const s = scene([3, 1, 1], [grass, STONE, leaves], { '0,0,0': 1, '1,0,0': 2, '2,0,0': 3 }, atlas)
    const all = vertices(mesh(s).opaque)
    /**
     * The vertices of the top (pick 'top') or of the north and south sides ('side') of the block in cell x, told
     * apart by the cell in which each face's center is.
     */
    const of = (x: number, pick: 'top' | 'side') => {
      const out: typeof all = []
      for (let n = 0; n < all.length; n += 6) {
        const face = all.slice(n, n + 6)
        const center = face.reduce((sum, v) => sum + v.p[0]!, 0) / 6
        if (center > x && center < x + 1 && face[0]!.light === (pick === 'top' ? 1 : 0.8)) out.push(...face)
      }
      return out
    }
    const inTile = (v: { uv: number[] }, tile: number): boolean => {
      const column = tile % 4
      const row = Math.floor(tile / 4)
      return v.uv[0]! > column / 4 && v.uv[0]! < (column + 1) / 4 && v.uv[1]! > row / 2 && v.uv[1]! < (row + 1) / 2
    }
    assert.ok(of(0, 'side').length === 12 && of(0, 'side').every((v) => inTile(v, 5) && v.rgb.join() === '255,255,255'))
    assert.ok(of(0, 'top').length === 6 && of(0, 'top').every((v) => inTile(v, 2) && v.rgb.join() === '145,189,89'))
    // The texture is upright on the face: the upper edge of the side (large y) has the texture's upper edge (small v)
    const side = of(0, 'side')
    assert.ok(Math.min(...side.filter((v) => v.p[1] === 1).map((v) => v.uv[1]!)) < Math.min(...side.filter((v) => v.p[1] === 0).map((v) => v.uv[1]!)))
    // A face uses almost the whole cell of the texture
    const us = side.map((v) => v.uv[0]!)
    assert.ok(Math.max(...us) - Math.min(...us) > 0.9 / 4)
    // Leaves: one texture, tinted on the top and the sides
    assert.ok([...of(2, 'top'), ...of(2, 'side')].every((v) => inTile(v, 7) && v.rgb.join() === '72,181,24'))
    // Stone has no texture
    assert.ok(of(1, 'top').every((v) => v.uv[0] === -1 && v.rgb.join() === '200,210,220'))
    // The same data without an atlas (while the texture hasn't been fetched yet): everything in colors
    const flat = vertices(mesh({ ...s, atlas: undefined } as Scene).opaque)
    assert.ok(flat.every((v) => v.uv[0] === -1))
    assert.ok(flat.some((v) => v.rgb.join() === '200,210,220') && !flat.some((v) => v.rgb.join() === '145,189,89'))
  })

  it('With too many faces it stops and says that not everything was drawn', () => {
    const blocks: Record<string, number> = {}
    for (let x = 0; x < 10; x += 2) blocks[`${x},0,0`] = 1
    const m = mesh(scene([10, 1, 1], [STONE], blocks), { maxFaces: 20 })
    assert.deepEqual([m.faces, m.truncated, m.opaque.length], [20, true, 20 * 6 * F])
    assert.equal(mesh(scene([10, 1, 1], [STONE], blocks)).truncated, false)
  })
})
