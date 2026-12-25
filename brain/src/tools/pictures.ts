// Looking at pictures: drawing a place in the world as a rough picture (view_area), and looking at images the owner
// uploaded (view_image); pictures of drafts are view_draft in design.ts.
// Pictures all travel in the tool result's images, and the layer above decides in one place whether the model gets to
// see them (it has to be able to see images, and they are attached only during this turn).
// When the model can't see images, the same tools still return the text: sizes, legend, a layer-by-layer summary.
// Both are marked with picture: they are in the tool list only when the model can see images; when it can't, they are
// listed in the library index (called from programs for the text and data),
// and the model calling them directly runs them too.

import { boxPieces, pieceCount } from './reach.ts'
import { firstPersonView } from './first-person.ts'
import { BridgeError } from '../bridge/protocol.ts'
import type { PlayerInfo } from '../bridge/protocol.ts'
import { decodePng } from '../design/index.ts'
import { blockColors } from '../packdata/index.ts'
import { blockColorName } from '../packdata/blocks.ts'
import { gameName } from '../packdata/names.ts'
import type { BlockColor, PackData } from '../packdata/index.ts'
import {
  AREA_MAX_SIDE,
  BlockLooks,
  CORNERS,
  GridError,
  Raster,
  SIDES,
  UNLOADED_ID,
  blocksOfGrid,
  colorName,
  cropGrid,
  encodePng,
  gridFromBlocks,
  layerLines,
  legendLines,
  renderView,
  withMarkers,
} from '../render/index.ts'
import type { BlockKind, Corner, Marker, NameOf, Picture, RGB, Side, ViewSpec, VoxelGrid } from '../render/index.ts'
import { int, must, obj, str } from './schema.ts'
import { boxProps } from './tasks.ts'
import { ToolFailure, fail } from './types.ts'
import type { Tool, ToolContext, ToolImage, ToolResult } from './types.ts'

export const VIEWS = ['iso', 'top', 'side', 'layer'] as const
const FROM = [...CORNERS, ...SIDES]

/** The sentence at the start of a result with pictures when the model can't see images. */
export const NO_VISION_NOTE =
  'No picture is attached: the model you are running on cannot see pictures (your owner can pick a model that can on the panel). What follows is a description in words.'

/** The sentence that follows both a picture and its text description: this is a schematic. */
export const SCHEMATIC_NOTE =
  'This is a schematic drawing made from block colours, not what the game looks like. Use it for shape, layout and looks; for exact ids, counts and positions trust the query tools.'

export function canSee(ctx: ToolContext): boolean {
  return ctx.canSeeImages?.() === true
}

// The lookup table "what it looks like" is built once per block color table, and so is the one for names
const looksCache = new WeakMap<object, BlockLooks>()
const namesCache = new WeakMap<object, Map<string, BlockColor>>()

export function looksForTable(table: readonly BlockColor[]): BlockLooks {
  let looks = looksCache.get(table)
  if (!looks) {
    looks = new BlockLooks(table)
    looksCache.set(table, looks)
  }
  return looks
}

export function looksFor(packdata: PackData | undefined): BlockLooks {
  return looksForTable(blockColors(packdata))
}

/** A block's display name: the item table's when it has one, otherwise from the block color table. */
export function blockNames(packdata: PackData | undefined): NameOf {
  const table = blockColors(packdata)
  let names = namesCache.get(table)
  if (!names) {
    names = new Map()
    for (const row of table) if ((row.name || row.en) && !names.has(`${row.id}/${row.meta}`)) names.set(`${row.id}/${row.meta}`, row)
    namesCache.set(table, names)
  }
  const rows = names
  return (kind: BlockKind) => {
    const item = packdata?.items?.get(kind.id, kind.meta)
    if (item) return gameName(item)
    const row = rows.get(`${kind.id}/${kind.meta}`)
    return row ? blockColorName(row) : undefined
  }
}

