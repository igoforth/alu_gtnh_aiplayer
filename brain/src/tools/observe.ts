import { boxPieces, pieceCount } from './reach.ts'
import type { BlockInfo, BlockPos, EntityInfo, MultipartPart, WiringNetwork, WiringPiece, ProbeCandidate, ProbeNeeds, StackInfo, StacksResult } from '../bridge/protocol.ts'
import {
  compactJson,
  COVER_NOTE,
  coverText,
  dimName,
  equipmentLines,
  feedsText,
  formatContainer,
  formatEntities,
  formatPlayerView,
  formatPos,
  formatScan,
  formatStatus,
  formatTerrainSummary,
  holdsCoverItems,
  itemKey,
  mergeItems,
  nameOf,
  protectionText,
  signText,
  tanksText,
  taskFiltersWritten,
  turnsText,
} from './format.ts'
import { guideNote, itemOfBlock } from './guide.ts'
import { gameName } from '../packdata/names.ts'
import { methodNoteForMachine } from './methods.ts'
import { answered, refusal, unlessRefused } from './refusals.ts'
import { arr, bool, int, must, obj, str } from './schema.ts'
import { DEFAULT_RESULT_MAX_CHARS, ToolFailure, fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'
import { AT, lookFrom } from './where.ts'
import type { At } from './where.ts'
import { errorText } from '../util.ts'
import { gtFluidUnitNote } from './unit-notes.ts'

// Limits of the methods in the protocol
export const SCAN_MAX_SIDE = 64
export const FIND_MAX_RADIUS = 48
/**
 * How far the body sees containers at a time in each direction; when list_containers or list_stock is given more (a
 * base, BASE_RADIUS), it is cut into pieces this large that are each looked at once.
 */
export const CONTAINERS_MAX_RADIUS = 32
export const ENTITIES_MAX_RADIUS = 64
/** How many kinds of things look_around lists per container (just a summary). */
const LOOK_KINDS = 3

/** Coordinates of the block at the bot's feet. Ends with a ToolFailure when it isn't online. */
export async function botBlock(ctx: ToolContext): Promise<BlockPos & { dim?: number }> {
  const status = await ctx.bridge.botStatus(ctx.botName)
  if (!status.online) throw new ToolFailure(`${ctx.botName} is offline; it must be brought online first`)
  const p = status.block ?? status.pos
  if (!p) throw new ToolFailure('your status has no position')
  const out: BlockPos & { dim?: number } = { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
  if (status.dim !== undefined) out.dim = status.dim
  return out
}

/** The one-line description shared by world.block and bot.probe. */
function describeBlock(pos: BlockPos, b: BlockInfo, self?: string): string {
  if (b.loaded === false || typeof b.id !== 'string') {
    return `${formatPos(pos)}: unknown: that chunk is not loaded (nobody is near it), so it can only be read from nearer.`
  }
  const flags = (['air', 'solid', 'liquid', 'replaceable', 'tileEntity', 'inventory'] as const).filter((k) => b[k] === true)
  let s = `${formatPos(pos)}: ${b.id}${b.meta ? `/${b.meta}` : ''}`
  const name = nameOf(b, { block: true })
  if (name) s += ` "${name}"`
  if (flags.length > 0) s += ` [${flags.join(', ')}]`
  if (typeof b.hardness === 'number') s += ` hardness ${b.hardness}${b.hardness < 0 ? ' (unbreakable)' : ''}`
  // What its fluid tanks hold now and the covers on its sides (those that hold things say what is in them)
  const tanks = tanksText(b.tanks)
  if (tanks) s += `\n${tanks}`
  for (const cover of b.covers ?? []) s += `\n${coverText(cover, 40)}`
  if (holdsCoverItems(b)) s += `\n${COVER_NOTE}`
  if (b.parts && b.parts.length > 0) s += `\nmultipart: ${b.parts.map(multipartPartText).join('; ')}`
  for (const piece of b.wiring ?? []) s += `\n${wiringPieceText(piece)}`
  // What feeds it by itself, and who uses it now and who waits (any block with a screen is used in turns)
  const feeds = feedsText(b.feeds)
  if (feeds) s += `\n${feeds}`
  const turns = turnsText(b.turns, self)
  if (turns) s += `\n${turns}`
  if (b.sign) s += `\nThe sign reads ${signText(b.sign)}.`
  if (b.orientation) s += `\nFront: ${b.orientation.front}; stored in ${b.orientation.source}. Placing: ${b.orientation.placement}.`
  return s
}

function multipartPartText(p: MultipartPart): string {
  const what = p.id !== undefined ? `${nameOf(p) ?? p.name} [${itemKey({ id: p.id, meta: p.meta ?? 0 })}]` : (nameOf(p) ?? p.name)
  let s = what
  if (p.side) s += ` on ${p.side}`
  if (p.facing) s += `, facing ${p.facing}`
  if (typeof p.signal === 'number') s += ` (signal ${p.signal}/15)`
  return s
}

/** One piece of a network in a block: what it is and the sides it is joined on. */
function wiringPieceText(p: WiringPiece): string {
  const sides = p.joined.map((side) => (p.notes?.[side] ? `${side} (${p.notes[side]})` : side))
  const parts = Object.entries(p.parts ?? {}).map(([face, name]) => `${name} on its ${face} face`)
  return `${p.name} (${p.kind}): ${sides.length > 0 ? `joined ${sides.join(', ')}` : 'joined on no side'}${parts.length > 0 ? `; ${parts.join(', ')}` : ''}${p.detail ? ` [${p.detail}]` : ''}${p.idle ? '; the network does not serve it now (no power or no channel)' : ''}`
}

function more(n: number | undefined): string {
  return n !== undefined && n > 0 ? `; ${n} more not listed` : ''
}

/** One traced network as lines: its size, what it reaches, and where it is not joined. */
function wiringNetworkLines(n: WiringNetwork): string[] {
  const names = n.names.map((k) => `${k.count}× ${k.name}`).join(', ')
  const sig = n.signal !== undefined ? ` Signal: ${n.signal.min === n.signal.max ? `${n.signal.min}` : `${n.signal.min}–${n.signal.max}`}/15.` : ''
  const lines = [
    `${n.kind}: ${n.pieces} piece(s) joined together (${names}), from ${formatPos(n.min)} to ${formatPos(n.max)}, ${n.branches} branch point(s).${sig}${n.idle ? ` ${n.idle} of them the network does not serve now (no power or no channel).` : ''}`,
  ]
  if (!n.whole) {
    lines.push(`NOT ALL OF IT: the walk stopped${n.beyond ? ` at its limit; it goes on at ${n.beyond.map(formatPos).join(', ')}${more(n.beyondNotListed)}` : ''}${n.unloaded ? `${n.beyond ? ', and' : ''} at chunks that are not loaded: ${n.unloaded.map(formatPos).join(', ')}${more(n.unloadedNotListed)}` : ''}. Ends and gaps past there are not in this answer.`)
  }
  if (n.devices && n.devices.length > 0) {
    const devs = n.devices.map((d) => `${d.name} at ${formatPos(d)}${d.note ? ` [${d.note}]` : ''}`)
    lines.push(`Devices in network: ${devs.join('; ')}${more(n.devicesNotListed)}`)
  }
  const ends = (n.ends ?? []).map((e) => `${e.name} ${e.onFace !== undefined ? `on the ${e.onFace} face of the piece at ${formatPos(e)}` : `at ${formatPos(e)} (entered on its ${e.face} face)`}${e.note ? ` [${e.note}]` : ''}`)
  lines.push(ends.length > 0 ? `Joined to: ${ends.join('; ')}${more(n.endsNotListed)}` : 'Joined to: nothing but its own pieces.')
  const gaps = (n.notJoined ?? []).map((g) => `${formatPos(g.a)} and ${formatPos(g.b)} (${g.side} of the first)${g.reachedAnotherWay ? ', though the second is reached along other pieces' : ''}${g.why ? `: ${g.why}` : ''}`)
  if (gaps.length > 0) lines.push(`Side by side but NOT joined (a = the first, b = the second): ${gaps.join('; ')}${more(n.notJoinedNotListed)}`)
  const open = (n.open ?? []).map((o) => `${formatPos(o)} ${o.side} to ${o.next}`)
  if (open.length > 0) lines.push(`Not joined to a block next to it that it could join: ${open.join('; ')}${more(n.openNotListed)}`)
  const loose = (n.loose ?? []).map((o) => `${formatPos(o)} ${o.side}${o.next ? ` (onto ${o.next})` : ''}`)
  if (loose.length > 0) lines.push(`Opened toward nothing that takes a join (a loose end left on that side): ${loose.join('; ')}${more(n.looseNotListed)}`)
  if (n.deadEnds && n.deadEnds.length > 0) lines.push(`Ends joined to nothing: ${n.deadEnds.map(formatPos).join(', ')}${more(n.deadEndsNotListed)}`)
  return lines
}

export const traceNetwork: Tool = {
  name: 'trace_network',
  description:
    'Follows a cable, pipe, conduit, redstone circuit or hopper chain from one block along its real joins (GregTech, EnderIO, ME, OpenComputers, ProjectRed, vanilla redstone, ExtraUtils timers, hoppers, BuildCraft, Logistics Pipes, IC2, essentia tubes, Galacticraft): pieces, devices, ends and unjoined gaps.',
  inputSchema: obj({
    x: must(int('x')),
    y: must(int('y', { min: 0, max: 255 })),
    z: must(int('z')),
    kind: str('Only this kind of a block that holds several, e.g. "item conduit".', { maxLength: 60 }),
    limit: int('Pieces to follow, default 1024.', { min: 1, max: 4096 }),
  }),
  async run(ctx, input: BlockPos & { kind?: string; limit?: number }): Promise<ToolResult> {
    const at = { x: input.x, y: input.y, z: input.z }
    const kind = input.kind?.trim()
    const trace = await unlessRefused(() => ctx.bridge.worldWiring({ bot: ctx.botName, ...at, ...(kind ? { kind } : {}), ...(input.limit !== undefined ? { limit: input.limit } : {}) }), (e) => e.code === 'unknown_method')
    if (!trace) return fail("The game server's mod is too old to follow networks. inspect_block with detail shows one block's saved data.")
    if (trace.loaded === false) return fail(`${formatPos(at)}: that chunk is not loaded (nobody is near it), so it can only be read from nearer.`)
    if (!trace.piece) return fail(`${formatPos(at)} is not a cable, pipe or conduit of a kind this reads. inspect_block says what the block is.`)
    const networks = trace.networks ?? []
    if (networks.length === 0) return fail(`No piece in the block at ${formatPos(at)} matches "${kind}". It holds: ${(trace.notTraced ?? []).join(', ')}.`)
    const lines = networks.flatMap(wiringNetworkLines)
    if (trace.notTraced && trace.notTraced.length > 0) lines.push(`Also in this block, not followed: ${trace.notTraced.join(', ')}.`)
    return { content: lines.join('\n'), data: trace }
  },
}

export const getStatus: Tool = {
  name: 'get_status',
  description:
    'Your current state: position, health, food, held item, inventory (merged per item, written as count× id or id/meta), current task and queue.',
  inputSchema: obj({}),
  async run(ctx) {
    const status = await ctx.bridge.botStatus(ctx.botName)
    // data: the state for programs (position, every inventory slot, …); the tasks' any-meta filters say so
    const tasks = { ...(status.task ? { task: taskFiltersWritten(status.task) } : {}), ...(status.queue ? { queue: status.queue.map(taskFiltersWritten) } : {}) }
    return { content: formatStatus(status), data: { ...status, ...tasks } }
  },
}

export const lookAround: Tool = {
  name: 'look_around',
  description:
    'Summary of what is near you, or near a place you give ("at"): players, mobs and dropped items, containers (chests, Storage Drawers and the like; drawers are marked [drawers]) with their main contents, and the lay of the land. scan_area gives exact terrain heights, list_containers the full contents.',
  inputSchema: obj({ radius: int('Search radius in blocks (default 16).', { min: 1, max: ENTITIES_MAX_RADIUS }), at: AT }),
  async run(ctx, input: { radius?: number; at?: At }) {
    const radius = input.radius ?? 16
    const me = await botBlock(ctx)
    // With at: that place is what is looked at (in the same dimension as the bot), not its own surroundings
    const mid = input.at ?? me
    const center = input.at ? { ...input.at, ...(me.dim !== undefined ? { dim: me.dim } : {}) } : { bot: ctx.botName }
    const terrainR = Math.min(radius, 16)
    const [entities, containers, scan] = await Promise.allSettled([
      ctx.bridge.worldEntities(center, { radius }),
      ctx.bridge.worldContainers(center, { radius: Math.min(radius, CONTAINERS_MAX_RADIUS) }),
      ctx.bridge.worldScan({ x1: mid.x - terrainR, z1: mid.z - terrainR, x2: mid.x + terrainR, z2: mid.z + terrainR, ...(me.dim !== undefined ? { dim: me.dim } : {}) }),
    ])
    const lines: string[] = [`You are at ${formatPos(me)} in ${dimName(me.dim)}. Within ${radius} blocks${input.at ? ` of ${formatPos(input.at)}` : ''}:`]

    if (entities.status === 'fulfilled') {
      const list = (entities.value.entities ?? []).filter((e) => !(e.type === 'player' && e.name === ctx.botName))
      const more = entities.value.more ?? Math.max(0, (entities.value.total ?? 0) - (entities.value.entities?.length ?? 0))
      lines.push(`Entities: ${formatEntities(list)}${more > 0 ? `; ${more} more not shown` : ''}. Exact identities, positions and state: list_entities library function.`)
    } else {
      lines.push(`Entities: unavailable (${errorText(entities.reason)})`)
    }

    if (containers.status === 'fulfilled') {
      const list = containers.value.containers ?? []
      const total = containers.value.total ?? list.length
      if (list.length === 0) {
        lines.push(`Containers: none${input.at ? '' : ' near you (to look around another place, give "at")'}`)
      } else {
        // Only the main kinds are listed per container here: when some aren't, say how to see everything
        const shown = list.slice(0, 12)
        const cut = shown.some((c) => mergeItems(c.items ?? []).length > LOOK_KINDS || (c.moreKinds ?? 0) > 0)
        lines.push(`Containers (${total})${cut ? `, the ${LOOK_KINDS} main kinds of each (everything in one: list_containers with "at" it and radius 0)` : ''}:`)
        for (const c of shown) lines.push(`- ${formatContainer(c, LOOK_KINDS)}`)
        if (total > 12) lines.push(`- … ${total - 12} more (use list_containers with a smaller radius)`)
        if (shown.some(holdsCoverItems)) lines.push(COVER_NOTE)
      }
    } else {
      lines.push(`Containers: unavailable (${errorText(containers.reason)})`)
    }

    if (scan.status === 'fulfilled') {
      lines.push(`Terrain within ${terrainR} blocks: ${formatTerrainSummary(scan.value)}`)
    } else {
      lines.push(`Terrain: unavailable (${errorText(scan.reason)})`)
    }
    return lines.join('\n')
  },
}

export const scanArea: Tool = {
  name: 'scan_area',
  description: `Surface heights of a rectangle (any two opposite corners, at most ${SCAN_MAX_SIDE}×${SCAN_MAX_SIDE} columns). Up to 24×24 you get the exact height of every column; larger areas give a histogram and a downsampled grid.`,
  inputSchema: obj({ x1: must(int()), z1: must(int()), x2: must(int()), z2: must(int()) }),
  async run(ctx, input: { x1: number; z1: number; x2: number; z2: number }) {
    const width = Math.abs(input.x2 - input.x1) + 1
    const depth = Math.abs(input.z2 - input.z1) + 1
    if (width > SCAN_MAX_SIDE || depth > SCAN_MAX_SIDE) {
      // Say truthfully how many pieces it takes, with the two corners of each written out
      const whole = { x1: input.x1, z1: input.z1, x2: input.x2, z2: input.z2, y1: 0, y2: 0 }
      const parts = { length: pieceCount(whole, SCAN_MAX_SIDE), shown: boxPieces(whole, SCAN_MAX_SIDE, 16) }
      return fail(`The area is ${width}×${depth}; one scan covers at most ${SCAN_MAX_SIDE}×${SCAN_MAX_SIDE}, so this area is ${parts.length} scans: ${parts.shown.map((p) => `(${p.x1}, ${p.z1})–(${p.x2}, ${p.z2})`).join('; ')}${parts.length > 16 ? `; … ${parts.length - 16} more in the same pattern` : ''}.`)
    }
    const scan = await ctx.bridge.worldScan({ bot: ctx.botName, ...input })
    if (!Array.isArray(scan.heights)) return fail(`unexpected scan result: ${compactJson(scan)}`)
    return formatScan(scan)
  },
}

/** A value as one compact line of JSON (without losing a key). */
const oneLine = (v: unknown): string => JSON.stringify(v) ?? 'null'

/**
 * The top level of the saved data, one line per item (for lists, one line per element): easier to search than one
 * whole line of JSON and hardly longer.
 */
function savedLines(saved: unknown): string[] {
  if (Array.isArray(saved)) return saved.map((v, n) => `  [${n}]: ${oneLine(v)}`)
  if (saved !== null && typeof saved === 'object') return Object.entries(saved).map(([k, v]) => `  ${k}: ${oneLine(v)}`)
  return [`  ${oneLine(saved)}`]
}

const GLOSSARY_MAX = 24

/**
 * For internal names that appear in what the block says and in its saved data, and whose display names the local
 * packdata has, a small glossary (the original text isn't touched):
 * registry names of fluids (gas_gas, molten.steel, or written as fluid.gas_gas), English names of fluids, items (item
 * + meta).
 */
function glossary(ctx: ToolContext, block: BlockInfo): string[] {
  const fluids = ctx.packdata?.fluids
  const out = new Map<string, string>()
  const asFluid = (text: string): void => {
    if (!fluids || out.size >= GLOSSARY_MAX || text.length === 0 || text.length > 80 || out.has(text)) return
    const info = fluids.get(text) ?? (text.startsWith('fluid.') ? fluids.get(text.slice(6)) : undefined)
    if (info) out.set(text, gameName(info))
  }
  const walk = (v: unknown, depth: number): void => {
    if (depth > 14 || out.size >= GLOSSARY_MAX) return
    if (typeof v === 'string') asFluid(v)
    else if (Array.isArray(v)) for (const x of v) walk(x, depth + 1)
    else if (v !== null && typeof v === 'object') {
      const o = v as { item?: unknown; meta?: unknown; name?: unknown }
      // Items: {item, meta, count, name}, already converted in the saved data
      if (typeof o.item === 'string' && o.item.includes(':')) {
        const key = itemKey({ id: o.item, meta: typeof o.meta === 'number' ? o.meta : 0 })
        const info = ctx.packdata?.items?.get(o.item, typeof o.meta === 'number' ? o.meta : 0)
        const local = info ? gameName(info) : undefined
        if (local !== undefined && local !== o.name && !out.has(key)) out.set(key, local)
      }
      for (const x of Object.values(v)) walk(x, depth + 1)
    }
  }
  for (const line of block.says ?? []) {
    for (const word of line.split(/[\s,;:()]+/)) asFluid(word)
    // The whole line is the English name of a fluid ("Chlorine")
    const named = fluids?.search(line).exact ?? []
    if (named.length === 1 && gameName(named[0]!) !== line && !out.has(line) && out.size < GLOSSARY_MAX) out.set(line, gameName(named[0]!))
  }
  walk(block.saved, 0)
  return [...out.entries()].map(([key, name]) => `${key} = ${name}`)
}

/**
 * Everything the block knows about itself (world.block's detail): what it says to a scanner, and all of its saved
 * data. At most room characters.
 */
function describeDetail(ctx: ToolContext, block: BlockInfo, room: number): string[] {
  const lines: string[] = []
  if (typeof block.detail === 'string') return [`It keeps no data of its own (${block.detail}).`]
  if (block.says && block.says.length > 0) {
    lines.push('What it says of itself (as to a scanner):', ...block.says.map((line) => `  ${line}`))
    const unitNote = gtFluidUnitNote(block.id ?? '', block.says)
    if (unitNote) lines.push(unitNote)
  }
  if (block.savedError !== undefined) return [...lines, `Its saved data could not be read: ${block.savedError}`]
  if (block.saved === undefined) return lines.length > 0 ? lines : ['Nothing more is known of it.']
  const names = glossary(ctx, block)
  const tail = names.length > 0 ? [`Names in the above, as the game shows them: ${names.join('; ')}`] : []
  const where = block.pathNotFound ? `There is nothing at "${block.path}" in its saved data. Its top level:` : block.path !== undefined ? `Its saved data under "${block.path}":` : `Its own saved data, whole${block.class ? ` (class ${block.class})` : ''}; the keys are its internal names, the values raw:`
  lines.push(where)
  const body = savedLines(block.saved)
  const cutNote = block.savedCut === true ? ['Where an entry says "ask for this path" or "more entr(ies)", that part was left out: give it as "path" (written like gt.covers or Inventory[3].tag).'] : []
  if (block.stackDataOmitted === true) cutNote.push('The data each stack in it carries is left out here: inspect_item reads it by slot (the stack\'s "Slot"), or give its path.')
  const used = (list: readonly string[]): number => list.reduce((n, line) => n + line.length + 1, 0)
  const total = used(body)
  const budget = room - used(lines) - used(cutNote) - used(tail)
  if (total <= budget) return [...lines, ...body, ...cutNote, ...tail]
  // It doesn't fit: as many items as fit, stating the total length and the length of each (to choose one by size and
  // look inside it with path)
  const under = block.path !== undefined && !block.pathNotFound ? block.path : ''
  const sizes = body
    .map((line) => {
      const key = line.slice(2, line.indexOf(': '))
      return { path: under === '' ? key : key.startsWith('[') ? `${under}${key}` : `${under}.${key}`, chars: line.length }
    })
    .sort((a, b) => b.chars - a.chars)
  const index = `It is ${total} characters, more than fits here. One part of it whole: give one of these as "path" (path: characters) — ${sizes.slice(0, 40).map((s) => `${s.path}: ${s.chars}`).join(', ')}${sizes.length > 40 ? `, and ${sizes.length - 40} smaller ones` : ''}.`
  let left = budget - index.length - 1
  const shown: string[] = []
  for (const line of body) {
    if (line.length + 1 > left) {
      // For an item that doesn't fit by itself, give its beginning (at least it shows what it is)
      if (left > 200) shown.push(`${line.slice(0, left - 60)}… (cut: ${line.length} characters)`)
      break
    }
    shown.push(line)
    left -= line.length + 1
  }
  return [...lines, index, ...shown, ...(shown.length < body.length ? [`… ${body.length - shown.length} more key(s) not shown.`] : []), ...cutNote, ...tail]
}

export const inspectBlock: Tool = {
  name: 'inspect_block',
  description:
    'What block is at a position: id, meta, air/solid/liquid, hardness, whether it holds data or an inventory, what its tanks hold, the covers on its faces and what they hold, what feeds it by itself, who holds it and who waits. "detail": also what it reports to a scanner and its own saved data, whole (internal key names, raw values).',
  inputSchema: obj({
    x: must(int('x')),
    y: must(int('y', { min: 0, max: 255 })),
    z: must(int('z')),
    detail: bool(),
    path: str('One part of the saved data, in full, e.g. "gt.covers", "Inventory[3].tag".', { maxLength: 200 }),
  }),
  async run(ctx, input: BlockPos & { detail?: boolean; path?: string }): Promise<ToolResult> {
    const at = { x: input.x, y: input.y, z: input.z }
    const here = { bot: ctx.botName, ...at }
    const path = input.path?.trim()
    const deep = input.detail === true || (path !== undefined && path.length > 0)
    const block = await ctx.bridge.worldBlock(deep ? { ...here, detail: true, ...(path ? { path } : {}) } : here)
    // The in-game guide has a page on this kind of block: add a line with the page's name and how to read it
    const item = itemOfBlock(ctx.packdata?.items, block)
    const page = item ? guideNote(ctx.packdata?.guide, item.id, item.meta) : undefined
    // The base methods record what this machine is dedicated to: include that entry
    const method = methodNoteForMachine(ctx.methods, at)
    const head = `${describeBlock(at, block, ctx.botName)}${page !== undefined ? `\nI${page.slice(1)}` : ''}${method !== undefined ? `\nI${method.slice(1)}` : ''}`
    // data: the body's unchanged answer (tanks and covers are in it; when detail was asked for, also says and saved,
    // without losing a key)
    const data = { ...at, ...block }
    if (!deep || block.loaded === false || typeof block.id !== 'string') return { content: head, data }
    // Saved data can be over ten thousand characters: trim it here by the "limit for a single tool result", and for
    // what doesn't fit state how long each item is and how to look inside with path
    const room = (ctx.maxResultChars?.() ?? DEFAULT_RESULT_MAX_CHARS) - head.length - 1
    return { content: [head, ...describeDetail(ctx, block, room)].join('\n'), data, keepWhole: true }
  },
}

/** Which tool a block needs, as it says itself (Forge's tool class and level). */
export function needsText(n: ProbeNeeds): string {
  if (n.toolRequired === false) return 'no required tool; drops still depend on the block and the tool used'
  if (typeof n.tool === 'string') return `a tool of class "${n.tool}" at level ${n.level ?? 0} or higher (what the block itself names)`
  if (n.unreadable === true) return 'a tool, but the block could not say which'
  return 'a tool, and the block names no tool class: whether a tool harvests it is that tool\'s own call'
}

/** A tool it carries (or the empty hand) against this block: how many ticks, or why it doesn't work. */
function candidateText(c: ProbeCandidate, needs: ProbeNeeds | undefined): string {
  const what = c.slot < 0 ? 'hand' : c.item
  const classes = c.classes && Object.keys(c.classes).length > 0 ? ` (a tool of class ${Object.entries(c.classes).map(([k, v]) => `${k} ${v}`).join(', ')})` : ''
  if (c.excluded) return `${what} is never used (it breaks several blocks at once)`
  if (c.harvest !== false) return `${what}${classes} ${c.ticks} ticks`
  const tool = needs?.tool
  let why = 'cannot harvest it'
  if (c.slot >= 0 && typeof tool === 'string' && typeof c.level === 'number') {
    if (c.level < 0) why = `cannot harvest it: not a "${tool}"`
    else if (c.level < (needs?.level ?? 0)) why = `cannot harvest it: as a "${tool}" it is level ${c.level}, ${needs?.level ?? 0} needed`
    else if ((c.strength ?? 0) <= 0) why = 'cannot harvest it: it makes no progress on this block at all'
  } else if (c.slot >= 0 && (c.strength ?? 0) <= 0) {
    why = 'cannot harvest it: it makes no progress on this block at all'
  }
  return `${what}${classes} ${why}`
}

/**
 * A library function (not in the list sent to the model). data is the body's answer (bot.probe) with the position
 * asked: a block of the world, whose id and meta stay apart.
 */
export const probeBlock: Tool = {
  name: 'probe_block',
  brief: '{x, y, z}: can you dig it, with what, how long, what tool it needs -> canDig, digTicks, needs, candidates[]',
  description:
    'Check whether you could dig a block right now: which of your tools would be used, how long it takes, and whether it is within reach.',
  inputSchema: obj({ x: must(int('x')), y: must(int('y', { min: 0, max: 255 })), z: must(int('z')) }),
  async run(ctx, input: BlockPos): Promise<ToolResult | string> {
    const p = await ctx.bridge.botProbe(ctx.botName, input)
    const lines = [describeBlock(input, p, ctx.botName)]
    const data = { x: input.x, y: input.y, z: input.z, ...p }
    if (p.loaded === false || typeof p.id !== 'string') return { content: lines[0]!, data }
    if (p.air) return { content: `${lines[0]!}\nNothing to dig there.`, data }
    // That the tool could dig it doesn't help: the server's own protection doesn't let you touch this block
    if (p.protection) return { content: `${lines[0]!}\nThe server refuses your hand on this block: ${protectionText(p.protection)}. Digging it, clicking it or placing against it ends in denied.`, data }
    const candidates = p.candidates ?? []
    // Which class of tool and level this block needs (as the block says itself); older bodies don't give this
    if (p.needs) lines.push(`It needs ${needsText(p.needs)}.`)
    if (p.shearing) {
      const sh = p.shearing
      if (sh.shearable === true) lines.push(`The block accepts ${sh.item} for shearing here; this check does not predict the drops. A use_item left click with shears keeps that item in hand; automatic digging picks its tool for speed.`)
      else if (sh.shearable === false) lines.push(`The block does not accept ${sh.item} for shearing in its current state.`)
      else lines.push('The block declares shearing support, but could not say whether shears work here.')
    }
    // excluded: tools that dig several blocks at once (Tinkers' hammers, excavators, lumber axes and the like), which
    // the body doesn't use
    const usable = candidates.filter((c) => !c.excluded && c.harvest !== false && typeof c.ticks === 'number' && c.ticks > 0)
    if (p.canDig) {
      const tool = candidates.find((c) => c.slot === p.toolSlot)
      const seconds = typeof p.digTicks === 'number' ? ` in about ${(p.digTicks / 20).toFixed(2)} s (${p.digTicks} ticks)` : ''
      lines.push(`You can dig it${seconds} using ${tool ? (tool.slot < 0 ? 'your bare hand' : `${tool.item} (slot ${tool.slot})`) : 'what you carry'}.`)
    } else {
      lines.push(
        usable.length === 0
          ? 'You cannot dig it: nothing you carry can break this block. A digging task here would fail with no_tool.'
          : 'You cannot dig it right now.',
      )
    }
    if (p.inReach === false) lines.push('It is out of reach from where you stand (a task walks there by itself).')
    // When it can't be dug, list every one (why it doesn't work); when it can, list those other than the one to be
    // used
    const others = candidates.filter((c) => (!p.canDig || c.slot !== p.toolSlot) && typeof c.ticks === 'number')
    if (others.length > 0) {
      lines.push(
        `${p.canDig ? 'Other options' : 'What you have'}: ${others
          .slice(0, 6)
          .map((c) => candidateText(c, p.needs))
          .join('; ')}${others.length > 6 ? `; and ${others.length - 6} more (data.candidates)` : ''}`,
      )
    }
    return { content: lines.join('\n'), data }
  },
}

export const findBlocks: Tool = {
  name: 'find_blocks',
  description: `Find the nearest blocks of the given ids around you, or around a place you give ("at") (radius at most ${FIND_MAX_RADIUS}). Returns positions from nearest to farthest.`,
  inputSchema: obj({
    ids: must(arr('Block ids, e.g. ["minecraft:chest", "minecraft:log"].', str('block id'), { min: 1, max: 16 })),
    radius: int('Search radius in blocks (default 24).', { min: 1, max: FIND_MAX_RADIUS }),
    at: AT,
  }),
  async run(ctx, input: { ids: string[]; radius?: number; at?: At }) {
    const radius = input.radius ?? 24
    const from = await lookFrom(ctx, input.at)
    const res = await ctx.bridge.worldFind(from.center, { blocks: input.ids, radius, limit: 32 })
    const matches = res.matches ?? []
    if (matches.length === 0) return `No ${input.ids.join(' / ')} within ${radius} blocks of ${from.of}.${from.hint}`
    const total = res.total ?? matches.length
    const lines = matches.map(
      (m) => `${formatPos(m)} ${m.id}${m.meta ? `/${m.meta}` : ''}${typeof m.dist === 'number' ? ` — ${m.dist.toFixed(0)} away` : ''}`,
    )
    const more = total > matches.length ? ` (${total} in range, showing the nearest ${matches.length})` : ''
    return `Found ${matches.length}${more}, nearest ${input.at ? `to ${from.of} ` : ''}first:\n${lines.join('\n')}`
  },
}

const INSPECT_ITEM_MAX_SLOTS = 16

/** One stack as inspect_item names it: slot, count, id, name, wear. */
function stackLine(s: StackInfo): string {
  if (s.empty === true || typeof s.id !== 'string') return `slot ${s.slot}: empty`
  const name = nameOf(s)
  const wear = typeof s.durability === 'number' ? ` (${Math.round(s.durability * 100)}% durability)` : ''
  const named = s.customName !== undefined && s.customName !== name ? ` named "${s.customName.replace(/§./g, '')}"` : ''
  const hit = typeof s.attackDamage === 'number' ? ` [+${s.attackDamage} attack damage${typeof s.enchantDamage === 'number' ? `, +${s.enchantDamage} from enchantments` : ''}]` : typeof s.enchantDamage === 'number' ? ` [+${s.enchantDamage} damage from enchantments]` : ''
  return `slot ${s.slot}: ${s.count ?? 1}× ${itemKey({ id: s.id, meta: s.meta ?? 0 })}${name ? ` "${name}"` : ''}${named}${wear}${hit}`
}

export const inspectItem: Tool = {
  name: 'inspect_item',
  description:
    'The data single stacks carry (a tool\'s statistics, enchantments, what a data stick holds), in your inventory, the container "at", or a player\'s hand. Without "slots": which stacks have data. With "slots": the data.',
  inputSchema: obj({
    at: obj({ x: must({ type: 'integer' }), y: must({ type: 'integer' }), z: must({ type: 'integer' }) }),
    player: str(),
    slots: arr(undefined, { type: 'integer' }, { max: INSPECT_ITEM_MAX_SLOTS }),
    path: str('One part of the data.'),
  }),
  async run(ctx, input: { at?: At; player?: string; slots?: number[]; path?: string }): Promise<ToolResult | string> {
    if (input.at && input.player) return fail('Give "at" or "player", not both.')
    const path = input.path?.trim()
    const slots = input.slots && input.slots.length > 0 ? input.slots : undefined
    const pick = { ...(slots ? { slots } : {}), ...(path ? { path } : {}) }
    const own = (why: string): string => why
    const got = await answered(async (): Promise<{ res: StacksResult; of: string }> => {
      if (input.player) return { res: await ctx.bridge.worldStacks({ player: input.player, ...(path ? { path } : {}) }), of: `${input.player}'s hand` }
      if (!input.at) return { res: await ctx.bridge.worldStacks({ bot: ctx.botName, ...pick }), of: 'your inventory' }
      const from = await lookFrom(ctx, input.at)
      return { res: await ctx.bridge.worldStacks({ ...(from.center as BlockPos & { dim?: number }), ...pick }), of: `the container at ${formatPos(input.at)}` }
    }, refusal({
      unknown_method: 'The game server\'s mod is too old to read the data of single stacks. inspect_block with "path" still reads one stack of a block (e.g. "Items[3].tag").',
      not_found: own,
      bad_request: own,
      too_large: own,
    }))
    if ('content' in got) return got
    const { res, of } = got
    const stacks = res.stacks ?? []
    const data = { ...(input.at ?? {}), ...res }
    // What a player holds, or the slots asked for: each stack with its data
    if (input.player || slots) {
      const room = (ctx.maxResultChars?.() ?? DEFAULT_RESULT_MAX_CHARS) - 300
      const lines: string[] = [`In ${of}:`]
      let left = room
      let dropped = 0
      for (const s of stacks) {
        const head = stackLine(s)
        if (s.empty === true || typeof s.id !== 'string') { lines.push(head); continue }
        if (s.data === undefined) { lines.push(`${head}: carries no data of its own.`); continue }
        const body = savedLines(s.data)
        const size = body.reduce((n, line) => n + line.length + 1, 0)
        if (size > left) { dropped++; lines.push(`${head}: its data is ${size} characters, more than fits here with the others: ask for this slot alone, or for one "path" of it.`); continue }
        left -= size
        lines.push(`${head}${s.pathNotFound ? `: nothing at "${path}" in its data; all of it:` : path ? `, under "${path}":` : ':'}`, ...body)
      }
      if (res.dataCut === true && dropped === 0) lines.push('Where an entry says "ask for this path" or "more entr(ies)", that part was left out: give it as "path".')
      return { content: lines.join('\n'), data, keepWhole: true }
    }
    if (stacks.length === 0) return { content: `No stack in ${of} carries data of its own${typeof res.slots === 'number' ? ` (${res.slots} slots)` : ''}.`, data }
    const lines = stacks.map((s) => `- ${stackLine(s)}${typeof s.dataChars === 'number' ? `, ${s.dataChars} characters of data` : ''}`)
    return { content: [`Stacks in ${of} that carry data of their own (give "slots" to read it):`, ...lines].join('\n'), data }
  },
}

/** One entity as inspect_entity tells it: what it is, where, its state, what it holds and wears; saved data when asked. */
function entityText(e: EntityInfo): string {
  const lines = [`${e.type} ${e.name ?? e.kind ?? '?'}${e.kind && e.kind !== e.name ? ` [${e.kind}]` : ''} in ${dimName(e.dim)} at ${formatPos(e.pos)}.`]
  if (e.state && Object.keys(e.state).length > 0) lines.push(`State: ${compactJson(e.state, 600)}`)
  if (e.item) lines.push(`Item: ${e.item.count}× ${itemKey({ id: e.item.id, meta: e.item.meta ?? 0 })}${nameOf(e.item) ? ` "${nameOf(e.item)}"` : ''}`)
  if (e.held !== undefined || e.armor !== undefined || e.armorShown !== undefined) lines.push(...equipmentLines(e))
  if (e.savedUnavailable !== undefined) lines.push(`Saved data: ${e.savedUnavailable}.`)
  if (e.savedError !== undefined) lines.push(`Its saved data could not be read: ${e.savedError}`)
  if (e.saved !== undefined) lines.push(e.pathNotFound ? 'Nothing at that path in its saved data. Its top level:' : 'Its saved data (internal key names, raw values):', ...savedLines(e.saved))
  if (e.savedCut === true) lines.push('Where an entry says "ask for this path" or "more entr(ies)", that part was left out: give it as "path".')
  return lines.join('\n')
}

export const inspectEntity: Tool = {
  name: 'inspect_entity',
  description:
    'One player or creature right now: where it is, what it holds and the armor it wears. For a player also which way they face, the block their crosshair is on and the containers in front of them (chat carries only where the speaker stood). "entity": a creature from list_entities; "detail" adds its saved data.',
  inputSchema: obj({
    player: str('Player name.'),
    entity: obj({ uuid: must(str()), dim: must(int()) }),
    detail: bool(),
    path: str('One part of the saved data.', { maxLength: 200 }),
  }),
  async run(ctx, input: { player?: string; entity?: { uuid: string; dim: number }; detail?: boolean; path?: string }): Promise<ToolResult | string> {
    if ((input.player === undefined) === (input.entity === undefined)) return fail('Give "player" (a name) or "entity" (uuid and dim from list_entities), one of them.')
    if (input.entity) {
      const path = input.path?.trim()
      return answered(async () => {
        const data = await ctx.bridge.worldEntity({ ...input.entity!, ...(input.detail === true ? { detail: true } : {}), ...(path ? { path } : {}) })
        return { content: entityText(data), data, keepWhole: input.detail === true || path !== undefined }
      }, refusal({ not_found: (why) => why, bad_request: (why) => why }))
    }
    return playerView(ctx, input.player!)
  },
}

/** The former name of inspect_entity for players: saved routines and notes still call it. */
export const getPlayerPosition: Tool = {
  name: 'get_player_position',
  description: 'Former name of inspect_entity with "player".',
  inputSchema: obj({ player: must(str('Player name.')) }),
  run: (ctx, input: { player: string }) => playerView(ctx, input.player),
}

async function playerView(ctx: ToolContext, player: string): Promise<ToolResult | string> {
  // Older bodies have no world.player: fall back to just the position
  const view = await unlessRefused(() => ctx.bridge.worldPlayer(player), (e) => e.code === 'unknown_method' || e.code === 'not_found')
  if (view) return { content: formatPlayerView(view.name ?? player, view), data: view }
  const players = (await ctx.bridge.serverInfo()).players ?? []
  const p = players.find((x) => x.name.toLowerCase() === player.toLowerCase())
  if (!p) return fail(`${player} is not online. Online now: ${players.map((x) => x.name).join(', ') || 'nobody'}`)
  return `${p.name} is in ${dimName(p.dim)} at ${formatPos(p.pos)}.`
}
