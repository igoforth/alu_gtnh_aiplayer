// Blueprints: the body can build the frame of a building from Schematica's .schematic files. These are three tools:
// seeing which blueprints there are, comparing before starting, and starting the building task.
// Only build_blueprint is offered to the model: listing blueprints is part of list_designs (design.ts), and
// check_blueprint is a library function (called from programs; it also runs when the model calls it directly).
// What a blueprint looks like (pictures, 3D preview) uses the same set as drafts: readPlanCells reads the blueprint's
// blocks into a box, which both view_draft (blueprint: true) and the panel use.

import type { BlueprintEntry, BlueprintKind, BlueprintPlacement } from '../bridge/protocol.ts'
import { DRAFT_MAX_SIDE, blockCount, materialsOf } from '../design/index.ts'
import { GridError, gridFromBlocks, isAir, kindKey } from '../render/index.ts'
import type { BlockKind, GridBox, VoxelGrid } from '../render/index.ts'
import { compactJson, formatBlueprintCheck, formatBlueprintList, itemKey, nameOf } from './format.ts'
import { arr, bool, int, obj, pos, str } from './schema.ts'
import { dropoff, overflow, queue, startTask, supply, terrainTravel, safeTravel, type TravelOptions } from './tasks.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'

/**
 * Arguments shared by blueprint.check and the blueprint task: where the blueprint goes, which part of it to handle,
 * which blocks to deal with, and what may be dug away.
 */
const placementProps = {
  name: str('Blueprint name, as list_designs shows it.', { maxLength: 80 }),
  x: int('World x, y, z where the lowest corner of the blueprint (its smallest x, y and z) goes.'),
  y: int(undefined, { min: 0, max: 255 }),
  z: int(),
  x1: int('x1..x2, y1..y2 (layers), z1..z2: handle only this part, in world coordinates. Give both ends of a pair.'),
  x2: int(),
  y1: int(undefined, { min: 0, max: 255 }),
  y2: int(undefined, { min: 0, max: 255 }),
  z1: int(),
  z2: int(),
  only: arr('Handle only these blueprint blocks (block ids); spots the blueprint leaves empty are then ignored.', str(), { max: 64 }),
  skip: arr('Leave out these blueprint blocks (block ids).', str(), { max: 64 }),
  clear: arr(
    'What may be dug out when in the way: block ids, "natural" (plain terrain: dirt, grass, sand, gravel, snow, leaves), "plants" (whatever grows). Default: nothing is dug. Chests, machines, liquids and bedrock are never dug.',
    str(),
    { max: 64 },
  ),
}
const placementRequired = ['name', 'x', 'y', 'z']

/**
 * When the model writes "no restriction" as an empty list, treat it as not given: for the body, only: [] means "deal
 * with no block at all", which isn't what the model wants.
 * A name ending in ".schematic" (written like the file name) loses the extension: a blueprint's name doesn't have it.
 */
function withoutEmptyLists<T extends BlueprintPlacement>(input: T): T {
  const out = { ...input }
  if (typeof out.name === 'string') out.name = out.name.trim().replace(/\.schematic$/i, '')
  for (const key of ['only', 'skip', 'clear'] as const) {
    if (out[key]?.length === 0) delete out[key]
  }
  return out
}

/**
 * Blueprints on the server: the text for the model and the list for programs (shared by list_designs and the old name
 * list_blueprints).
 */
export async function blueprintListing(ctx: ToolContext): Promise<{ text: string; blueprints: BlueprintEntry[] }> {
  const res = await ctx.bridge.blueprintList()
  const blueprints = res.blueprints ?? []
  // There are only names, sizes and totals here: for what is inside (material list, every block) it points to
  // read_blueprint
  const pointer = blueprints.length > 0 ? '\nWhat is in one (its materials, its cells): the library function read_blueprint.' : ''
  return { text: `${formatBlueprintList(blueprints, res.folder)}${pointer}`, blueprints }
}

/**
 * An old name: not in the list offered to the model (merged into list_designs), but it still runs when a program or
 * an old note calls it.
 */
export const listBlueprints: Tool = {
  name: 'list_blueprints',
  description:
    'List the blueprints (Schematica .schematic files) on the server that you can build from: name, size and number of blocks. Files that cannot be read are listed with the reason.',
  inputSchema: obj({}),
  async run(ctx): Promise<ToolResult> {
    const listing = await blueprintListing(ctx)
    return { content: listing.text, data: { blueprints: listing.blueprints } }
  },
}