/**
 * "How to look" as the model says it → which kind of picture to draw. When it is written wrongly a ToolFailure is
 * thrown that says how to write it.
 * layerOf: turns the layer the model gave into a layer of the box (in the world it is a y coordinate, in a draft
 * simply the layer number).
 */
export function viewSpec(i: { view?: string; from?: string; layer?: number }, grid: VoxelGrid, layerOf: (layer: number) => number): ViewSpec {
  const view = (i.view ?? 'iso') as (typeof VIEWS)[number]
  if (view === 'top') return { view: 'top' }
  if (view === 'layer') {
    const lowest = grid.origin.y
    if (i.layer === undefined) throw new ToolFailure(`For a layer picture give "layer": the y of the layer to look at (${lowest} to ${lowest + grid.size.y - 1} here).`)
    const index = layerOf(i.layer)
    if (index < 0 || index >= grid.size.y) throw new ToolFailure(`Layer ${i.layer} is outside: the layers here are ${lowest} to ${lowest + grid.size.y - 1}.`)
    return { view: 'layer', layer: index }
  }
  if (view === 'side') {
    if (i.from !== undefined && !(SIDES as readonly string[]).includes(i.from)) throw new ToolFailure(`For a side picture "from" is the side you stand on: ${SIDES.join(', ')}.`)
    return { view: 'side', from: (i.from as Side | undefined) ?? 'south' }
  }
  if (i.from !== undefined && !(CORNERS as readonly string[]).includes(i.from)) throw new ToolFailure(`For an iso picture "from" is the corner you look from: ${CORNERS.join(', ')}.`)
  return { view: 'iso', from: (i.from as Corner | undefined) ?? 'southeast' }
}

/** Which kind of picture this is, in one sentence. */
export function viewWords(spec: ViewSpec, grid: VoxelGrid): string {
  switch (spec.view) {
    case 'iso':
      return `iso view from the ${spec.from} corner`
    case 'top':
      return 'top view (north up)'
    case 'side':
      return `side view from the ${spec.from}`
    case 'layer':
      return `layer y=${grid.origin.y + spec.layer} from above (north up)`
  }
}

export const VIEW_PARAMS = {
  view: str('"iso": from above one corner, three faces of everything (default); "top": straight down, north up; "side": level, from one side; "layer": one horizontal layer from above.', { enum: [...VIEWS] }),
  from: str('Where you look from. iso: a corner (default southeast). side: the side you stand on (default south).', { enum: FROM }),
}

/** A rough picture together with the box it was drawn from (for the panel's 3D preview). */
export function toImage(picture: Picture, label: string, grid: VoxelGrid): ToolImage {
  return { label, mediaType: 'image/png', data: picture.png, blocks: blocksOfGrid(grid) }
}

/**
 * A tool result with pictures. The pictures are always included (the layer above keeps a copy for the panel, and
 * gives them to the model only when it can see images);
 * when the model can't see images, it says so at the very start and adds fallback: the part of the text that is only
 * useful without pictures.
 */
export function pictureResult(ctx: ToolContext, text: string[], image: ToolImage, fallback: () => string[] = () => []): ToolResult {
  if (canSee(ctx)) return { content: text.join('\n'), images: [image], keepWhole: true }
  return { content: [NO_VISION_NOTE, ...text, ...fallback()].join('\n'), images: [image], keepWhole: true }
}

// ── view_area ──

interface AreaInput {
  x1?: number
  y1?: number
  z1?: number
  x2?: number
  y2?: number
  z2?: number
  radius?: number
  view?: string
  from?: string
  layer?: number
}

const AREA_DEFAULT_RADIUS = 12
const AREA_MAX_RADIUS = Math.floor((AREA_MAX_SIDE - 1) / 2)
const MARKED_PLAYERS_MAX = 4
/** When the box is too large, the result writes out the coordinates of at most this many pieces. */
const PIECES_LISTED = 16

