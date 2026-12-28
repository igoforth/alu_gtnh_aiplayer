// Looking at storage: nearby containers one by one (list_containers), every compartment a drawer controller manages
// (list_drawers),
// and a storage area merged into one stock table (list_stock). All read-only.
// list_drawers and list_stock are library functions (LIBRARY_TOOLS in tools/index.ts): not in the list sent to the
// model, called from programs, and the model calling them directly runs them too.
// The body gives only one page at a time (total / offset of world.containers), so every result states "these are
// number so to so of N" and nothing is cut silently.
// The contents of every container are asked from the body in full (kinds at its limit): the data programs get is
// complete, and so is the stock table; the text for the model lists only the first
// KINDS_PER_LINE kinds per container and says how to see one container in full (radius 0).
// Containers with attached (hoppers or pipes next to them) are part of the owner's automation and marked in the
// result.
// An ME terminal (kind "me_terminal") is listed as a container: its items are what is stored in its ME network. Of
// several terminals of one network only one has items
// (the body already does this within a query; when queried in pieces they are merged by network again here), so the
// stock table doesn't count a network twice.

import type { ContainerInfo, DrawerSlot } from '../bridge/protocol.ts'
import { COVER_NOTE, formatContainer, formatPos, holdsCoverItems, itemKey, mergeItems, nameOf } from './format.ts'
import { BASE_RADIUS, eachPiece, pieces, piecesText, spotOf } from './reach.ts'
import type { Box3, Pieces } from './reach.ts'
import { int, must, obj, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'
import { AT, lookFrom } from './where.ts'
import type { At, LookFrom } from './where.ts'
import { CONTAINERS_MAX_RADIUS } from './observe.ts'

export const CONTAINERS_PER_PAGE = 20
export const DRAWER_SLOTS_PER_PAGE = 60
export const STOCK_LINES_PER_PAGE = 40
/** The most entries one page of each list holds: what one result stays readable with (and the body gives at once). */
const CONTAINERS_MAX_LIMIT = 100
const DRAWER_SLOTS_MAX_LIMIT = 200
const STOCK_LINES_MAX_LIMIT = 200
/** list_stock and list_containers read at most this many containers at a time (the body gives at most 100 per page). */
export const STOCK_MAX_CONTAINERS = 3000
/**
 * How many containers the stock table asks from the body at a time: each container's contents have to be complete, so
 * a page has fewer (a protocol line is at most 4 MiB).
 */
const SERVER_PAGE = 50
/** Ask the body for everything in a container: the largest number of kinds the protocol allows. */
export const CONTAINER_KINDS_ALL = 2000
/**
 * When a page lists several containers, at most this many kinds are listed in the text for each (data has all of
 * them).
 */
export const KINDS_PER_LINE = 30
/** One container looked at by itself (radius 0) lists this many kinds a page. */
export const KINDS_PER_PAGE = 60
/** A query is at most this many words (the body's limit). */
const QUERY_MOST_WORDS = 8

/** The words of a query: a kind is listed when every one of them is found in it. */
function queryWords(query: string | undefined): string[] {
  return (query ?? '').toLowerCase().split(/\s+/).filter((w) => w.length > 0).slice(0, QUERY_MOST_WORDS)
}

/** The body looks for words in ids, the names the server has (English) and ore names: other scripts are matched here. */
const bodyCanMatch = (words: readonly string[]): boolean => words.every((w) => /^[\x21-\x7e]+$/.test(w))

/**
 * Matches and pages a container's kinds here, as the body does for {match, kindsOffset}: for a body that does not
 * know them, and for words it cannot match (a name in the bot's own language). Only over the kinds the body gave.
 */
function kindsHere(c: ContainerInfo, words: readonly string[], offset: number, limit: number): ContainerInfo {
  const all = mergeItems(c.items ?? [])
  const found = words.length === 0 ? all : all.filter((m) => {
    const text = `${nameOf(m) ?? ''}\n${nameOf(m, { lang: 'zho' }) ?? ''}\n${m.name ?? ''}\n${itemKey(m)}`.toLowerCase()
    return words.every((w) => text.includes(w))
  })
  const page = found.slice(offset, offset + limit)
  const after = found.length - Math.min(found.length, offset) - page.length
  // The stacks as the body gave them, of the kinds on this page: what each carries (durability, data) stays with it
  const kept = new Set(page.map((m) => itemKey(m)))
  const { moreKinds: _more, matched: _matched, ...rest } = c
  return {
    ...rest,
    items: (c.items ?? []).filter((it) => kept.has(itemKey(it))),
    kinds: c.kinds ?? all.length + (c.moreKinds ?? 0),
    ...(words.length > 0 ? { matched: found.length } : {}),
    // What the body itself left out comes after everything it gave; of those nothing is known to match
    ...(after + (words.length === 0 ? (c.moreKinds ?? 0) : 0) > 0 ? { moreKinds: after + (words.length === 0 ? (c.moreKinds ?? 0) : 0) } : {}),
  }
}

/** Containers the body didn't list completely (older bodies don't know kinds and give at most 60 per container). */
const cutByServer = (c: ContainerInfo): boolean => (c.moreKinds ?? 0) > 0 && c.kind !== 'me_terminal' && c.kind !== 'me_network'
/** An ME network with more kinds than the body can give at once (the body gives the most numerous ones). */
const hugeNetwork = (c: ContainerInfo): boolean => (c.moreKinds ?? 0) > 0 && (c.kind === 'me_terminal' || c.kind === 'me_network')
const HUGE_NETWORK_NOTE = `An ME network holding more than ${2000} kinds is listed only as far as that, most first: find_in_containers still finds any particular item in it.`

/**
 * Only one terminal per ME network keeps its items: in the order given (nearest first), the first with items keeps
 * them, and later ones of the same network have their items cleared and point to it.
 * The body already does this within a query; this is for when several pieces were queried and put together.
 */
export function oneListPerNetwork(containers: ContainerInfo[]): ContainerInfo[] {
  // First settle which terminal lists each network: later ones (including those in other pieces that point elsewhere)
  // all point to it
  const first = new Map<string, ContainerInfo>()
  for (const c of containers) {
    if (c.kind === 'me_terminal' && typeof c.network === 'string' && c.online !== false && !c.sameNetworkAs && !first.has(c.network)) first.set(c.network, c)
  }
  return containers.map((c) => {
    if (c.kind !== 'me_terminal' || typeof c.network !== 'string' || c.online === false) return c
    const lister = first.get(c.network)
    if (!lister || lister === c) return c
    const { moreKinds: _more, kinds: _kinds, ...rest } = c
    return { ...rest, items: [], sameNetworkAs: { x: lister.x, y: lister.y, z: lister.z } }
  })
}

/**
 * Takes the union by key of the containers in several answers: an ME terminal that is online and lists contents
 * itself, and me_network entries, are me:<network name>, a shared inventory is shared:<key>, everything else goes by
 * position.
 * Only the first of a key is kept, with the union of readBy. twins is how many entries of shared inventories were
 * dropped (for the note on "the same inventory").
 */
export function unionContainers(containers: readonly ContainerInfo[]): { containers: ContainerInfo[]; twins: number } {
  const kept = new Map<string, ContainerInfo>()
  let twins = 0
  for (const c of containers) {
    const lister = (c.kind === 'me_terminal' && c.online !== false && !c.sameNetworkAs) || c.kind === 'me_network'
    const key = lister && typeof c.network === 'string' ? `me:${c.network}` : c.shared !== undefined ? `shared:${c.shared}` : `${c.dim ?? ''}@${c.x},${c.y},${c.z}`
    const had = kept.get(key)
    if (!had) {
      kept.set(key, c)
      continue
    }
    if (key.startsWith('shared:')) twins++
    const readBy = [...new Set([...(had.readBy ?? []), ...(c.readBy ?? [])])]
    if (readBy.length > (had.readBy?.length ?? 0)) kept.set(key, { ...had, readBy })
  }
  return { containers: [...kept.values()], twins }
}

function pages(total: number, size: number): number {
  return Math.max(1, Math.ceil(total / size))
}

/** Said under a page of several containers when some have more kinds than a line shows. */
const MORE_KINDS_NOTE = 'Where a line ends in "… more kinds": list_containers with "at" that container and radius 0 goes through all of it a page at a time, and "query" lists only the kinds that match (in a program, r.data.containers has every kind).'

/** Said under a whole container whose listing marks stacks with data. */
export const DATA_SLOTS_NOTE = '<data: slot N> marks stacks that carry data of their own: inspect_item with "at" this container and those slots reads it.'

export const listContainers: Tool = {
  name: 'list_containers',
  description: `Containers around you or around "at", nearest first: position, name, kind (chest, drawers, machine), slots used and contents merged per item (the first ${KINDS_PER_LINE} kinds of each; radius 0: one container, ${KINDS_PER_PAGE} kinds a page). Drawer and ME network counts are what is really stored. "AUTOMATED" marks a container with a hopper or pipe attached: part of your owner's automation.`,
  inputSchema: obj({
    radius: int(`Search radius in blocks (default 16, up to ${BASE_RADIUS}: a whole base). 0: only the container at "at".`, { min: 0, max: BASE_RADIUS }),
    page: int('Page (default 1).', { min: 1 }),
    limit: int(`Entries per page: containers (default ${CONTAINERS_PER_PAGE}), or with radius 0 the kinds of that one container (default ${KINDS_PER_PAGE}).`, { min: 1, max: CONTAINERS_MAX_LIMIT }),
    query: str('Only kinds with these words in name, id, ore.'),
    at: AT,
  }),
  async run(ctx, input: { radius?: number; page?: number; limit?: number; query?: string; at?: At }): Promise<ToolResult | string> {
    const radius = input.radius ?? 16
    // radius 0 means "just this one container": it has to be said which one
    if (radius === 0 && !input.at) return fail('radius 0 looks at one container: give its position as "at".')
    const page = input.page ?? 1
    // One container by itself: the page is a page of its kinds
    const one = radius === 0
    const perPage = one ? CONTAINERS_PER_PAGE : (input.limit ?? CONTAINERS_PER_PAGE)
    const kindsPerPage = one ? (input.limit ?? KINDS_PER_PAGE) : KINDS_PER_PAGE
    const offset = one ? 0 : (page - 1) * perPage
    const kindsOffset = one ? (page - 1) * kindsPerPage : 0
    const words = queryWords(input.query)
    // Farther than the body can see at once: look at each piece once, put them together sorted by distance, and page
    // here
    if (radius > CONTAINERS_MAX_RADIUS) {
      const wide = await containersInPieces(ctx, input.at, radius)
      if ('error' in wide) return fail(wide.error)
      const { containers, total, of, looked } = wide
      if (total === 0) return `No containers within ${radius} blocks of ${of} (${looked}).`
      const read = containers.slice(offset, offset + perPage)
      if (read.length === 0) return fail(`There is no page ${page}: ${containers.length} container(s) within ${radius} blocks, ${pages(containers.length, perPage)} page(s).`)
      const paged = words.length > 0 ? read.map((c) => kindsHere(c, words, 0, CONTAINER_KINDS_ALL)) : read
      const lines = paged.map((c) => `- ${formatContainer(c, KINDS_PER_LINE)}`)
      const range = containers.length > paged.length ? `containers ${offset + 1}–${offset + paged.length} of ${containers.length} (page ${page} of ${pages(containers.length, perPage)}), nearest first` : `${containers.length} container(s)`
      const notes: string[] = []
      if (total > containers.length) notes.push(`Only ${containers.length} of the ${total} containers there were read (at most ${STOCK_MAX_CONTAINERS} at a time): give a smaller radius or "at" to see the others.`)
      if (paged.some((c) => mergeItems(c.items ?? []).length > KINDS_PER_LINE || cutByServer(c))) notes.push(MORE_KINDS_NOTE)
      if (paged.some(holdsCoverItems)) notes.push(COVER_NOTE)
      if (read.some(hugeNetwork)) notes.push(HUGE_NETWORK_NOTE)
      return { content: [`Within ${radius} blocks of ${of} (${looked}): ${range}.`, ...lines, ...notes].join('\n'), data: { total, offset, containers: paged }, keepWhole: true }
    }
    const from = await lookFrom(ctx, input.at)
    // Several containers: every kind of each is wanted (the data for programs is complete, and how many the text
    // lists is decided below). One by itself: a page of its kinds, which the body cuts and matches
    const byBody = bodyCanMatch(words)
    const paging = one && byBody
    let res = await ctx.bridge.worldContainers(from.center, {
      radius,
      offset,
      limit: perPage,
      kinds: paging ? kindsPerPage : CONTAINER_KINDS_ALL,
      ...(paging && kindsOffset > 0 ? { kindsOffset } : {}),
      ...(words.length > 0 && byBody ? { match: words.join(' ') } : {}),
    })
    // A body that pages and matches kinds says so in its answer. One that does not gave the first kinds only: ask it
    // for all of them, and page and match here
    const bodyPaged = typeof res.kindsOffset === 'number'
    const bodyMatched = words.length === 0 || (byBody && res.match !== undefined)
    if (paging && !(bodyPaged && bodyMatched)) res = await ctx.bridge.worldContainers(from.center, { radius, offset, limit: perPage, kinds: CONTAINER_KINDS_ALL })
    const here = one ? !(paging && bodyPaged && bodyMatched) : !bodyMatched
    // Older bodies don't know offset / limit and give everything at once: cut a page here
    const all = res.containers ?? []
    const read = res.offset === undefined && all.length > perPage ? all.slice(offset, offset + perPage) : all
    // How many containers there are in all is what the body says (when it doesn't say, it is those that came back)
    const total = res.total ?? (res.offset === undefined ? all.length : offset + all.length)
    if (total === 0) return radius === 0 ? `There is no container at ${from.of}.` : `No containers within ${radius} blocks of ${from.of}.${from.hint}`
    if (read.length === 0) return fail(`There is no page ${page}: ${total} container(s) within ${radius} blocks, ${pages(total, perPage)} page(s).`)
    const paged = here ? read.map((c) => kindsHere(c, words, kindsOffset, one ? kindsPerPage : CONTAINER_KINDS_ALL)) : read
    if (one && page > 1 && paged.every((c) => (c.items ?? []).length === 0)) {
      const kinds = paged[0]?.matched ?? paged[0]?.kinds
      return fail(`There is no page ${page} of its kinds${kinds !== undefined ? `: ${kinds} kind(s)${words.length > 0 ? ' match' : ''}, ${pages(kinds, kindsPerPage)} page(s)` : ''}.`)
    }
    // Only one container (radius 0, or it is the only one in range): a full page of its kinds, with the stacks that
    // carry data marked. With several, only the first few kinds of each
    const whole = one || total === 1
    const lines = paged.map((c) => `- ${formatContainer(c, whole ? kindsPerPage : KINDS_PER_LINE, { dataSlots: whole, self: ctx.botName })}`)
    const range = total > paged.length ? `containers ${offset + 1}–${offset + paged.length} of ${total} (page ${page} of ${pages(total, perPage)}), nearest first` : `${total} container(s)`
    // Some weren't listed completely: say how to see the rest, so that "N more kinds" doesn't become something it
    // can't see
    const notes: string[] = []
    const more = paged.some((c) => mergeItems(c.items ?? []).length > (whole ? kindsPerPage : KINDS_PER_LINE) || (c.moreKinds ?? 0) > 0)
    // An older body that cut its list gave all it can: there is nothing to page on to
    const old = read.filter(cutByServer).length
    const cut = here && old > 0
    if (one && (more || page > 1) && !cut) notes.push(`Kinds ${kindsOffset + 1} on, ${kindsPerPage} a page${paged.some((c) => c.kind === 'me_terminal' || c.kind === 'me_network') ? ', most numerous first' : ''}: "page" ${page + 1} goes on, and "query" lists only the kinds with those words in their name, id or ore name.`)
    else if (whole && more && !cut) notes.push(`Only its first ${kindsPerPage} kinds are shown: list_containers with "at" it and radius 0 goes through all of them a page at a time, and "query" lists only the kinds that match.`)
    else if (!whole && more) notes.push(MORE_KINDS_NOTE)
    if (paged.some(holdsCoverItems)) notes.push(COVER_NOTE)
    if (whole && cut) notes.push('The game server did not list all of it (its mod is too old to list more than 60 kinds of a container). find_in_containers still finds a particular item in it.')
    if (here && read.some(hugeNetwork)) notes.push(HUGE_NETWORK_NOTE)
    if (whole && paged.some((c) => (c.items ?? []).some((it) => it.dataSlots?.length))) notes.push(DATA_SLOTS_NOTE)
    return { content: [`Within ${radius} blocks of ${from.of}: ${range}.`, ...lines, ...notes].join('\n'), data: { total, offset, containers: paged }, keepWhole: true }
  },
}

function drawerSlotLine(s: DrawerSlot): string {
  const what = `${s.count ?? 0}× ${nameOf(s) ?? itemKey({ id: s.id ?? '?', meta: s.meta ?? 0 })} [${itemKey({ id: s.id ?? '?', meta: s.meta ?? 0 })}]`
  return `- ${formatPos(s)} slot ${s.slot}: ${what}${typeof s.room === 'number' ? `, room for ${s.room} more` : ''}`
}

export const listDrawers: Tool = {
  name: 'list_drawers',
  brief: '{x, y, z, below?, page?, limit?}: slots of a drawer controller -> slots[{x, y, z, id, count, front, hit}], total',
  description:
    'Every drawer slot a Storage Drawers controller manages, with the real count in each (or the slots of one drawer block). "below" lists only slots holding fewer than that many. Each line gives the drawer block to withdraw from.',
  inputSchema: obj({
    x: must(int('x of the drawer controller (or of a drawer block)')),
    y: must(int('y', { min: 0, max: 255 })),
    z: must(int('z')),
    below: int('Only slots that hold something but fewer than this many.', { min: 1 }),
    page: int('Page (default 1).', { min: 1 }),
    limit: int(`Slots per page (default ${DRAWER_SLOTS_PER_PAGE}).`, { min: 1, max: DRAWER_SLOTS_MAX_LIMIT }),
  }),
  async run(ctx, i: { x: number; y: number; z: number; below?: number; page?: number; limit?: number }): Promise<ToolResult | string> {
    const page = i.page ?? 1
    const perPage = i.limit ?? DRAWER_SLOTS_PER_PAGE
    const offset = (page - 1) * perPage
    const res = await ctx.bridge.worldDrawers({ bot: ctx.botName, x: i.x, y: i.y, z: i.z, ...(i.below !== undefined ? { below: i.below } : {}), offset, limit: perPage })
    const slots = res.slots ?? []
    const total = res.total ?? offset + slots.length
    const where = res.controller ? `The drawer controller at ${formatPos(res.controller)} manages ${res.drawers ?? '?'} drawer block(s)` : `The drawers at ${formatPos(i)}`
    const head = `${where}: ${res.slotsUsed ?? '?'} of ${res.slotsTotal ?? '?'} slots hold something.`
    const which = i.below !== undefined ? `slots holding fewer than ${i.below}` : 'slots'
    if (total === 0) return { content: `${head} No ${which}.`, data: { ...res, slots: [] } }
    if (slots.length === 0) return fail(`There is no page ${page}: ${total} ${which}, ${pages(total, perPage)} page(s).`)
    const filled = slots.filter((s) => s.empty !== true)
    const empty = slots.filter((s) => s.empty === true)
    const lines = filled.map(drawerSlotLine)
    if (empty.length > 0) lines.push(`- ${empty.length} empty slot(s) with no item set: ${empty.slice(0, 8).map((s) => `${formatPos(s)} slot ${s.slot}`).join(', ')}${empty.length > 8 ? ', …' : ''}`)
    const range = total > slots.length ? `These are ${which} ${offset + 1}–${offset + slots.length} of ${total} (page ${page} of ${pages(total, perPage)}).` : `${total} ${which}:`
    return { content: `${head} ${range}\n${lines.join('\n')}`, data: res, keepWhole: true }
  },
}

interface StockLine {
  id: string
  meta: number
  name?: string
  count: number
  /** How much of it is in automated containers (with hoppers or pipes attached). */
  automated: number
  /**
   * For a place whose kind is "cover": the thing is in the cover on that side of the block, not in the block's own
   * slots.
   */
  places: { x: number; y: number; z: number; dim?: number; count: number; kind?: string; side?: string; automated?: boolean }[]
}

/** Reads all containers in range page by page (up to the limit). */
async function allContainers(ctx: ToolContext, center: LookFrom['center'], radius: number, max = STOCK_MAX_CONTAINERS, areas?: Box3[]): Promise<{ containers: ContainerInfo[]; total: number }> {
  const containers: ContainerInfo[] = []
  let total = 0
  for (let offset = 0; offset < max; ) {
    const res = await ctx.bridge.worldContainers(center, { radius, offset, limit: SERVER_PAGE, kinds: CONTAINER_KINDS_ALL, ...(areas ? { areas } : {}) })
    const got = res.containers ?? []
    total = res.total ?? offset + got.length
    containers.push(...got)
    // Older bodies give everything at once (without offset): that is all of them
    if (got.length === 0 || res.offset === undefined || offset + got.length >= total) break
    offset += got.length
  }
  return { containers, total }
}

/**
 * Containers of a large area (farther than the body can see at once): cut into cubes of CONTAINERS_MAX_RADIUS blocks
 * each way, read each and put them together, sorted by distance from the center.
 * The pieces adjoin without overlapping, so total is the sum over the pieces; at the limit (STOCK_MAX_CONTAINERS)
 * reading stops, and containers is fewer than total.
 */
async function containersInPieces(
  ctx: ToolContext,
  at: At | undefined,
  radius: number,
): Promise<{ containers: ContainerInfo[]; total: number; of: string; looked: string; pieces: Pieces } | { error: string }> {
  const where = await spotOf(ctx, at)
  if (!where) return { error: `${ctx.botName} is not in the game world, so there is no "around you" to look at: give "at".` }
  const started = Date.now()
  const cut = pieces(where.spot, radius, CONTAINERS_MAX_RADIUS)
  let read = 0
  // A piece wasn't read completely (the limit was reached): only then is the combined number larger than what was
  // read
  let capped = false
  const answers = await eachPiece(cut.centers, async (center) => {
    const left = Math.max(0, STOCK_MAX_CONTAINERS - read)
    if (left === 0) {
      // Enough has been read: only ask this piece how many there are
      const res = await ctx.bridge.worldContainers(center, { radius: CONTAINERS_MAX_RADIUS, offset: 0, limit: 1, kinds: 1 })
      if ((res.total ?? 0) > 0) capped = true
      return { containers: [] as ContainerInfo[], total: res.total ?? 0 }
    }
    // areas: the whole area covered together; a block that is in the whole area but outside this piece's own range is
    // left to the piece that has it in range
    const got = await allContainers(ctx, center, CONTAINERS_MAX_RADIUS, left, [cut.box])
    read += got.containers.length
    if (got.containers.length < got.total) capped = true
    return got
  })
  // The pieces adjoin without overlapping, so a block in range is in only one; what can still appear in several is a
  // block out of range that a bus faces (by position), and
  // a network read through an interface (by network name: its entry sits at the position of the terminal that reads
  // it, the same position as that terminal, so it can't be merged by position). readBy is the union.
  const seen = new Map<string, ContainerInfo>()
  for (const a of answers) {
    for (const c of a.containers) {
      // A block in another dimension isn't the same place as the one at the same position in this dimension
      const key = c.kind === 'me_network' && typeof c.network === 'string' ? `me:${c.network}` : `${c.dim ?? ''}@${c.x},${c.y},${c.z}`
      const had = seen.get(key)
      if (!had) seen.set(key, c)
      else if (c.readBy?.length) seen.set(key, { ...had, readBy: [...new Set([...(had.readBy ?? []), ...c.readBy])] })
    }
  }
  // A network read through an interface whose own terminal is listed in another piece: that terminal has already
  // listed it, so it isn't listed again
  const listers = new Set([...seen.values()].filter((c) => c.kind === 'me_terminal' && c.online !== false && !c.sameNetworkAs && typeof c.network === 'string').map((c) => c.network!))
  for (const [key, c] of seen) if (c.kind === 'me_network' && typeof c.network === 'string' && listers.has(c.network)) seen.delete(key)
  const d = (c: ContainerInfo): number => Math.hypot(c.x - where.spot.x, c.y - where.spot.y, c.z - where.spot.z)
  const containers = oneListPerNetwork([...seen.values()].sort((a, b) => d(a) - d(b)))
  // The numbers the pieces reported contain repeated places (blocks out of range, networks): only when not everything
  // was read is the sum over the pieces used to say how many there are
  const total = capped ? Math.max(containers.length, answers.reduce((n, a) => n + a.total, 0)) : containers.length
  return { containers, total, of: where.of, looked: `looked ${piecesText(cut, Date.now() - started)}`, pieces: cut }
}

export const listStock: Tool = {
  name: 'list_stock',
  brief: '{radius?, query?, below?, page?, limit?, at?}: everything stored around -> items[{id, count, places}]',
  description: `Everything stored around you, or around a place you give ("at"), as one table: each item with its total and where most of it is, summed over all chests, drawers and ME networks (through a terminal) within the radius, most first. Filter with "query" (a word of the name or id) and "below" (items you have fewer than that of). Drawer controllers are not counted, and neither are machines unless an ME storage bus reads them; what sits in automated containers is marked.`,
  inputSchema: obj({
    radius: int(`Search radius in blocks (default 16, up to ${BASE_RADIUS}: a whole base).`, { min: 1, max: BASE_RADIUS }),
    query: str('Only items whose name or id contains this.', { maxLength: 60 }),
    below: int('Only items whose total is below this.', { min: 1 }),
    page: int('Page (default 1).', { min: 1 }),
    limit: int(`Items per page (default ${STOCK_LINES_PER_PAGE}).`, { min: 1, max: STOCK_LINES_MAX_LIMIT }),
    at: AT,
  }),
  async run(ctx, i: { radius?: number; query?: string; below?: number; page?: number; limit?: number; at?: At }): Promise<ToolResult | string> {
    const radius = i.radius ?? 16
    // Farther than the body can see at once: look at each piece once
    let containers: ContainerInfo[]
    let total: number
    let of: string
    let hint = ''
    let looked = ''
    if (radius > CONTAINERS_MAX_RADIUS) {
      const wide = await containersInPieces(ctx, i.at, radius)
      if ('error' in wide) return fail(wide.error)
      ;({ containers, total, of } = wide)
      looked = ` (${wide.looked})`
    } else {
      const from = await lookFrom(ctx, i.at)
      ;({ containers, total } = await allContainers(ctx, from.center, radius))
      of = from.of
      hint = from.hint
    }
    if (total === 0) return { content: `No containers within ${radius} blocks of ${of}${looked}.${hint}`, data: { items: [] } }
    const listed = containers
    // The same key counts once: one network, ender chests of the same color and linked ender tanks are each one
    // place; when any of them is attached to automation, all of its contents count as attached
    const sharedAutomated = new Set(listed.filter((c) => c.shared !== undefined && (c.attached?.length ?? 0) > 0).map((c) => c.shared!))
    const { containers: unioned, twins } = unionContainers(listed)
    // A drawer controller holds nothing itself; a machine's own slots don't count, unless an ME storage bus faces it
    // (then its contents are the network's stock, like an output bus connected to a network)
    const countedMachine = (c: ContainerInfo): boolean => c.kind === 'machine' && (c.readBy?.length ?? 0) > 0
    const storage = unioned.filter((c) => c.kind !== 'drawer_controller' && (c.kind !== 'machine' || countedMachine(c)))
    const merged = new Map<string, StockLine>()
    let truncated = 0
    let huge = 0
    const put = (it: { id?: string; meta?: number; name?: string; count?: number }, place: Omit<StockLine['places'][number], 'count'>, automated: boolean): void => {
      if (!it || typeof it.id !== 'string') return
      const key = itemKey({ id: it.id, meta: it.meta ?? 0 })
      let line = merged.get(key)
      if (!line) merged.set(key, (line = { id: it.id, meta: it.meta ?? 0, count: 0, automated: 0, places: [], ...(it.name ? { name: it.name } : {}) }))
      const n = typeof it.count === 'number' ? it.count : 1
      line.count += n
      if (automated) line.automated += n
      line.places.push({ ...place, count: n, ...(automated ? { automated: true } : {}) })
    }
    for (const c of storage) {
      if (cutByServer(c)) truncated++
      if (hugeNetwork(c)) huge++
      const automated = (c.attached?.length ?? 0) > 0 || (c.shared !== undefined && sharedAutomated.has(c.shared))
      for (const it of c.items ?? []) {
        // For an ME terminal only what is in the network's own storage counts (own): the chests, drawers, barrels and
        // other networks its buses face have entries of their own; what me_network lists is its own to begin with
        const left = c.kind === 'me_terminal' ? (it.own ?? it.count ?? 1) : (it.count ?? 1)
        if (left > 0) put({ ...it, count: left }, { x: c.x, y: c.y, z: c.z, ...(c.dim !== undefined ? { dim: c.dim } : {}), ...(c.kind ? { kind: c.kind } : {}) }, automated)
      }
    }
    // What is held in covers (the "slot extension" on machines, where molds are often kept) is stock too: a machine's
    // own slots don't count, but those in covers do
    let covers = 0
    for (const c of unioned) {
      for (const cover of c.covers ?? []) {
        if (cover.slots === undefined) continue
        covers++
        for (const it of cover.items ?? []) put(it, { x: c.x, y: c.y, z: c.z, kind: 'cover', side: cover.side }, false)
      }
    }
    let list = [...merged.values()].sort((a, b) => b.count - a.count || a.id.localeCompare(b.id))
    const kinds = list.length
    const word = i.query?.trim().toLowerCase()
    if (word) list = list.filter((l) => `${nameOf(l) ?? ''}\n${nameOf(l, { lang: 'zho' }) ?? ''}\n${l.name ?? ''}\n${itemKey(l)}`.toLowerCase().includes(word))
    if (i.below !== undefined) list = list.filter((l) => l.count < i.below!)
    const skipped = unioned.filter((c) => c.kind === 'drawer_controller' || (c.kind === 'machine' && !countedMachine(c))).length
    // ME networks: a network counts as one place (the terminal with its contents); a dark terminal can't be looked
    // into
    const terminals = storage.filter((c) => c.kind === 'me_terminal')
    const networks = terminals.filter((c) => c.online !== false && !c.sameNetworkAs).length + storage.filter((c) => c.kind === 'me_network').length
    const dark = terminals.filter((c) => c.online === false).length
    const plain = storage.filter((c) => c.kind !== 'me_terminal' && c.kind !== 'me_network').length
    const notes = [
      `Looked into ${plain} chest(s) and drawer(s)${networks > 0 ? ` and ${networks} ME network(s) (through a terminal)` : ''}${covers > 0 ? ` and ${covers} cover(s) that hold items` : ''} within ${radius} blocks of ${of}${looked}${skipped > 0 ? ` (the own slots of ${skipped} machine(s) and drawer controller(s) not counted)` : ''}${twins > 0 ? ` (${twins} linked container(s) left out: the same inventory as another one linked to them, counted there)` : ''}: ${kinds} kind(s) of item.`,
      ...(networks > 0 ? ['A place marked "ME network" is a terminal: withdraw_items with its position takes the item out of the network.'] : []),
      ...(dark > 0 ? [`${dark} ME terminal(s) are dark (no power or no channel): what their network stores cannot be seen and is not in these totals.`] : []),
      ...(huge > 0 ? [HUGE_NETWORK_NOTE.replace('is listed only as far as that, most first', 'is counted only as far as that')] : []),
      ...(covers > 0 ? ['A place marked "cover <side>" is a cover on that face of the block there: withdraw_items with container {x, y, z, side, sneak: true}.'] : []),
      ...(total > containers.length ? [`Only ${containers.length} of ${total} containers were read (at most ${STOCK_MAX_CONTAINERS} at a time): the totals are not complete. Use a smaller radius, or "at" where the storage is.`] : []),
      // Every container was asked for in full: those still incomplete can only come from an older body (which doesn't
      // know kinds and gives at most 60 per container)
      ...(truncated > 0 ? [`The game server did not list everything in ${truncated} container(s) (its mod is too old to list more than 60 kinds of a container): what it left out is missing from these totals. find_in_containers still finds a particular item.`] : []),
    ]
    const filter = [word ? `containing "${i.query!.trim()}"` : '', i.below !== undefined ? `with fewer than ${i.below}` : ''].filter(Boolean).join(' and ')
    if (list.length === 0) return { content: `${notes.join(' ')} None ${filter || 'at all'}.`, data: { items: [] } }
    const page = i.page ?? 1
    const perPage = i.limit ?? STOCK_LINES_PER_PAGE
    const offset = (page - 1) * perPage
    const shown = list.slice(offset, offset + perPage)
    if (shown.length === 0) return fail(`There is no page ${page}: ${list.length} item(s)${filter ? ` ${filter}` : ''}, ${pages(list.length, perPage)} page(s).`)
    const lines = shown.map((l) => {
      const places = [...l.places].sort((a, b) => b.count - a.count)
      const where = places.slice(0, 2).map((p) => `${formatPos(p)}${p.dim !== undefined ? ` in dim ${p.dim}` : ''}${p.kind === 'drawers' ? ' drawers' : p.kind === 'deep_storage' ? ' bulk storage' : p.kind === 'cover' ? ` cover ${p.side ?? '?'}` : p.kind === 'me_terminal' || p.kind === 'me_network' ? ' ME network' : ''}${p.automated ? ' AUTOMATED' : ''} ${p.count}`)
      const name = nameOf(l)
      return `- ${l.count}× ${name ? `${name} ` : ''}[${itemKey(l)}]: ${where.join(', ')}${places.length > 2 ? `, and ${places.length - 2} more place(s)` : ''}${l.automated > 0 ? ` (${l.automated} of them in automated containers)` : ''}`
    })
    const range = list.length > shown.length ? `Items ${offset + 1}–${offset + shown.length} of ${list.length}${filter ? ` ${filter}` : ''} (page ${page} of ${pages(list.length, perPage)}), most first:` : `${list.length} item(s)${filter ? ` ${filter}` : ''}, most first:`
    return { content: `${notes.join(' ')} ${range}\n${lines.join('\n')}`, data: { items: list }, keepWhole: true }
  },
}

