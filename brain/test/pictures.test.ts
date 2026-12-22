// Rough pictures: drawing a draft or a place in the world as a PNG by block colors, and the tools the model uses to
// ask for pictures (view_area, view_draft's picture, view_image).
// The PNG that is drawn is checked by reading its pixels back with the decoder in design/png.ts (which is code
// independent of the encoder here).
// For the game there is a fake server that answers by method name.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { DesignWorkspace, decodePng } from '../src/design/index.ts'
import { BUILTIN_BLOCK_COLORS, loadPackData } from '../src/packdata/index.ts'
import type { PackData } from '../src/packdata/index.ts'
import { BlockLooks, DEPTH_SHADE, ISO_SHADE, cropGrid, gridFromBlocks, renderView, shade, withMarkers } from '../src/render/index.ts'
import type { Corner, RGB, RenderOptions, ViewSpec, VoxelGrid } from '../src/render/index.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { NO_VISION_NOTE } from '../src/tools/pictures.ts'
import { ALL_TOOLS, runTool } from '../src/tools/index.ts'
import type { ToolContext, ToolResult } from '../src/tools/index.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { blueprintReadAnswer, encodePng, mockBlueprint, tmpDir, worldBlocksAnswer } from './helpers.ts'

const NOW = 1_800_000_000_000
// Wool in the built-in color table (meta → color)
const WHITE: RGB = [222, 222, 222]
const YELLOW: RGB = [177, 166, 39]
const BLUE: RGB = [46, 57, 142]
const RED: RGB = [151, 52, 49]
const BACKGROUND: RGB = [238, 242, 247]
const looks = new BlockLooks(BUILTIN_BLOCK_COLORS)

/** A box: blocks is "x,y,z" → block (in world coordinates, with the box's lowest corner at origin). */
function grid(size: [number, number, number], blocks: Record<string, string>, origin: [number, number, number] = [0, 0, 0]): VoxelGrid {
  return gridFromBlocks(worldBlocksAnswer({ x1: origin[0], y1: origin[1], z1: origin[2], x2: origin[0] + size[0] - 1, y2: origin[1] + size[1] - 1, z2: origin[2] + size[2] - 1 }, blocks))
}

interface Pixels {
  width: number
  height: number
  at(x: number, y: number): RGB
  /** How many pixels have this color. */
  count(color: RGB): number
  /** Where the pixels of this color are on average (horizontally). */
  middleX(color: RGB): number
}

function pixelsOf(png: Buffer): Pixels {
  const image = decodePng(png)
  const same = (at: number, c: RGB): boolean => image.rgba[at] === c[0] && image.rgba[at + 1] === c[1] && image.rgba[at + 2] === c[2]
  return {
    width: image.width,
    height: image.height,
    at: (x, y) => [image.rgba[(y * image.width + x) * 4]!, image.rgba[(y * image.width + x) * 4 + 1]!, image.rgba[(y * image.width + x) * 4 + 2]!],
    count: (c) => {
      let n = 0
      for (let at = 0; at < image.rgba.length; at += 4) if (same(at, c)) n++
      return n
    },
    middleX: (c) => {
      let n = 0
      let sum = 0
      for (let at = 0; at < image.rgba.length; at += 4) {
        if (!same(at, c)) continue
        n++
        sum += (at / 4) % image.width
      }
      return n === 0 ? Number.NaN : sum / n
    },
  }
}

/** Draws only the picture itself (without caption or legend) and reads the pixels back. */
function plain(g: VoxelGrid, spec: ViewSpec, opts: RenderOptions = {}): Pixels & { cell: number } {
  const picture = renderView(g, looks, spec, { plain: true, ...opts })
  const pixels = pixelsOf(picture.png)
  assert.deepEqual([pixels.width, pixels.height], [picture.width, picture.height])
  return { ...pixels, cell: picture.cell }
}

/** The color at the very middle of the cell in column column and row row of a flat view (top, side, layer). */
function cellOf(p: Pixels & { cell: number }, column: number, row: number): RGB {
  return p.at(Math.floor(column * p.cell + p.cell / 2), Math.floor(row * p.cell + p.cell / 2))
}

/** Whether a is b darkened (or slightly brightened): the three channels have about the same ratio. */
function isShadeOf(a: RGB, b: RGB, range: [number, number]): boolean {
  const ratios = a.map((v, i) => v / b[i]!)
  return ratios.every((r) => Math.abs(r - ratios[0]!) < 0.04 && r >= range[0] && r <= range[1])
}