export const viewArea: Tool = {
  name: 'view_area',
  picture: true,
  brief: '{x1..z2 | radius?}: a box of the world in words, layer by layer -> kinds[]',
  description:
    `Inspect actual world blocks. view "eyes": low-res first-person reconstruction from your current eye/aim, not a client screenshot; no entities or exact machine shapes. Other views: block-colour schematics, corners or nearby radius, at most ${AREA_MAX_SIDE} per side.`,
  inputSchema: obj({
    ...boxProps,
    radius: int(`Without corners: how far to look around yourself, in blocks each way (default ${AREA_DEFAULT_RADIUS}).`, { min: 0, max: AREA_MAX_RADIUS }),
    ...VIEW_PARAMS,
    view: str('eyes: actual eye/aim, radius 0–31, no corners/from/layer. iso (default): corner schematic; top: down; side: level; layer: one horizontal layer.', { enum: ['eyes', ...VIEWS] }),
    layer: int('For view "layer": the y of the layer.', { min: 0, max: 255 }),
  }),
  async run(ctx, i: AreaInput): Promise<ToolResult | string> {
    if (i.view === 'eyes') {
      const result = await firstPersonView(ctx, i)
      if (!result.isError && !canSee(ctx)) result.content = `${NO_VISION_NOTE}\n${result.content}`
      return result
    }
    if (i.radius !== undefined && i.radius < 2) return fail('Schematic radius must be >= 2; view:"eyes" also supports radius 0 or 1.')
    const corners = [i.x1, i.y1, i.z1, i.x2, i.y2, i.z2]
    const given = corners.filter((v) => v !== undefined).length
    if (given !== 0 && given !== 6) return fail('Give all of x1, y1, z1, x2, y2, z2 (two opposite corners), or none of them to look around yourself.')

    // Where it is itself: the center when no range was given; with a range given, used to mark itself on the picture
    const status = await ctx.bridge.botStatus(ctx.botName).catch((e: unknown) => {
      if (e instanceof BridgeError && given === 6 && (e.code === 'offline' || e.code === 'not_found')) return undefined
      throw e
    })
    const me = status?.online === true ? status : undefined
    let box: { x1: number; y1: number; z1: number; x2: number; y2: number; z2: number }
    if (given === 6) {
      box = { x1: i.x1!, y1: i.y1!, z1: i.z1!, x2: i.x2!, y2: i.y2!, z2: i.z2! }
    } else {
      const at = me?.block ?? (me?.pos ? { x: Math.floor(me.pos.x), y: Math.floor(me.pos.y), z: Math.floor(me.pos.z) } : undefined)
      if (!at) return fail('You are not in the game world, so there is no "around you": give x1, y1, z1, x2, y2, z2.')
      const r = i.radius ?? AREA_DEFAULT_RADIUS
      // Keep a few layers below its feet so the ground is visible, and look further up: what is above the ground is
      // what matters
      box = { x1: at.x - r, z1: at.z - r, x2: at.x + r, z2: at.z + r, y1: Math.max(0, at.y - 3), y2: Math.min(255, at.y + Math.max(8, r)) }
    }
    const sides = [Math.abs(box.x2 - box.x1) + 1, Math.abs(box.y2 - box.y1) + 1, Math.abs(box.z2 - box.z1) + 1]
    if (sides.some((n) => n > AREA_MAX_SIDE)) {
      // Say truthfully how many pieces it takes and write out the two corners of each: they can be looked at one by
      // one without trial and error
      const parts = { length: pieceCount(box, AREA_MAX_SIDE) }
      const shown = boxPieces(box, AREA_MAX_SIDE, PIECES_LISTED)
      return fail(
        `The box is ${sides[0]}×${sides[1]}×${sides[2]} (x × y × z); one picture covers at most ${AREA_MAX_SIDE} on each side, so this box is ${parts.length} pictures: ` +
          `${shown.map((p) => `(${p.x1}, ${p.y1}, ${p.z1})–(${p.x2}, ${p.y2}, ${p.z2})`).join('; ')}${parts.length > shown.length ? `; … ${parts.length - shown.length} more in the same pattern` : ''}.`,
      )
    }

    const raw = await ctx.bridge.worldBlocks(me?.dim !== undefined ? { ...box, dim: me.dim } : box)
    let area: ReturnType<typeof gridFromBlocks>
    try {
      area = gridFromBlocks(raw)
    } catch (e) {
      if (e instanceof GridError) return fail(`The game server answered with block data that cannot be used: ${e.message}.`)
      throw e
    }
    const spec = viewSpec(i, area, (y) => y - area.origin.y)

    const o = area.origin
    const s = area.size
    // Mark itself and other players in range (in the same dimension and standing in this box)
    const inside = (p: { x: number; y: number; z: number }): boolean =>
      Math.floor(p.x) >= o.x && Math.floor(p.x) < o.x + s.x && Math.floor(p.z) >= o.z && Math.floor(p.z) < o.z + s.z && Math.floor(p.y) >= o.y - 1 && Math.floor(p.y) < o.y + s.y
    const markers: Marker[] = []
    if (me?.pos && inside(me.pos)) markers.push({ name: ctx.botName, who: 0, x: me.pos.x, y: me.pos.y, z: me.pos.z })
    if (me) {
      const info = await ctx.bridge.serverInfo().catch(() => undefined)
      const others = (info?.players ?? []).filter((p: PlayerInfo) => p.name !== ctx.botName && p.pos !== undefined && (p.dim ?? 0) === (me.dim ?? 0) && inside(p.pos))
      for (const p of others.slice(0, MARKED_PLAYERS_MAX)) markers.push({ name: p.name, who: 1, x: p.pos!.x, y: p.pos!.y, z: p.pos!.z })
    }
    const grid = withMarkers(area, markers).grid
    const where = `x ${o.x}..${o.x + s.x - 1}, y ${o.y}..${o.y + s.y - 1}, z ${o.z}..${o.z + s.z - 1}`
    const looks = looksFor(ctx.packdata)
    const names = blockNames(ctx.packdata)
    const picture = renderView(grid, looks, spec, { title: me?.dim !== undefined ? `The world (dimension ${me.dim})` : 'The world' })
    const empty = picture.legend.every((e) => e.look.marker)
    const text = [
      `${canSee(ctx) ? 'Picture of' : 'Area'} ${where} (${s.x}×${s.y}×${s.z} blocks)${canSee(ctx) ? `: ${viewWords(spec, area)}, ${picture.width}×${picture.height} px, 1 block = ${picture.cell} px` : ''}.`,
      ...(area.unloaded > 0 ? [`${area.unloaded} of its cells are in chunks that are not loaded; go closer to see them.`] : []),
      ...(empty ? ['There is nothing but air in it.'] : [`${spec.view === 'layer' ? 'In that layer' : 'In it'} (most common first):`, ...legendLines(picture.legend, names)]),
      SCHEMATIC_NOTE,
    ]
    const result = pictureResult(
      ctx,
      text,
      toImage(picture, `${viewWords(spec, area)} of the world at ${where}`, grid),
      () => (empty ? [] : ['Layer by layer, from the bottom up:', ...layerLines(spec.view === 'layer' ? cropGrid(area, { y1: spec.layer, y2: spec.layer }) : area, names)]),
    )
    // data, for programs: which box was looked at and how many of each kind of block are in it (read_blocks tells
    // what each cell is)
    const kinds = picture.legend.filter((e) => !e.look.marker && e.kind.id !== UNLOADED_ID).map((e) => ({ id: e.kind.id, meta: e.kind.meta, ...(names(e.kind) ? { name: names(e.kind) } : {}), count: e.count }))
    return { ...result, data: { x: o.x, y: o.y, z: o.z, sx: s.x, sy: s.y, sz: s.z, unloaded: area.unloaded, kinds } }
  },
}

