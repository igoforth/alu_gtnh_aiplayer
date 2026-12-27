// Block textures: the brain puts the textures images.sqlite holds into an atlas → in the data for the 3D preview each
// kind of block points to a cell of the atlas.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it as base } from 'vitest'
import { decodePngTopTile, encodeRgbaPng } from '../src/packdata/png.ts'
import { BlockLooks, gridFromBlocks, sceneOf } from '../src/render/index.ts'
import { writeImages, writePackdata } from './fixture-dataset.ts'
import { openPackData, tmpDir, worldBlocksAnswer } from './helpers.ts'

const it = base.extend('tmp', () => tmpDir())

/** A 16×16 texture of one colour. */
function png(r: number, g: number, b: number): Buffer {
  const rgba = new Uint8Array(16 * 16 * 4)
  for (let i = 0; i < 16 * 16; i++) rgba.set([r, g, b, 255], i * 4)
  return encodeRgbaPng(16, 16, rgba)
}

/**
 * A few lines of the color table, with names as awkward as the real ones (with directories, spaces, parentheses,
 * capitals). The last one names a texture images.sqlite does not have.
 */
const BLOCK_ROWS = [
  { id: 'minecraft:stone', meta: 0, name: '石头', color: [125, 125, 125], tex: 'stone' },
  { id: 'chisel:marble', meta: 0, name: '大理石', color: [200, 200, 200], top: [230, 230, 230], tex: 'chisel:marble/raw', texTop: 'stone' },
  { id: 'Ztones:tile.krypBlock', meta: 7, name: 'Kryp ⑦', color: [60, 60, 70], tex: 'ztones:sets/kryp/kryp_ (7)' },
  { id: 'gregtech:gt.blockcasings', meta: 1, name: '机械方块', color: [90, 90, 90], tex: 'gregtech:iconsets/BIG' },
  { id: 'minecraft:dirt', meta: 0, name: '泥土', color: [134, 96, 67], tex: 'dirt' },
  { id: 'nowhere:block', meta: 0, name: '没贴图', color: [2, 2, 2], tex: 'nowhere:missing' },
]

/**
 * The textures of images.sqlite: those the color table names, two vanilla ones it does not name, and one of a mod
 * that no block uses.
 */
const TEXTURES = {
  stone: png(125, 125, 125),
  'chisel:marble/raw': png(200, 30, 30),
  'ztones:sets/kryp/kryp_ (7)': png(60, 60, 70),
  'gregtech:iconsets/BIG': png(90, 90, 90),
  dirt: png(134, 96, 67),
  'minecraft:water_still': png(10, 60, 220),
  'minecraft:grass_top': png(150, 150, 150),
  'othermod:unused': png(1, 2, 3),
}