describe('sketches: isometric', () => {
  // Two blocks side by side from west to east: red in the west, blue in the east
  const pair = grid([2, 1, 1], { '0,0,0': 'minecraft:wool/14', '1,0,0': 'minecraft:wool/11' })

  it('From a corner one sees the two faces towards that corner, with the three faces in different brightness; from another corner left and right change accordingly', () => {
    const left = (c: RGB) => shade(c, ISO_SHADE.left)
    const right = (c: RGB) => shade(c, ISO_SHADE.right)
    /**
     * Each corner: which way the faces on the left and on the right of the picture look, and which of the two blocks
     * shows that face.
     */
    const cases: { from: Corner; leftFaces: RGB[]; rightFaces: RGB[]; redIsLeftOfBlue: boolean }[] = [
      // The left faces look south (both blocks show), the right ones east (only the blue one in the east shows)
      { from: 'southeast', leftFaces: [RED, BLUE], rightFaces: [BLUE], redIsLeftOfBlue: true },
      // The left faces look west (only the red one), the right ones south (both blocks show)
      { from: 'southwest', leftFaces: [RED], rightFaces: [RED, BLUE], redIsLeftOfBlue: true },
      { from: 'northwest', leftFaces: [RED, BLUE], rightFaces: [RED], redIsLeftOfBlue: false },
      { from: 'northeast', leftFaces: [BLUE], rightFaces: [RED, BLUE], redIsLeftOfBlue: false },
    ]
    for (const c of cases) {
      const p = plain(pair, { view: 'iso', from: c.from })
      for (const color of [RED, BLUE]) {
        assert.ok(p.count(color) > 100, `${c.from}: the top of each block shows`)
        assert.equal(p.count(left(color)) > 100, c.leftFaces.includes(color), `${c.from}: left face of ${color}`)
        assert.equal(p.count(right(color)) > 100, c.rightFaces.includes(color), `${c.from}: right face of ${color}`)
      }
      assert.equal(p.middleX(RED) < p.middleX(BLUE), c.redIsLeftOfBlue, `${c.from}: which block is on the left`)
    }
    // The three faces really have three different shades
    assert.equal(new Set([RED, left(RED), right(RED)].map(String)).size, 3)
  })

  it("Hidden blocks aren't drawn; the empty part at the top leaves no blank space", () => {
    // A solid 3×3×3 red cube with a blue block hidden in the very middle: it can't be seen from any corner
    const blocks: Record<string, string> = {}
    for (let x = 0; x < 3; x++) for (let y = 0; y < 3; y++) for (let z = 0; z < 3; z++) blocks[`${x},${y},${z}`] = 'minecraft:wool/14'
    blocks['1,1,1'] = 'minecraft:wool/11'
    const cube = grid([3, 3, 3], blocks)
    for (const from of ['southeast', 'northwest'] as const) {
      const p = plain(cube, { view: 'iso', from })
      assert.equal(p.count(BLUE) + p.count(shade(BLUE, ISO_SHADE.left)) + p.count(shade(BLUE, ISO_SHADE.right)), 0)
    }
    // Without the top two layers, only the bottom one left: the picture is two blocks lower instead of having a large
    // empty part on top
    const full = plain(cube, { view: 'iso', from: 'southeast' })
    const low = plain(cropGrid(cube, { y2: 0 }), { view: 'iso', from: 'southeast' })
    assert.equal(low.cell, full.cell)
    assert.equal(low.height, full.height - 2 * full.cell)
    // Only the bottom layer of the same three-layer box has anything: the picture is as high as the one above
    const hollow = plain(grid([3, 3, 3], Object.fromEntries(Object.entries(blocks).filter(([key]) => key.split(',')[1] === '0'))), { view: 'iso', from: 'southeast' })
    assert.equal(hollow.height, low.height)
  })

  it("The longest side of the picture doesn't exceed the limit: the larger the range, the smaller each cell; small things aren't enlarged to dozens of pixels per cell and more either", () => {
    const all: Record<string, string> = {}
    for (let x = 0; x < 64; x++) for (let z = 0; z < 64; z++) for (let y = 0; y < 64; y++) if (y < 20 || (x + z) % 9 === 0) all[`${x},${y},${z}`] = 'minecraft:wool/14'
    const big = grid([64, 64, 64], all)
    for (const spec of [{ view: 'iso', from: 'southwest' }, { view: 'top' }, { view: 'side', from: 'east' }, { view: 'layer', layer: 3 }] as ViewSpec[]) {
      const picture = renderView(big, looks, spec)
      assert.ok(picture.width <= 1024 && picture.height <= 1024, `${spec.view}: ${picture.width}×${picture.height}`)
      assert.ok(picture.cell >= 2 && picture.cell < 16, `${spec.view}: cell ${picture.cell}`)
      const small = renderView(big, looks, spec, { plain: true, maxSize: 200 })
      assert.ok(small.width <= 200 && small.height <= 200, `${spec.view} thumbnail: ${small.width}×${small.height}`)
    }
    assert.equal(renderView(pair, looks, { view: 'iso', from: 'southeast' }).cell, 32)
  })
})

describe('sketches: top view, elevation, layers', () => {
  // The column x=0: white on top of red; x=2: blue in the north (z=0), yellow in the south (z=2), both in the ground
  // layer
  const scene = grid([3, 2, 3], { '0,0,0': 'minecraft:wool/14', '0,1,0': 'minecraft:wool', '2,0,0': 'minecraft:wool/11', '2,0,2': 'minecraft:wool/4' })

  it('Top view: north up and south down, west left and east right, each column showing its topmost block; lower places are darker', () => {
    const p = plain(scene, { view: 'top' })
    assert.deepEqual([p.width, p.height], [3 * p.cell, 3 * p.cell])
    // The column in the northwest corner has white on top (the red below can't be seen), and being the highest it has
    // its full color
    assert.deepEqual(cellOf(p, 0, 0), WHITE)
    assert.equal(p.count(RED), 0)
    // Blue in the northeast corner, yellow in the southeast: both are low and darker than their plain colors
    assert.ok(isShadeOf(cellOf(p, 2, 0), BLUE, [DEPTH_SHADE.top - 0.02, 0.99]), String(cellOf(p, 2, 0)))
    assert.ok(isShadeOf(cellOf(p, 2, 2), YELLOW, [DEPTH_SHADE.top - 0.02, 0.99]), String(cellOf(p, 2, 2)))
    // Where there is nothing, the background color
    assert.deepEqual(cellOf(p, 1, 1), BACKGROUND)
  })

  it('Elevation: it draws the blocks nearest to the side one stands on, with left and right as seen from there; farther ones are darker', () => {
    // Standing in the south looking north: east is on the right. In the column x=2 the yellow one in the south is in
    // front; in the column x=0 red and white are both at the far end
    const south = plain(scene, { view: 'side', from: 'south' })
    assert.deepEqual([south.width, south.height], [3 * south.cell, 2 * south.cell])
    assert.deepEqual(cellOf(south, 2, 1), YELLOW)
    assert.ok(isShadeOf(cellOf(south, 0, 0), WHITE, [DEPTH_SHADE.side - 0.02, DEPTH_SHADE.side + 0.02]))
    assert.ok(isShadeOf(cellOf(south, 0, 1), RED, [DEPTH_SHADE.side - 0.02, DEPTH_SHADE.side + 0.02]))
    assert.deepEqual(cellOf(south, 1, 1), BACKGROUND)
    // Standing in the north looking south: west is on the right, and the blue one is in front now
    const north = plain(scene, { view: 'side', from: 'north' })
    assert.deepEqual([cellOf(north, 0, 1), cellOf(north, 2, 1), cellOf(north, 2, 0)], [BLUE, RED, WHITE])
    // Standing in the east looking west: north is on the right. In front are the two at x=2: yellow on the left
    // (south), blue on the right (north)
    const east = plain(scene, { view: 'side', from: 'east' })
    assert.deepEqual([cellOf(east, 0, 1), cellOf(east, 2, 1)], [YELLOW, BLUE])
    // Standing in the west looking east: south is on the right. Red and white at x=0 are in the very front (north,
    // left), yellow is far away on the right
    const west = plain(scene, { view: 'side', from: 'west' })
    assert.deepEqual([cellOf(west, 0, 1), cellOf(west, 0, 0)], [RED, WHITE])
    assert.ok(isShadeOf(cellOf(west, 2, 1), YELLOW, [DEPTH_SHADE.side - 0.02, DEPTH_SHADE.side + 0.02]))
  })

  it('Layers: only that layer is drawn, and the legend counts only that layer', () => {
    const upper = renderView(scene, looks, { view: 'layer', layer: 1 }, { plain: true })
    const p = pixelsOf(upper.png)
    assert.ok(p.count(WHITE) > 100)
    assert.equal(p.count(RED) + p.count(BLUE) + p.count(YELLOW), 0)
    assert.deepEqual(upper.legend.map((e) => [e.kind.id, e.kind.meta, e.count]), [['minecraft:wool', 0, 1]])
    assert.deepEqual(renderView(scene, looks, { view: 'layer', layer: 0 }, { plain: true }).legend.map((e) => e.kind.meta).sort((a, b) => a - b), [4, 11, 14])
  })

  it("Transparent blocks such as glass and water let what is behind show through; those that aren't full cubes (torches, fences) are drawn smaller and don't fill the cell", () => {
    // From above: a layer of water on sand has a color between the two; the cell next to it with only sand has the
    // sand's own color (nothing else is above either)
    const pond = grid([2, 2, 1], { '0,0,0': 'minecraft:wool/4', '0,1,0': 'minecraft:water', '1,1,0': 'minecraft:wool/4' })
    const top = plain(pond, { view: 'top' })
    const wet = cellOf(top, 0, 0)
    assert.deepEqual(cellOf(top, 1, 0), YELLOW)
    assert.ok(wet[2] > YELLOW[2] + 40 && wet[0] < YELLOW[0] - 20 && wet[0] > 52, `water over yellow: ${wet}`)
    // From the side: the red block behind the glass is visible, unlike the cell with nothing behind the glass
    const window = grid([2, 1, 2], { '0,0,1': 'minecraft:glass', '1,0,1': 'minecraft:glass', '0,0,0': 'minecraft:wool/14' })
    const side = plain(window, { view: 'side', from: 'south' })
    const behind = cellOf(side, 0, 0)
    const empty = cellOf(side, 1, 0)
    assert.notDeepEqual(behind, empty)
    assert.ok(behind[0] > behind[1] + 15 && empty[0] < empty[1], `${behind} / ${empty}`)
    // From above: a torch takes only a small part in the middle of the cell, and the four corners still show the
    // block below
    const torch = plain(grid([1, 2, 1], { '0,0,0': 'minecraft:wool/11', '0,1,0': 'minecraft:torch' }), { view: 'top' })
    assert.notDeepEqual(cellOf(torch, 0, 0), BLUE)
    assert.ok(isShadeOf(torch.at(1, 1), BLUE, [0.7, 1.1]), String(torch.at(1, 1)))
  })
})