// ── What is in a blueprint (read_blueprint) ──

/** At most this many blocks per read (the limit of the body's blueprint.read; drafts follow the same number). */
export const BLUEPRINT_READ_MAX_CELLS = 262_144
const MATERIALS_SHOWN = 40

interface Corner {
  x: number
  y: number
  z: number
}

/** The data read_blueprint gives programs: blueprints on the server and its own drafts have the same shape. */
export interface BlueprintData {
  name: string
  /** Which one was read: a blueprint on the server, or a draft on the brain's side. */
  source: 'server' | 'draft'
  size: Corner
  blocks: number
  /**
   * Materials of the whole blueprint, most numerous first. byHand: why the body doesn't place it and a person has to
   * (drafts don't have this: it is only known after publishing).
   */
  materials: { id: string; meta: number; name?: string; count: number; item?: { id: string; meta?: number }; byHand?: string }[]
  /**
   * Below are the blocks in the box from..to (absent when they weren't read): the box starts at (x, y, z) in the
   * blueprint, palette[cells[(dy * sz + dz) * sx + dx]] is the block at that position, and palette[0] is empty.
   */
  x?: number
  y?: number
  z?: number
  sx?: number
  sy?: number
  sz?: number
  palette?: { id: string; meta: number; name?: string }[]
  cells?: number[]
}

const kindName = (k: { id: string; meta?: number; name?: string }): string | undefined => nameOf({ id: k.id, meta: k.meta ?? 0, name: k.name })

export function materialLine(m: BlueprintData['materials'][number]): string {
  const name = kindName(m)
  const placed = m.item ? ` (placed with ${kindName(m.item) ? `${kindName(m.item)} ` : ''}[${itemKey({ id: m.item.id, meta: m.item.meta ?? 0 })}])` : ''
  return `- ${m.count}× ${name ? `${name} ` : ''}[${itemKey(m)}]${placed}${m.byHand ? ` — a player has to place it: ${m.byHand}` : ''}`
}

/** Expands a sequence of "index, run length" into one index per position. */
function expandRuns(runs: readonly number[], total: number): number[] {
  const cells = new Array<number>(total).fill(0)
  let at = 0
  for (let i = 0; i + 1 < runs.length && at < total; i += 2) {
    const count = Math.min(runs[i + 1]!, total - at)
    if (runs[i] !== 0) cells.fill(runs[i]!, at, at + count)
    at += count
  }
  return cells
}

/** A kind of block as the body returns it → how it looks in data. */
const kindOf = (k: BlueprintKind) => ({ id: k.id, meta: k.meta ?? 0, ...(k.name !== undefined ? { name: k.name } : {}) })

/**
 * The size and material list of a blueprint on the server (without the blocks), asking the body once (blueprint.read,
 * cells:false). Errors from the body are thrown as usual.
 */
export async function readPlanHead(bridge: ToolContext['bridge'], name: string): Promise<BlueprintData> {
  const head = await bridge.blueprintRead({ name, cells: false })
  return {
    name: head.name ?? name,
    source: 'server',
    size: head.size ?? { x: 0, y: 0, z: 0 },
    blocks: head.blocks ?? 0,
    materials: (head.materials ?? []).map((m) => ({ ...kindOf(m), count: m.count ?? 0, ...(m.item ? { item: m.item } : {}), ...(m.byHand !== undefined ? { byHand: m.byHand } : {}) })),
  }
}

/**
 * The widest that can be viewed at a time as a picture or 3D preview (blocks per side, the same limit as for drafts):
 * for larger blueprints one looks at a part. The picture stays within 1024 pixels, with at least one pixel per block.
 */
export const PLAN_PICTURE_MAX_SIDE = DRAFT_MAX_SIDE

/** A box inside the blueprint: both ends inclusive, counted from 0 at the blueprint's lowest corner. */
export interface PlanBox {
  x1: number
  x2: number
  y1: number
  y2: number
  z1: number
  z2: number
}

/**
 * The range given → the actual box in the blueprint: an end that isn't given goes to the edge, and what reaches
 * outside the blueprint is cropped (the same rule as x1..z2 for drafts).
 * Throws a GridError (with a message for the model, in English) when the ends are the wrong way round or the range is
 * entirely outside the blueprint.
 */