describe('block textures', () => {
  it('The brain reads the textures of images.sqlite: those the color table names and the vanilla ones go into one atlas; in the data for the 3D preview, blocks with a texture point to their cell in the atlas (and separately when the top has its own), and those without only have a color', ({ tmp }) => {
    writeImages(writePackdata(tmp.dir, { blocks: BLOCK_ROWS }), { textures: TEXTURES })
    const lines: string[] = []
    const data = openPackData(tmp.dir, (line) => lines.push(line))
    // 7 textures in the atlas, in the order of their names; a vanilla one is also found without its "minecraft:"
    assert.ok(lines.includes('Block textures (SQLite): 9 tile mappings (16 px each).'), lines.join('\n'))
    const textures = data.textures!
    assert.deepEqual([textures.tile, textures.columns, textures.rows, textures.tiles.get('ztones:sets/kryp/kryp_ (7)'), textures.tiles.has('othermod:unused')], [16, 3, 3, 6, false])
    assert.deepEqual([textures.tiles.get('minecraft:water_still'), textures.tiles.get('water_still')], [4, 4])
    // The picture: cell 0 (the top left corner) is marble's texture
    const atlas = textures.readPng()
    assert.deepEqual([...decodePngTopTile(atlas, 48).subarray(0, 4)], [200, 30, 30, 255])

    // A row of blocks: marble (two textures, side and top), stone, a grass block (vanilla: not in the color table but
    // built in, with a top texture to be tinted green), one without a texture, an unknown one
    const grid = gridFromBlocks(
      worldBlocksAnswer({ x1: 0, y1: 0, z1: 0, x2: 5, y2: 0, z2: 0 }, { '0,0,0': 'chisel:marble', '1,0,0': 'minecraft:stone', '2,0,0': 'minecraft:grass', '3,0,0': 'nowhere:block', '4,0,0': 'gregtech:gt.blockmachines/3', '5,0,0': 'minecraft:water' }),
    )
    const scene = sceneOf(grid, new BlockLooks(data.blocks!), { textures, atlasUrl: '/api/textures/atlas.png?v=1', nameOf: (k) => (k.id === 'chisel:marble' ? '大理石' : undefined) })
    assert.deepEqual(scene.atlas, { url: '/api/textures/atlas.png?v=1', tile: 16, columns: 3, rows: 3 })
    assert.deepEqual(scene.size, { x: 6, y: 1, z: 1 })
    assert.deepEqual(scene.runs, [1, 1, 2, 1, 3, 1, 4, 1, 5, 1, 6, 1])
    assert.equal(scene.kinds[0], null)
    assert.deepEqual(scene.kinds[1], { key: 'chisel:marble', name: '大理石', count: 1, side: [200, 200, 200], top: [230, 230, 230], alpha: 1, shape: 'full', known: true, tex: 0, texTop: 5 })
    assert.deepEqual([scene.kinds[2]!.tex, scene.kinds[2]!.texTop], [5, undefined])
    // Grass block: the samples don't have its side texture (grass_side), so the top one isn't used alone either, and
    // all of it is drawn in colors
    assert.deepEqual([scene.kinds[3]!.key, scene.kinds[3]!.tex, scene.kinds[3]!.known, scene.kinds[3]!.top[1]! > 150], ['minecraft:grass', undefined, true, true])
    assert.deepEqual([scene.kinds[4]!.tex, scene.kinds[4]!.known, scene.kinds[4]!.side], [undefined, true, [2, 2, 2]])
    assert.deepEqual([scene.kinds[5]!.tex, scene.kinds[5]!.known], [undefined, false])
    // Water: the vanilla water texture is in the atlas (not named by the color table but brought along with all
    // vanilla block textures), translucent
    assert.deepEqual([scene.kinds[6]!.tex, scene.kinds[6]!.alpha < 1], [4, true])

    // Without an atlas: the same data, only without textures
    const plain = sceneOf(grid, new BlockLooks(data.blocks!))
    assert.equal(plain.atlas, undefined)
    assert.ok(plain.kinds.every((k) => k === null || (k.tex === undefined && k.texTop === undefined)))
  })

  it('No images.sqlite, one without block textures or one that is no database: the brain starts as usual, and the 3D preview draws with colors', ({ tmp }) => {
    const dir = writePackdata(path.join(tmp.dir, 'packdata'), { blocks: BLOCK_ROWS })
    const load = (): { textures: unknown; blocks: unknown; lines: string[] } => {
      const lines: string[] = []
      const data = openPackData(dir, (line) => lines.push(line))
      return { textures: data.textures, blocks: data.blocks, lines }
    }
    assert.equal(load().textures, undefined)
    writeImages(dir, {})
    assert.equal(load().textures, undefined)
    fs.writeFileSync(path.join(dir, 'images.sqlite'), 'not a database')
    const broken = load()
    assert.equal(broken.textures, undefined)
    assert.ok(Array.isArray(broken.blocks))
    assert.ok(broken.lines.some((l) => l.startsWith('Cannot read images.sqlite (')), broken.lines.join('\n'))
  })
})