describe('sketches: position marks', () => {
  it("It and other players are marked in the cell they stand in (feet and head, two cells high) without covering blocks; marks come first in the legend and aren't pushed out however many kinds of blocks there are", () => {
    // A row of 14 different blocks on the ground (y=0), each two deep; Alu stands on the one at x=3, Steve on x=9;
    // another player is stuck inside a block, and one is outside the box
    const blocks: Record<string, string> = {}
    for (let x = 0; x < 14; x++) for (let z = 0; z < 2; z++) blocks[`${x},0,${z}`] = `minecraft:wool/${x}`
    const floor = grid([14, 4, 2], blocks)
    const { grid: marked, placed } = withMarkers(floor, [
      { name: 'Alu', who: 0, x: 3.5, y: 1, z: 1.2 },
      { name: 'Steve', who: 1, x: 9.9, y: 1.0, z: 1.7 },
      { name: 'Stuck', who: 1, x: 5.5, y: 0, z: 1.5 },
      { name: 'Far', who: 1, x: 40, y: 1, z: 1 },
    ])
    assert.deepEqual(placed.map((m) => m.name), ['Alu', 'Steve', 'Stuck'])
    // The original box wasn't changed
    assert.equal(floor.kinds.length, 15)
    const ME: RGB = [255, 0, 200]
    const OTHER: RGB = [0, 220, 255]
    // From the south: row 0 is the highest. Alu is at x=3 at heights 1 and 2 (rows 2 and 1 of the picture), Steve at
    // x=9
    const side = plain(marked, { view: 'side', from: 'south' })
    const column = (c: number, color: RGB): number[] => [0, 1, 2, 3].filter((row) => side.at(Math.floor(c * side.cell + side.cell / 2), Math.floor(row * side.cell + side.cell / 2)).join() === color.join())
    assert.deepEqual([column(3, ME), column(9, OTHER)], [[1, 2], [1, 2]])
    // The one stuck in a block: the cell of the feet is a block and isn't covered; only the cell of the head is
    // marked
    assert.deepEqual(column(5, OTHER), [2])
    assert.deepEqual(cellOf(side, 5, 3), looks.of({ id: 'minecraft:wool', meta: 5 }).side)
    // From above a marker fills its whole cell (even the corners have its color) and is visible
    const top = plain(marked, { view: 'top' })
    assert.deepEqual([top.at(3 * top.cell + 3, top.cell + 3), top.at(9 * top.cell + 3, top.cell + 3)], [ME, OTHER])
    // Legend: markers come first, then the blocks by amount
    const legend = renderView(marked, looks, { view: 'iso', from: 'southeast' }).legend
    assert.deepEqual(legend.slice(0, 3).map((e) => [e.kind.id, e.look.marker]), [['@Alu', true], ['@Steve', true], ['@Stuck', true]])
    assert.equal(legend.length, 17)
  })
})