export function boxInPlan(size: Corner, box: GridBox): PlanBox {
  const range = (axis: 'x' | 'y' | 'z'): [number, number] => {
    const max = size[axis] - 1
    const lo = box[`${axis}1`] ?? 0
    const hi = box[`${axis}2`] ?? max
    if (lo > hi) throw new GridError(`${axis}1 (${lo}) is above ${axis}2 (${hi})`)
    if (hi < 0 || lo > max) throw new GridError(`${axis} ${lo} to ${hi} is outside the blueprint, which spans ${axis} 0 to ${max}`)
    return [Math.max(0, lo), Math.min(max, hi)]
  }
  const [x1, x2] = range('x')
  const [y1, y2] = range('y')
  const [z1, z2] = range('z')
  return { x1, x2, y1, y2, z1, z2 }
}

/** The size of a box. */
export function boxSize(b: PlanBox): Corner {
  return { x: b.x2 - b.x1 + 1, y: b.y2 - b.y1 + 1, z: b.z2 - b.z1 + 1 }
}

/**
 * Reads the blocks of a box in a blueprint (about the blueprint itself, independent of the world) into a box
 * (render's VoxelGrid), with origin as its lowest corner in the blueprint.
 * The body's blueprint.read gives at most 262144 blocks at a time: larger boxes are read in several parts by layers
 * (by rows and stretches when even one layer doesn't fit) and put together; reads is how many reads it took.
 * Errors from the body are thrown as usual (no such blueprint, not connected to the game); when its data doesn't
 * follow the agreed format a GridError is thrown.
 */
export async function readPlanCells(bridge: ToolContext['bridge'], name: string, box: PlanBox): Promise<{ grid: VoxelGrid; reads: number }> {
  const size = boxSize(box)
  const cells = new Uint16Array(size.x * size.y * size.z)
  const kinds: BlockKind[] = [{ id: 'minecraft:air', meta: 0 }]
  const index = new Map<string, number>()
  // How large a part to read at a time: whole rows first (x), then whole layers (z), then several layers (y), each
  // part within what can be read at once
  const xStep = Math.min(size.x, BLUEPRINT_READ_MAX_CELLS)
  const zStep = Math.min(size.z, Math.max(1, Math.floor(BLUEPRINT_READ_MAX_CELLS / xStep)))
  const yStep = Math.min(size.y, Math.max(1, Math.floor(BLUEPRINT_READ_MAX_CELLS / (xStep * zStep))))
  let reads = 0
  for (let y = box.y1; y <= box.y2; y += yStep) {
    for (let z = box.z1; z <= box.z2; z += zStep) {
      for (let x = box.x1; x <= box.x2; x += xStep) {
        const from = { x, y, z }
        const to = { x: Math.min(box.x2, x + xStep - 1), y: Math.min(box.y2, y + yStep - 1), z: Math.min(box.z2, z + zStep - 1) }
        const answer = await bridge.blueprintRead({ name, from, to })
        reads++
        const part = gridFromBlocks(answer, Number.MAX_SAFE_INTEGER)
        if (part.origin.x !== from.x || part.origin.y !== from.y || part.origin.z !== from.z || part.size.x !== to.x - x + 1 || part.size.y !== to.y - y + 1 || part.size.z !== to.z - z + 1) {
          throw new GridError(`the game answered with the part from (${part.origin.x}, ${part.origin.y}, ${part.origin.z}), ${part.size.x}×${part.size.y}×${part.size.z}, not the one asked for`)
        }
        // The palette of this part → the palette of the whole box (air is 0 in both)
        const remap = part.kinds.map((k) => {
          if (isAir(k)) return 0
          const key = kindKey(k)
          let at = index.get(key)
          if (at === undefined) {
            at = kinds.push({ id: k.id, meta: k.meta }) - 1
            index.set(key, at)
          }
          return at
        })
        const s = part.size
        for (let dy = 0; dy < s.y; dy++) {
          for (let dz = 0; dz < s.z; dz++) {
            const src = (dy * s.z + dz) * s.x
            const dst = ((y - box.y1 + dy) * size.z + (z - box.z1 + dz)) * size.x + (x - box.x1)
            for (let dx = 0; dx < s.x; dx++) cells[dst + dx] = remap[part.cells[src + dx]!]!
          }
        }
      }
    }
  }
  return { grid: { size, origin: { x: box.x1, y: box.y1, z: box.z1 }, kinds, cells }, reads }
}

/**
 * What is in a blueprint (the data of read_blueprint): for blueprints on the server the body is asked, drafts are
 * read from the brain's side. Returns an error result when it can't be provided.
 * cells: false gives only the size and material list (used by the panel's blueprints page). Errors from the body (no
 * such blueprint, wrong from/to) are thrown as usual.
 */