// ── view_image ──

/**
 * Small images are enlarged so that the longest side has at least this many pixels before the model sees them (pixel
 * art has only a few dozen, too small to make out); each pixel becomes a whole number of pixels, so it isn't blurred.
 */
const IMAGE_SHOW_SIDE = 384
const CHECKER: [RGB, RGB] = [
  [255, 255, 255],
  [224, 224, 224],
]

/**
 * An image the owner uploaded → a PNG for the model: enlarged until it is legible, with a gray and white checkerboard
 * under transparent parts.
 */
export function showableImage(png: Buffer): { png: Buffer; width: number; height: number; scale: number; transparent: number; colors: string[] } {
  const image = decodePng(png)
  const { width, height, rgba } = image
  const scale = Math.max(1, Math.min(16, Math.floor(IMAGE_SHOW_SIDE / Math.max(width, height))))
  const out = new Raster(width * scale, height * scale)
  const tally = new Map<string, number>()
  let transparent = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const at = (y * width + x) * 4
      const alpha = rgba[at + 3]! / 255
      const color: RGB = [rgba[at]!, rgba[at + 1]!, rgba[at + 2]!]
      if (alpha < 0.5) transparent++
      else tally.set(colorName(color), (tally.get(colorName(color)) ?? 0) + 1)
      if (alpha < 1) {
        // A gray and white checkerboard under transparent parts, 4 original pixels per square
        const under = CHECKER[(Math.floor(x / 4) + Math.floor(y / 4)) % 2]!
        out.fillRect(x * scale, y * scale, scale, scale, under)
      }
      if (alpha > 0) out.fillRect(x * scale, y * scale, scale, scale, color, alpha)
    }
  }
  const opaque = width * height - transparent
  const colors = [...tally.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([name, n]) => `${name} ${Math.max(1, Math.round((n / Math.max(1, opaque)) * 100))}%`)
  return { png: encodePng(out), width: out.width, height: out.height, scale, transparent, colors }
}