describe('sketches: where the colors come from', () => {
  function packWith(t: { onTestFinished(fn: () => void): void }, rows: unknown[]): PackData {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(path.join(tmp.dir, 'blocks.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n'))
    const data = loadPackData(tmp.dir, () => {})
    assert.ok(data?.blocks, 'the block colour table should load')
    return data
  }

  it('What the color table has is taken from it: color for the sides, top for the top (without top it is like the sides)', (t) => {
    const data = packWith(t, [
      { id: 'minecraft:dirt', meta: 2, name: 'Podzol', color: [122, 87, 57], top: [90, 63, 28], en: 'Podzol', falls: false },
      { id: 'chisel:nucrete', meta: 7, name: '核凝土', color: [40, 160, 200], light: 15 },
    ])
    const table = new BlockLooks(data.blocks!)
    const two = grid([2, 1, 1], { '0,0,0': 'minecraft:dirt/2', '1,0,0': 'chisel:nucrete/7' })
    const top = pixelsOf(renderView(two, table, { view: 'top' }, { plain: true }).png)
    assert.ok(top.count([90, 63, 28]) > 100 && top.count([40, 160, 200]) > 100)
    assert.equal(top.count([122, 87, 57]), 0)
    const side = pixelsOf(renderView(two, table, { view: 'side', from: 'south' }, { plain: true }).png)
    assert.ok(side.count([122, 87, 57]) > 100 && side.count([40, 160, 200]) > 100)
    assert.equal(side.count([90, 63, 28]), 0)
  })

  it("What the table doesn't have: common vanilla blocks have built-in colors; others are guessed from the name or get a fixed color computed from it, and the legend marks this", () => {
    const of = (id: string, meta = 0) => looks.of({ id, meta })
    // Grass block: green on top, more like dirt on the sides; water is translucent; unknown leaves count as leaves by
    // their name
    assert.deepEqual([of('minecraft:grass').source, of('minecraft:water').source, of('BiomesOPlenty:leaves1', 2).source], ['builtin', 'builtin', 'guess'])
    assert.ok(of('minecraft:grass').top[1] > of('minecraft:grass').top[0] + 30)
    assert.ok(of('minecraft:water').alpha < 1 && of('minecraft:glass').alpha < 1 && of('minecraft:grass').alpha === 1)
    assert.deepEqual(of('BiomesOPlenty:leaves1', 2).side, of('minecraft:leaves').side)
    // Stairs, slabs, carpets and stained glass have the color of the block they are made of
    assert.deepEqual([of('minecraft:carpet', 14).top, of('minecraft:carpet', 14).shape], [RED, 'flat'])
    assert.deepEqual([of('minecraft:stained_glass', 11).side, of('minecraft:stained_glass', 11).alpha < 1], [BLUE, true])
    assert.equal(of('minecraft:stone_slab', 3).shape, 'slab')
    // Not known at all: worked out from the name, the same every time for the same name and different for another
    const machine = of('gregtech:gt.blockmachines', 3)
    assert.equal(machine.source, 'hash')
    assert.deepEqual(new BlockLooks([]).of({ id: 'gregtech:gt.blockmachines', meta: 3 }).side, machine.side)
    assert.notDeepEqual(of('gregtech:gt.blockmachines', 4).side, machine.side)
    assert.equal(of('chisel:marble_fence', 1).shape, 'post')
    // In the legend: worked out has "?", guessed has "~", and position markers come first
    const mixed = grid([4, 1, 1], { '0,0,0': 'gregtech:gt.blockmachines/3', '1,0,0': 'BiomesOPlenty:leaves1/2', '2,0,0': 'minecraft:wool/14', '3,0,0': '?' })
    const picture = renderView(mixed, looks, { view: 'top' })
    assert.deepEqual(picture.legend.map((e) => e.look.source).sort(), ['builtin', 'guess', 'hash', 'table'])
    // A picture with captions is larger than the picture alone: caption on top, legend at the bottom
    const bare = renderView(mixed, looks, { view: 'top' }, { plain: true })
    assert.ok(picture.height > bare.height + 60 && picture.width >= bare.width)
  })
})

// ── Tools ──

function setup(t: { onTestFinished(fn: () => void): void }, opts: { vision?: boolean; packdata?: PackData } = {}) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  const game = new FakeGame()
  const design = new DesignWorkspace({ dataDir: tmp.dir, now: () => NOW, ...(opts.packdata ? { packdata: opts.packdata } : {}) })
  /** The fake world: only the blocks written here, everything else is air. */
  const world: Record<string, string> = {}
  game.handlers['world.blocks'] = (p) => worldBlocksAnswer(p, world)
  const ctx: ToolContext = {
    botName: 'Alu',
    bridge: new BridgeApi(game),
    memory: new MemoryStore(tmp.dir, () => 300),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals')),
    design,
    ...(opts.packdata ? { packdata: opts.packdata } : {}),
    reminders: { add: (dueAt) => ({ id: 'r1', dueAt }) },
    hooks: {},
    canSeeImages: () => opts.vision === true,
    now: () => NOW,
  }
  const run = (name: string, input: unknown = {}): Promise<ToolResult> => runTool(ALL_TOOLS, ctx, name, input, { maxResultChars: 2000 })
  return { tmp, game, design, world, run }
}