export async function blueprintData(src: { bridge: ToolContext['bridge']; design?: ToolContext['design'] }, i: { name: string; draft?: boolean; from?: Corner; to?: Corner; cells?: boolean }): Promise<BlueprintData | ToolResult> {
  const name = i.name.trim().replace(/\.schematic$/i, '')
  const part = i.from !== undefined || i.to !== undefined
  let data: BlueprintData
  if (i.draft === true) {
    if (!src.design) return fail('Writing programs and drafts is not set up on this brain.')
    const record = src.design.drafts.get(name)
    if (!record) return fail(`There is no draft named "${name}". list_designs shows the ones there are.`)
    const { draft } = record
    const design = src.design
    data = { name: draft.name, source: 'draft', size: draft.size, blocks: blockCount(draft), materials: materialsOf(draft).map((m) => ({ id: m.id, meta: m.meta, ...(design.nameOf(m) ? { name: design.nameOf(m)! } : {}), count: m.count })) }
    const from = i.from ?? { x: 0, y: 0, z: 0 }
    const to = { x: Math.min(i.to?.x ?? draft.size.x - 1, draft.size.x - 1), y: Math.min(i.to?.y ?? draft.size.y - 1, draft.size.y - 1), z: Math.min(i.to?.z ?? draft.size.z - 1, draft.size.z - 1) }
    if (from.x < 0 || from.y < 0 || from.z < 0 || to.x < from.x || to.y < from.y || to.z < from.z) {
      return fail(`"from" and "to" are positions inside the draft, counted from 0 at its lowest corner; it is ${draft.size.x}×${draft.size.y}×${draft.size.z} (x × y × z).`)
    }
    const [sx, sy, sz] = [to.x - from.x + 1, to.y - from.y + 1, to.z - from.z + 1]
    if (i.cells === false) {
      /* Only the material list is wanted */
    } else if (sx * sy * sz <= BLUEPRINT_READ_MAX_CELLS) {
      const cells: number[] = []
      for (let y = from.y; y <= to.y; y++) for (let z = from.z; z <= to.z; z++) for (let x = from.x; x <= to.x; x++) cells.push(draft.cells[x + (y * draft.size.z + z) * draft.size.x]!)
      Object.assign(data, { x: from.x, y: from.y, z: from.z, sx, sy, sz, palette: [{ id: 'minecraft:air', meta: 0 }, ...draft.kinds.map((k) => ({ id: k.id, meta: k.meta, ...(design.nameOf(k) ? { name: design.nameOf(k)! } : {}) }))], cells })
    } else if (part) {
      return fail(`That part is ${sx * sy * sz} cells; one read gives at most ${BLUEPRINT_READ_MAX_CELLS}. Give a smaller "from".."to".`)
    }
  } else {
    // First get only the material list and size; ask for the blocks when the whole blueprint fits into one read (or a
    // part was specified)
    data = await readPlanHead(src.bridge, name)
    const size = data.size
    if (i.cells !== false && (part || size.x * size.y * size.z <= BLUEPRINT_READ_MAX_CELLS)) {
      // More than can be read at once, or from/to written wrongly: the body's own words say it clearly (handed back
      // as an error result as usual)
      const body = await src.bridge.blueprintRead({ name, ...(i.from ? { from: i.from } : {}), ...(i.to ? { to: i.to } : {}) })
      const [sx, sy, sz] = [body.sx ?? 0, body.sy ?? 0, body.sz ?? 0]
      Object.assign(data, { x: body.x ?? 0, y: body.y ?? 0, z: body.z ?? 0, sx, sy, sz, palette: (body.palette ?? []).map(kindOf), cells: expandRuns(body.runs ?? [], sx * sy * sz) })
    }
  }
  return data
}