export const viewImage: Tool = {
  name: 'view_image',
  picture: true,
  brief: '{name}: an uploaded image in words -> width, height, colors[]',
  description:
    'Look at an image your owner uploaded on the panel (list_designs shows which there are). Small images are enlarged so you can see them. A program reads its pixels with image(name).',
  inputSchema: obj({ name: must(str('Image name, as list_designs shows it.', { maxLength: 60 })) }),
  async run(ctx, i: { name: string }): Promise<ToolResult | string> {
    if (!ctx.design) return fail('Images are not set up on this brain.')
    const name = i.name.trim()
    const info = ctx.design.images.list().find((image) => image.name === name)
    const png = info ? ctx.design.images.png(name) : undefined
    if (!info || !png) return fail(`There is no image named "${name}". list_designs shows the ones there are.`)
    const shown = showableImage(png)
    const pixels = info.width * info.height
    const text = [
      `Image "${name}": ${info.width}×${info.height} pixels${canSee(ctx) && shown.scale > 1 ? `, shown enlarged ${shown.scale}× (${shown.width}×${shown.height} px)` : ''}.`,
      ...(shown.transparent > 0 ? [`${Math.round((shown.transparent / pixels) * 100)}% of it is transparent${canSee(ctx) ? ' (drawn as a grey and white checker)' : ''}.`] : []),
    ]
    const result = pictureResult(
      ctx,
      text,
      { label: `the uploaded image "${name}"`, mediaType: 'image/png', data: shown.png },
      () => [`Main colours: ${shown.colors.join(', ') || 'none (all transparent)'}.`, 'A program can read every pixel with image(name) (see the "design" manual).'],
    )
    // data: size, share of transparent pixels (0–1), main colors ("color name percentage"). A program reads the
    // individual pixels itself with image(name)
    return { ...result, data: { name, width: info.width, height: info.height, transparent: shown.transparent / pixels, colors: shown.colors } }
  },
}