describe('view_area: looking at a place in the world', () => {
  it('Without a range it looks around itself: it asks the body for the blocks of that box and draws them; the text has the range and the legend, and it and the players nearby are marked in the picture', async (t) => {
    const s = setup(t, { vision: true })
    // The bot stands at (10, 64, -4) on stone ground, with a low wall of red wool next to it
    for (let x = -2; x <= 22; x++) for (let z = -16; z <= 8; z++) s.world[`${x},63,${z}`] = 'minecraft:stone'
    for (let x = 5; x <= 8; x++) for (let y = 64; y <= 65; y++) s.world[`${x},${y},0`] = 'minecraft:wool/14'
    const res = await s.run('view_area')
    assert.equal(res.isError, undefined, res.content)
    // 12 blocks to each side, 3 layers below its feet, 12 layers up; in the bot's dimension
    assert.deepEqual(s.game.callsOf('world.blocks'), [{ x1: -2, z1: -16, x2: 22, z2: 8, y1: 61, y2: 76, dim: 0 }])
    const lines = res.content.split('\n')
    assert.match(lines[0]!, /^Picture of x -2\.\.22, y 61\.\.76, z -16\.\.8 \(25×16×25 blocks\): iso view from the southeast corner, \d+×\d+ px, 1 block = \d+ px\.$/)
    assert.ok(lines.includes('- the magenta marker is you (Alu)'), res.content)
    assert.ok(lines.includes('- the cyan marker is the player Steve'), res.content)
    assert.ok(lines.includes('- 625× minecraft:stone (gray)'), res.content)
    assert.ok(lines.includes('- 8× minecraft:wool/14 "Red Wool" (red)'), res.content)
    assert.match(res.content, /schematic drawing made from block colours, not what the game looks like/)

    assert.equal(res.images?.length, 1)
    const image = res.images![0]!
    assert.deepEqual([image.mediaType, image.label], ['image/png', 'iso view from the southeast corner of the world at x -2..22, y 61..76, z -16..8'])
    const p = pixelsOf(image.data)
    assert.ok(p.width <= 1024 && p.height <= 1024 && p.width > 300)
    // The picture shows the wall (the top and both sides of red wool), itself (magenta) and Steve (cyan)
    assert.ok(p.count(RED) > 50 && p.count(shade(RED, ISO_SHADE.left)) > 50)
    assert.ok(p.count([255, 0, 200]) > 10 && p.count([0, 220, 255]) > 10)
  })

  it('With two corners and a view: exactly that box is requested (whichever corner comes first); top view, elevation and layer are each their own picture; layer takes the y of the world', async (t) => {
    const s = setup(t, { vision: true })
    s.world['100,70,200'] = 'minecraft:wool/14'
    s.world['101,71,200'] = 'minecraft:wool/11'
    const box = { x1: 103, y1: 72, z1: 203, x2: 100, y2: 70, z2: 200 }
    const top = await s.run('view_area', { ...box, view: 'top' })
    assert.deepEqual(s.game.callsOf('world.blocks')[0], { ...box, dim: 0 })
    assert.match(top.content, /^Picture of x 100\.\.103, y 70\.\.72, z 200\.\.203 \(4×3×4 blocks\): top view \(north up\), /)
    assert.equal(top.images![0]!.label, 'top view (north up) of the world at x 100..103, y 70..72, z 200..203')
    // The bot isn't in this box: its marker isn't in the picture
    assert.doesNotMatch(top.content, /marker/)

    const side = await s.run('view_area', { ...box, view: 'side', from: 'west' })
    assert.match(side.content, /: side view from the west, /)
    const layer = await s.run('view_area', { ...box, view: 'layer', layer: 71 })
    assert.match(layer.content, /: layer y=71 from above \(north up\), /)
    assert.match(layer.content, /In that layer \(most common first\):\n- 1× minecraft:wool\/11 "Blue Wool" \(blue\)\nThis is a schematic/)
    const p = pixelsOf(layer.images![0]!.data)
    assert.ok(p.count(BLUE) > 100)
    assert.equal(p.count(RED), 0)
  })

  it('Chunks not loaded are stated truthfully; so is a box with nothing in it', async (t) => {
    const s = setup(t, { vision: true })
    for (let y = 60; y <= 61; y++) for (let z = 0; z <= 1; z++) s.world[`0,${y},${z}`] = '?'
    const res = await s.run('view_area', { x1: 0, y1: 60, z1: 0, x2: 3, y2: 61, z2: 1 })
    assert.match(res.content, /\n4 of its cells are in chunks that are not loaded; go closer to see them\.\n/)
    assert.match(res.content, /- 4 cells are in chunks that are not loaded \(drawn dark\): nothing is known about them/)
    const empty = await s.run('view_area', { x1: 500, y1: 60, z1: 500, x2: 503, y2: 61, z2: 501 })
    assert.match(empty.content, /\nThere is nothing but air in it\.\n/)
    assert.equal(empty.images?.length, 1)
  })

  it("With wrong parameters the body isn't asked, and it says how to fix them; when the body's data doesn't match what was agreed, nothing is drawn", async (t) => {
    const s = setup(t, { vision: true })
    const refused = async (input: unknown, why: RegExp) => {
      const res = await s.run('view_area', input)
      assert.equal(res.isError, true, res.content)
      assert.match(res.content, why)
      assert.equal(res.images, undefined)
    }
    await refused({ x1: 0, z1: 0, x2: 5, z2: 5 }, /Give all of x1, y1, z1, x2, y2, z2 \(two opposite corners\), or none of them/)
    await refused({ x1: 0, y1: 0, z1: 0, x2: 64, y2: 10, z2: 10 }, /^The box is 65×11×11 \(x × y × z\); one picture covers at most 64 on each side, so this box is 2 pictures: \(0, 0, 0\)–\(63, 10, 10\); \(64, 0, 0\)–\(64, 10, 10\)\.$/)
    // As large as a base (161×31×161): says how many pictures it takes and the two corners of each, so nothing has to
    // be tried; when there are too many, lists the first 16 and says how many more
    const base = await s.run('view_area', { x1: -80, y1: 60, z1: -80, x2: 80, y2: 90, z2: 80 })
    assert.equal(base.isError, true)
    assert.match(base.content, /^The box is 161×31×161 \(x × y × z\); one picture covers at most 64 on each side, so this box is 9 pictures: \(-80, 60, -80\)–\(-17, 90, -17\); \(-16, 60, -80\)–\(47, 90, -17\); \(48, 60, -80\)–\(80, 90, -17\); \(-80, 60, -16\)–\(-17, 90, 47\); /)
    assert.match(base.content, /; \(48, 60, 48\)–\(80, 90, 80\)\.$/)
    const huge = await s.run('view_area', { x1: 0, y1: 0, z1: 0, x2: 300, y2: 10, z2: 300 })
    assert.match(huge.content, /so this box is 25 pictures: .*; … 9 more in the same pattern\.$/)
    assert.equal(s.game.callsOf('world.blocks').length, 0)
    const box = { x1: 0, y1: 60, z1: 0, x2: 3, y2: 63, z2: 3 }
    await refused({ ...box, view: 'layer' }, /For a layer picture give "layer": the y of the layer to look at \(60 to 63 here\)/)
    await refused({ ...box, view: 'layer', layer: 70 }, /Layer 70 is outside: the layers here are 60 to 63/)
    await refused({ ...box, from: 'south' }, /For an iso picture "from" is the corner you look from: southeast, southwest, northwest, northeast/)
    await refused({ ...box, view: 'side', from: 'northeast' }, /For a side picture "from" is the side you stand on: south, west, north, east/)
    // The number of cells the body returned doesn't match the size
    s.game.handlers['world.blocks'] = () => ({ x: 0, y: 60, z: 0, sx: 4, sy: 4, sz: 4, palette: [{ id: 'minecraft:air' }, { id: 'minecraft:stone' }], runs: [1, 60] })
    await refused(box, /The game server answered with block data that cannot be used: the runs do not match the size of the area\./)
    s.game.handlers['world.blocks'] = () => ({ x: 0, y: 60, z: 0, sx: 4, sy: 4, sz: 4, palette: [{ id: 'minecraft:stone' }], runs: [0, 64] })
    await refused(box, /palette entry 0 must be air/)
    // The bot isn't in the game: with an area it can still look, and without one there is no "around it"
    s.game.handlers['world.blocks'] = (p) => worldBlocksAnswer(p, s.world)
    s.game.online = false
    assert.equal((await s.run('view_area', box)).isError, undefined)
    assert.deepEqual(s.game.callsOf('world.blocks').at(-1), box)
    await refused({}, /You are not in the game world, so there is no "around you": give x1, y1, z1, x2, y2, z2\./)
  })

  it("With the modpack's block color table: the picture uses the colors of the table, the legend its names, and it no longer says that the colors are made up", async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    fs.writeFileSync(path.join(tmp.dir, 'blocks.jsonl'), `${JSON.stringify({ id: 'chisel:nucrete', meta: 7, name: '核凝土', color: [40, 160, 200], top: [250, 250, 20], en: 'Nucrete' })}\n`)
    const packdata = loadPackData(tmp.dir, () => {})
    const s = setup(t, { vision: true, packdata: packdata! })
    s.world['0,60,0'] = 'chisel:nucrete/7'
    s.world['1,60,0'] = 'chisel:nucrete/8'
    const res = await s.run('view_area', { x1: 0, y1: 60, z1: 0, x2: 1, y2: 60, z2: 0, view: 'top' })
    const lines = res.content.split('\n')
    assert.ok(lines.includes('- 1× chisel:nucrete/7 "Nucrete" (yellow top, cyan sides)'), res.content)
    // The same registry name with a meta the table doesn't have is another block: another meta's color isn't borrowed
    assert.ok(lines.some((l) => /^- 1× chisel:nucrete\/8 \([a-z ]+; colour made up, not its real colour\)$/.test(l)), res.content)
    assert.ok(pixelsOf(res.images![0]!.data).count([250, 250, 20]) > 500)
  })

  it("When the model can't see pictures: the beginning says so and a text description is given (range, legend, what is on each layer); the picture is still drawn (the owner sees it on the panel)", async (t) => {
    const s = setup(t)
    for (let x = 0; x <= 3; x++) for (let z = 0; z <= 3; z++) for (let y = 60; y <= 61; y++) s.world[`${x},${y},${z}`] = 'minecraft:stone'
    for (let x = 0; x <= 3; x++) s.world[`${x},62,0`] = 'minecraft:wool/14'
    s.world['3,62,3'] = 'gregtech:gt.blockmachines/3'
    const res = await s.run('view_area', { x1: 0, y1: 60, z1: 0, x2: 3, y2: 64, z2: 3 })
    assert.equal(res.isError, undefined, res.content)
    const machine = res.content.split('\n')[5]!
    assert.deepEqual(res.content.split('\n'), [
      NO_VISION_NOTE,
      'Area x 0..3, y 60..64, z 0..3 (4×5×4 blocks).',
      'In it (most common first):',
      '- 32× minecraft:stone (gray)',
      '- 4× minecraft:wool/14 "Red Wool" (red)',
      machine,
      'This is a schematic drawing made from block colours, not what the game looks like. Use it for shape, layout and looks; for exact ids, counts and positions trust the query tools.',
      'Layer by layer, from the bottom up:',
      'y=60..61: 16 of 16 cells filled: 16 stone',
      'y=62: 5 of 16 cells filled: 4 Red Wool, 1 gregtech:gt.blockmachines/3',
      'y=63..64: empty',
    ])
    // A block the color table doesn't have: says that its color is a made-up one
    assert.match(machine, /^- 1× gregtech:gt\.blockmachines\/3 \([a-z ]+; colour made up, not its real colour\)$/)
    assert.match(NO_VISION_NOTE, /cannot see pictures/)
    assert.equal(res.images?.length, 1)
  })
})