export const readBlueprint: Tool = {
  name: 'read_blueprint',
  brief: '{name, draft?, from?, to?}: what a blueprint (or your draft) holds -> size, materials[{id, meta, name, count, byHand}], palette[], cells[]',
  description:
    'What a blueprint holds, whatever the world looks like: its size, every kind of block in it with its count (and which kinds a player has to place by hand), and its cells. "name" is a blueprint on the server, or with "draft": true one of your drafts. In a program: data is { name, source, size, blocks, materials, x, y, z, sx, sy, sz, palette, cells }, where cells[(dy * sz + dz) * sx + dx] is an index into palette (palette[0] is air) for the box that starts at (x, y, z) inside the blueprint. One read gives at most 262144 cells: a bigger blueprint comes without cells unless "from" and "to" pick a part.',
  inputSchema: obj(
    {
      name: str('Blueprint name, as list_designs shows it.', { maxLength: 80 }),
      draft: bool('true: read your draft of this name instead of the blueprint on the server.'),
      from: pos('Cells of only this part: one corner inside the blueprint, counted from 0 at its lowest corner.'),
      to: pos('The opposite corner (included).'),
    },
    ['name'],
  ),
  async run(ctx, i: { name: string; draft?: boolean; from?: Corner; to?: Corner }): Promise<ToolResult> {
    const part = i.from !== undefined || i.to !== undefined
    const data = await blueprintData(ctx, i)
    if ('content' in data) return data
    const { size } = data
    const byHand = data.materials.filter((m) => m.byHand !== undefined).reduce((n, m) => n + m.count, 0)
    const lines = [
      `${data.source === 'draft' ? 'Draft' : 'Blueprint'} "${data.name}"${data.source === 'draft' ? ' (on the brain, not published)' : ' (on the server)'}: ${size.x}×${size.y}×${size.z} (x × y × z), ${data.blocks} block(s) of ${data.materials.length} kind(s)${byHand > 0 ? `, ${byHand} of them for a player to place by hand` : ''}.`,
      'Materials, for the whole of it:',
      ...data.materials.slice(0, MATERIALS_SHOWN).map(materialLine),
      ...(data.materials.length > MATERIALS_SHOWN ? [`- … and ${data.materials.length - MATERIALS_SHOWN} more kinds (${data.materials.slice(MATERIALS_SHOWN).reduce((n, m) => n + m.count, 0)} blocks): every kind is in the result data (data.materials)`] : []),
      ...(data.source === 'draft' ? ['Which kinds the body cannot place by itself is known once the draft is published (check_blueprint, or read_blueprint without "draft").'] : []),
      data.cells
        ? `Its cells${part ? ` from (${data.x},${data.y},${data.z}), ${data.sx}×${data.sy}×${data.sz}` : ''} are in the result data, for a program (data.palette, data.cells).`
        : `It has ${size.x * size.y * size.z} cells, more than one read gives (${BLUEPRINT_READ_MAX_CELLS}), so no cells came with this: give "from" and "to" (corners inside the blueprint, counted from 0) to read them a part at a time, for instance a few layers.`,
    ]
    return { content: lines.join('\n'), data, keepWhole: true }
  },
}

export const checkBlueprint: Tool = {
  name: 'check_blueprint',
  brief: '{name, x, y, z, ...as build_blueprint}: the world against a blueprint, nothing changed -> done, toPlace, byHand, blocked, materials[]',
  description:
    'Compare the world with a blueprint set down at x, y, z, changing nothing: what is already in place, the materials needed and how many you carry, what a player must place by hand, and what is in the way. Run it before build_blueprint with the same arguments.',
  inputSchema: obj(placementProps, placementRequired),
  async run(ctx, i: BlueprintPlacement) {
    // Include bot: its dimension is used, and materials has how many it carries
    const placement = withoutEmptyLists(i)
    const res = await ctx.bridge.blueprintCheck({ ...placement, bot: ctx.botName })
    if (typeof res.cells !== 'number') return fail(`unexpected blueprint.check result: ${compactJson(res)}`)
    // data: the body's unchanged answer (blueprint.check), for programs
    return { content: formatBlueprintCheck(res, { clearGiven: placement.clear !== undefined }), data: res }
  },
}

export const buildBlueprint: Tool = {
  name: 'build_blueprint',
  description:
    'Build what a blueprint draws (task): digs out what "clear" allows, then places the blueprint blocks from the bottom up, taking them from your inventory and "supply". At most 64×64 columns per task (x1..z2 take a part). check_blueprint, a library function, takes the same arguments and shows beforehand what would be placed, dug and left. Details: blueprint manual.',
  inputSchema: obj(
    {
      ...placementProps,
      supply: supply('building blocks'),
      ...terrainTravel,
      dropoff,
      overflow,
      queue,
    },
    placementRequired,
  ),
  async run(ctx, i: BlueprintPlacement & TravelOptions & { supply?: unknown[]; dropoff?: unknown[]; overflow?: string; queue?: boolean }) {
    // Whether the range is complete and within 64×64 is for the body to judge (only it knows how large the blueprint
    // is), and its words go back to the model unchanged
    const { queue: q, ...params } = withoutEmptyLists(i)
    return startTask(ctx, { type: 'blueprint', ...params, ...safeTravel(i) }, q)
  },
}