describe('picture of view_draft, and view_image', () => {
  const HUT = `
    const b = blueprint(5, 4, 5)
    b.walls(0, 0, 0, 4, 2, 4, "minecraft:wool/11")
    b.fill(0, 3, 0, 4, 3, 4, "minecraft:wool/14")
    b.set(2, 0, 2, "minecraft:wool/4")
    b.save("hut")`

  it('Drawing a draft: the whole, the inside with the roof cut off, a single layer; the text with the picture has the name of the draft', async (t) => {
    const s = setup(t, { vision: true })
    assert.equal((await s.run('run_program', { code: HUT })).isError, undefined)
    const whole = await s.run('view_draft', { name: 'hut', picture: 'iso' })
    assert.equal(whole.isError, undefined, whole.content)
    const lines = whole.content.split('\n')
    assert.match(lines[0]!, /^Draft "hut": 5×4×5 /)
    assert.match(lines[1]!, /^Picture: iso view from the southeast corner, \d+×\d+ px, 1 block = \d+ px\.$/)
    assert.deepEqual(lines.slice(2, 6), ['In it (most common first):', '- 48× minecraft:wool/11 "Blue Wool" (blue)', '- 25× minecraft:wool/14 "Red Wool" (red)', '- 1× minecraft:wool/4 "Yellow Wool" (yellow)'])
    assert.equal(whole.images![0]!.label, 'iso view from the southeast corner of the draft "hut"')
    // The roof covers it: the yellow one inside can't be seen; the red roof and the blue walls can
    const outside = pixelsOf(whole.images![0]!.data)
    assert.ok(outside.count(RED) > 500 && outside.count(shade(BLUE, ISO_SHADE.left)) > 500)
    // With the roof cut off by y2: no more red, and the yellow one on the floor inside is visible
    const open = await s.run('view_draft', { name: 'hut', picture: 'iso', from: 'northwest', y2: 2 })
    const inside = pixelsOf(open.images![0]!.data)
    assert.equal(inside.count(RED), 0)
    assert.ok(inside.count(YELLOW) > 50)
    assert.doesNotMatch(open.content, /wool\/14/)
    // Only the top layer: all of it is roof
    const roof = await s.run('view_draft', { name: 'hut', picture: 'layer', layer: 3 })
    assert.match(roof.content, /Picture: layer y=3 from above \(north up\)/)
    assert.match(roof.content, /In that layer \(most common first\):\n- 25× minecraft:wool\/14/)
    const bad = await s.run('view_draft', { name: 'hut', picture: 'layer', layer: 4 })
    assert.deepEqual([bad.isError, bad.content], [true, 'Layer 4 is outside: the layers here are 0 to 3.'])
    // The result of running a program hints that it can be looked at like this (only when the model can see images)
    assert.match((await s.run('run_program', { code: HUT })).content, /To see what it looks like, view_draft with name "hut" and picture "iso"\./)
  })

  it("Asking for a draft's picture when the model can't see pictures: it says so and gives the character preview", async (t) => {
    const s = setup(t)
    const made = await s.run('run_program', { code: HUT })
    assert.doesNotMatch(made.content, /picture "iso"/)
    const res = await s.run('view_draft', { name: 'hut', picture: 'iso' })
    assert.equal(res.isError, undefined, res.content)
    const lines = res.content.split('\n')
    assert.equal(lines[0], NO_VISION_NOTE)
    assert.match(lines[1]!, /^Draft "hut": 5×4×5 /)
    assert.ok(!res.content.includes('Picture:'))
    assert.match(res.content, /\nLegend: \. empty; A minecraft:wool\/11 "Blue Wool"; B minecraft:wool\/14 "Red Wool"; C minecraft:wool\/4 "Yellow Wool"\n/)
    assert.match(res.content, /\ny=3:\nBBBBB\n/)
  })

  // A blueprint on the server: the very same hut as the draft above (blue walls, red roof, a yellow one on the
  // floor), plus a chest a person has to place
  const HUT_PLAN = mockBlueprint(
    'hut',
    { x: 5, y: 4, z: 5 },
    [
      { id: 'minecraft:wool', meta: 11, name: 'Blue Wool' },
      { id: 'minecraft:wool', meta: 14, name: 'Red Wool' },
      { id: 'minecraft:wool', meta: 4, name: 'Yellow Wool' },
      { id: 'minecraft:chest', meta: 2, name: 'Chest', byHand: 'it holds contents or settings' },
    ],
    (x, y, z) => (y === 3 ? 2 : x === 2 && z === 2 && y === 0 ? 3 : x === 1 && z === 1 && y === 0 ? 4 : y < 3 && (x === 0 || x === 4 || z === 0 || z === 4) ? 1 : 0),
  )
  const HUT_WITH_CHEST = HUT.replace('b.save("hut")', 'b.set(1, 0, 1, "minecraft:chest/2")\n    b.save("hut")')

  it('Blueprints on the server can be viewed too: view_draft with blueprint gives the same picture as a draft of the same content; the list of materials has the reasons why a person has to place something; cutting off the roof and a single layer work the same', async (t) => {
    const s = setup(t, { vision: true })
    s.game.handlers['blueprint.read'] = blueprintReadAnswer({ hut: HUT_PLAN })
    const res = await s.run('view_draft', { name: 'hut', blueprint: true, picture: 'iso' })
    assert.equal(res.isError, undefined, res.content)
    const lines = res.content.split('\n')
    assert.equal(lines[0], 'Blueprint "hut" (on the game server): 5×4×5 (x east-west × y up × z north-south), 75 block(s) of 4 kind(s), 1 of them for a player to place by hand.')
    assert.match(lines[1]!, /^Picture: iso view from the southeast corner, \d+×\d+ px, 1 block = \d+ px\.$/)
    assert.equal(res.images![0]!.label, 'iso view from the southeast corner of the blueprint "hut"')
    // The cells are asked from the body: first the size and the material list, then all cells (between the two
    // corners of the blueprint)
    assert.deepEqual(s.game.callsOf('blueprint.read'), [{ name: 'hut', cells: false }, { name: 'hut', from: { x: 0, y: 0, z: 0 }, to: { x: 4, y: 3, z: 4 } }])
    // The same picture as that of a draft with the same content (only the title differs)
    assert.equal((await s.run('run_program', { code: HUT_WITH_CHEST })).isError, undefined)
    const draft = pixelsOf((await s.run('view_draft', { name: 'hut', picture: 'iso' })).images![0]!.data)
    const plan = pixelsOf(res.images![0]!.data)
    for (const c of [RED, BLUE, shade(BLUE, ISO_SHADE.left), shade(BLUE, ISO_SHADE.right)]) assert.equal(plan.count(c), draft.count(c), String(c))
    assert.ok(plan.count(RED) > 500)
    // Cutting off the roof to look inside: only that part is read, and the yellow one on the floor is visible
    const open = await s.run('view_draft', { name: 'hut', blueprint: true, picture: 'iso', from: 'northwest', y2: 2 })
    const inside = pixelsOf(open.images![0]!.data)
    assert.deepEqual([inside.count(RED), inside.count(YELLOW) > 50], [0, true])
    assert.deepEqual(s.game.callsOf('blueprint.read').at(-1), { name: 'hut', from: { x: 0, y: 0, z: 0 }, to: { x: 4, y: 2, z: 4 } })
    // A single layer: its number is y in the blueprint, counted from 0
    const roof = await s.run('view_draft', { name: 'hut', blueprint: true, picture: 'layer', layer: 3 })
    assert.match(roof.content, /Picture: layer y=3 from above \(north up\)/)
    assert.match(roof.content, /In that layer \(most common first\):\n- 25× minecraft:wool\/14/)
    const bad = await s.run('view_draft', { name: 'hut', blueprint: true, picture: 'layer', layer: 4 })
    assert.deepEqual([bad.isError, bad.content], [true, 'Layer 4 is outside: the layers here are 0 to 3.'])

    // Without a picture: the material list (with why a person has to place something) and the drawing in characters,
    // just like a draft's
    const words = await s.run('view_draft', { name: 'hut', blueprint: true, along: 'y', y1: 0, y2: 0 })
    assert.equal(words.isError, undefined, words.content)
    assert.ok(words.content.includes('- 1× Chest [minecraft:chest/2] — a player has to place it: it holds contents or settings') || words.content.includes('- 1× Chest [minecraft:chest/2] — a player has to place it: it holds contents or settings'), words.content)
    assert.match(words.content, /\ny=0:\nAAAAA\nA[CD]\.\.A\nA\.[CD]\.A\nA\.\.\.A\nAAAAA(\n|$)/)
    assert.doesNotMatch(words.content, /y=1/)
    // The same when only a part was read: characters are assigned by the material list of the whole blueprint, so B
    // is red wool in both layers looked at separately
    assert.match(words.content, /Legend: \. empty; A minecraft:wool\/11 "Blue Wool"; [CD] /)
    assert.match((await s.run('view_draft', { name: 'hut', blueprint: true, along: 'y', y1: 3, y2: 3 })).content, /Legend: \. empty; B minecraft:wool\/14 "Red Wool"\n[^]*\ny=3:\nBBBBB/)
    // The data programs get: as with read_blueprint from the server, with the material list of the whole
    assert.deepEqual([(words.data as { source: string }).source, (words.data as { materials: unknown[] }).materials.length], ['server', 4])
  })

  it("A large blueprint that can't be read at once (over 262144 cells) is read in several goes and put together; the result says how many", async (t) => {
    const s = setup(t, { vision: true })
    // 70×60×70 = 294000 cells: a solid blue tower with a few red layers on top (only in the part returned by the
    // second read)
    const TOWER = mockBlueprint('tower', { x: 70, y: 60, z: 70 }, [{ id: 'minecraft:wool', meta: 11, name: 'Blue Wool' }, { id: 'minecraft:wool', meta: 14, name: 'Red Wool' }], (x, y, z) =>
      x >= 20 && x < 50 && z >= 20 && z < 50 ? (y >= 55 ? 2 : 1) : 0,
    )
    s.game.handlers['blueprint.read'] = blueprintReadAnswer({ tower: TOWER })
    const res = await s.run('view_draft', { name: 'tower', blueprint: true, picture: 'top' })
    assert.equal(res.isError, undefined, res.content)
    assert.match(res.content, /\nIt was read from the game in 2 parts \(one read gives at most 262144 cells\)\.\n/)
    assert.deepEqual(s.game.callsOf('blueprint.read').slice(1), [
      { name: 'tower', from: { x: 0, y: 0, z: 0 }, to: { x: 69, y: 52, z: 69 } },
      { name: 'tower', from: { x: 0, y: 53, z: 0 }, to: { x: 69, y: 59, z: 69 } },
    ])
    // Seen from above it is the red top (from the second part); both are in the legend, with the numbers of the whole
    // tower
    assert.ok(pixelsOf(res.images![0]!.data).count(RED) > 900)
    assert.ok(res.content.includes('- 49500× minecraft:wool/11'), res.content)
    assert.ok(res.content.includes('- 4500× minecraft:wool/14'), res.content)
  })

  it("A picture has at most 256 cells per side: asking for one of a wider blueprint says so and shows how to pick a part, and with a part only that part is read; the character drawing is given as usual (stating what doesn't fit)", async (t) => {
    const s = setup(t, { vision: true })
    const LONG = mockBlueprint('road', { x: 300, y: 1, z: 3 }, [{ id: 'minecraft:wool', meta: 11, name: 'Blue Wool' }, { id: 'minecraft:wool', meta: 14, name: 'Red Wool' }], (x) => (x >= 250 ? 2 : 1))
    s.game.handlers['blueprint.read'] = blueprintReadAnswer({ road: LONG })
    const wide = await s.run('view_draft', { name: 'road', blueprint: true, picture: 'top' })
    assert.equal(wide.isError, true)
    assert.match(wide.content, /That is 300×1×3; one picture shows at most 256 blocks on a side\. Give x1 and x2 \(counted from 0 at its lowest corner\) to look at a part, for instance x1: 0, x2: 255\.$/)
    // No cells read yet: only the size was asked
    assert.deepEqual(s.game.callsOf('blueprint.read'), [{ name: 'road', cells: false }])
    const part = await s.run('view_draft', { name: 'road', blueprint: true, picture: 'top', x1: 200, x2: 299 })
    assert.equal(part.isError, undefined, part.content)
    assert.deepEqual(s.game.callsOf('blueprint.read').at(-1), { name: 'road', from: { x: 200, y: 0, z: 0 }, to: { x: 299, y: 0, z: 2 } })
    assert.ok(part.content.includes('- 150× minecraft:wool/11'), part.content)
    assert.ok(part.content.includes('- 150× minecraft:wool/14'), part.content)
    // Without a picture: the drawing in characters shows at most 128 columns at a time and says how to ask for the
    // rest
    const text = await s.run('view_draft', { name: 'road', blueprint: true })
    assert.equal(text.isError, undefined, text.content)
    assert.match(text.content, /Only x 0 to 127 is drawn of x 0 to 299: give x1 and x2 for the rest\./)
  })

  it("Something is wrong on the game's side while viewing a blueprint: no such blueprint and not connected to the game are both stated truthfully; when the model can't see pictures it gets the character drawing", async (t) => {
    const s = setup(t, { vision: true })
    s.game.handlers['blueprint.read'] = blueprintReadAnswer({ hut: HUT_PLAN })
    const missing = await s.run('view_draft', { name: 'nope', blueprint: true, picture: 'iso' })
    assert.deepEqual([missing.isError, missing.content.startsWith('bad_request: there is no blueprint named "nope"')], [true, true])
    // A draft of the same name doesn't count: without blueprint it is the draft, with it the blueprint on the server
    assert.equal((await s.run('view_draft', { name: 'hut' })).content, 'There is no draft named "hut". list_designs shows the ones there are.')
    s.game.connected = false
    const away = await s.run('view_draft', { name: 'hut', blueprint: true, picture: 'iso' })
    assert.equal(away.isError, true)
    assert.match(away.content, /^disconnected: bridge is not connected to the game server/)

    const blind = setup(t)
    blind.game.handlers['blueprint.read'] = blueprintReadAnswer({ hut: HUT_PLAN })
    const words = await blind.run('view_draft', { name: 'hut', blueprint: true, picture: 'iso' })
    assert.equal(words.isError, undefined, words.content)
    assert.equal(words.content.split('\n')[0], NO_VISION_NOTE)
    assert.match(words.content, /\ny=3:\nBBBBB\n/)
  })

  it("Viewing an image the owner uploaded: small ones are enlarged until they are clear, transparent parts get a grey and white checkerboard; when it can't see pictures it gets the size and the main colors", async (t) => {
    // 2×2: red top left, blue top right, transparent bottom left, red bottom right
    const png = encodePng({ width: 2, height: 2, rgba: Buffer.from([255, 0, 0, 255, 0, 0, 255, 255, 9, 9, 9, 0, 255, 0, 0, 255]) })
    const s = setup(t, { vision: true })
    s.design.images.save('flag', png)
    const res = await s.run('view_image', { name: 'flag' })
    assert.equal(res.isError, undefined, res.content)
    assert.equal(res.content, 'Image "flag": 2×2 pixels, shown enlarged 16× (32×32 px).\n25% of it is transparent (drawn as a grey and white checker).')
    assert.equal(res.images![0]!.label, 'the uploaded image "flag"')
    const p = pixelsOf(res.images![0]!.data)
    assert.deepEqual([p.width, p.height], [32, 32])
    assert.deepEqual([p.at(8, 8), p.at(24, 8), p.at(24, 24), p.at(8, 24)], [[255, 0, 0], [0, 0, 255], [255, 0, 0], [255, 255, 255]])
    assert.deepEqual([(await s.run('view_image', { name: 'nope' })).isError, (await s.run('view_image', { name: 'nope' })).content], [true, 'There is no image named "nope". list_designs shows the ones there are.'])

    const blind = setup(t)
    blind.design.images.save('flag', png)
    const words = await blind.run('view_image', { name: 'flag' })
    assert.deepEqual(words.content.split('\n'), [
      NO_VISION_NOTE,
      'Image "flag": 2×2 pixels.',
      '25% of it is transparent.',
      'Main colours: red 67%, blue 33%.',
      'A program can read every pixel with image(name) (see the "design" manual).',
    ])
  })
})
