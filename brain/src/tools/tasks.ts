// Tools that start tasks. Tasks are asynchronous: they are only started here, and the results come back later as
// events.
// Also run_command, which sends a server command as the bot (setting a home, listing homes and joining a team are all
// done with it; the old set_home, list_homes and join_team
// aren't in the list any more but still run when called). haul_items is a library function: not in the list, called
// from routines, and the model calling it directly starts the task too.

import { BridgeError } from '../bridge/protocol.ts'
import type { TaskSpec } from '../bridge/protocol.ts'
import { COMMANDS, COMMAND_MAX_CHARS, COMMAND_REPLY_WAIT_MS, DEFAULT_ALLOWED_COMMANDS, HOME_NAME_RE, PLAYER_NAME_RE, TEAM_ID_RE, WHISPER_COMMAND_RE, WHISPER_FAILED_RE } from './commands.ts'
import { formatPos, formatTask } from './format.ts'
import { botBlock } from './observe.ts'
import { arr, bool, int, num, obj, pos, str } from './schema.ts'
import type { Schema } from './schema.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'
import { errorText } from '../util.ts'
import { ENTITY } from './entities.ts'

// Limits in the protocol
export const BLOCK_LIST_MAX = 256
export const BOX_MAX_VOLUME = 32768
export const FLATTEN_MAX_SIDE = 64

// ── Parameters shared by several tools: one wording per kind of parameter, kept short (these descriptions are sent
// to the model every turn) ──
// Parameters whose name says enough (x, y, z, id, meta, count) get no sentence of their own; how to write them is
// explained by the parameter one level up.

/**
 * Whether the task is queued. That it "replaces the current task and the whole queue by default" is also in the core
 * prompt.
 */
export const queue = bool('true: queue it after your other tasks. Default: start now, replacing them.')


/** The six sides of a block (use_item's side, and which side to click when storing, retrieving and opening GUIs). */
export const USE_SIDES = ['down', 'up', 'north', 'south', 'west', 'east']

/**
 * A container's position for storing and retrieving. With side / sneak it isn't an ordinary right-click on it but a
 * click on that side (sneaking or not), and things go into or come out of whatever GUI opens:
 * a cover on a side of a machine (slot extension) has a GUI of its own, and only this way can its contents be
 * reached.
 */
const containerAt = obj(
  { x: int(), y: int(), z: int(), side: str(undefined, { enum: USE_SIDES }), sneak: bool() },
  ['x', 'y', 'z'],
  'Position of the container. "side" (a face) and "sneak": that face is clicked, sneaking or not, and the screen that opens is used (a cover on a machine\'s face has its own).',
)

/**
 * Two opposite corners of a box. The explanation is in the tool's own description (BOX_WORDS) instead of a sentence
 * for each of the six coordinates.
 */
export const boxProps = { x1: int(), y1: int(undefined, { min: 0, max: 255 }), z1: int(), x2: int(), y2: int(undefined, { min: 0, max: 255 }), z2: int() }
export const boxRequired = ['x1', 'y1', 'z1', 'x2', 'y2', 'z2']
export const BOX_WORDS = 'The box: any two opposite corners (x1, y1, z1) and (x2, y2, z2).'

/** An entry of an item list. How to write it is explained by the list parameter's description (EACH_ITEM). */
const itemFilter = obj({ id: str(), meta: int(undefined, { min: 0 }), count: int(undefined, { min: 1 }) }, ['id'])
export const EACH_ITEM = 'each {id, meta?, count?}; no meta: any meta, no count: all of it'

/**
 * A carried bag as a container (written as {item:{id,meta?}} for container in the protocol's deposit / withdraw): the
 * GUI that opens when right-clicking with this carried item.
 */
const bag = obj({ id: str(), meta: int(undefined, { min: 0 }) }, ['id'], 'Instead of "container": a bag you carry, as {id, meta?} of the bag item.')

/**
 * Only one of container and bag may be given; returns the container for the task's parameters, or an error sentence
 * for the model.
 */
function containerOrBag(i: { container?: unknown; bag?: { id: string; meta?: number } }): { container: unknown } | { error: string } {
  if ((i.container === undefined) === (i.bag === undefined)) return { error: 'give exactly one of "container" (a position) or "bag" (a bag you carry)' }
  return { container: i.bag ? { item: i.bag.meta === undefined ? { id: i.bag.id } : { id: i.bag.id, meta: i.bag.meta } } : i.container }
}

/**
 * supply / dropoff: a list of container coordinates. Storage blocks with a GUI, such as chests, and drawers (Storage
 * Drawers) both work.
 */
export const containerList = (description: string): Schema => arr(description, pos(), { min: 1, max: 8 })
/** Where to fetch more when materials run out. what: what is fetched ("fill material", "the block"). */
export const supply = (what: string): Schema => containerList(`Containers (chests, drawers) to fetch ${what} from when you run out.`)
/** Where to unload when the inventory is full. */
export const dropoff = containerList('Containers (chests, drawers) to unload into when your inventory fills up.')

export const overflow = str('Inventory full and no dropoff: "fail" (default) ends the task with inventory_full; "leave" digs on and leaves the drops on the ground.', { enum: ['fail', 'leave'] })

/**
 * Runs a command as the bot and gets the server's echo.
 * The echo is usually in output; when there is nothing at that moment, wait a little longer for a system message that
 * arrives late.
 */
async function sendCommand(ctx: ToolContext, command: string): Promise<string[]> {
  const since = ctx.now()
  ctx.hooks.commandStart?.()
  try {
    const res = await ctx.bridge.botCommand(ctx.botName, command)
    const output = res.output ?? []
    if (output.length > 0 || !ctx.laterMessages) return output
    return await ctx.laterMessages(since, COMMAND_REPLY_WAIT_MS)
  } finally {
    ctx.hooks.commandEnd?.()
  }
}

function withoutUndefined(task: Record<string, unknown>): TaskSpec {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(task)) if (v !== undefined) out[k] = v
  return out as TaskSpec
}

/** Starts or queues a task, and words the result as what the model should do next. */
export async function startTask(
  ctx: ToolContext,
  task: Record<string, unknown>,
  queued: boolean | undefined,
): Promise<ToolResult | string> {
  const mode = queued ? 'append' : 'replace'
  let replaced: readonly string[] = []
  let res: Awaited<ReturnType<ToolContext['bridge']['taskStart']>>
  if (mode === 'replace') ctx.hooks.cancelStart?.()
  try {
    res = await ctx.bridge.taskStart(ctx.botName, withoutUndefined(task), mode)
    replaced = res.replaced ?? []
  } finally {
    if (mode === 'replace') ctx.hooks.cancelEnd?.(replaced)
  }
  const t = res.task
  if (!t || typeof t.id !== 'string') return fail('the game accepted the request but returned no task info; check task_status')
  if (t.state === 'failed') return fail(`Task could not start: ${formatTask(t)}`)
  ctx.hooks.taskStarted?.(t)
  if (t.state === 'done') return `Task ${t.id} (${t.type}) finished immediately: ${formatTask(t)}`
  // The body's response always reports queued, even when it starts right away; so the wording goes by "how it was
  // started" and not by the state in the response.
  if (mode === 'append') {
    return `Task ${t.id} (${t.type}) added to the end of your queue. It runs after the tasks before it (right away if there are none). The outcome of each task comes to you by itself when it ends.`
  }
  const dropped = replaced.length > 0 ? ` It replaced ${replaced.length} earlier task(s): ${replaced.join(', ')}.` : ''
  return `Task ${t.id} (${t.type}) started.${dropped} It runs in the game on its own: when it ends, the outcome comes to you by itself (waking you if your turn has ended), so there is nothing to wait or poll for; a look at its progress is one model call each time.`
}

/**
 * How meta is worded when placing blocks (shared by fill_area and place_blocks). Different metas of one id are
 * different blocks (Solid Steel Machine Casing and Steel Pipe Casing),
 * so leaving it out means 0 and only that kind is placed; when neither the inventory nor supply has any more of it,
 * the task stops with no_material instead of substituting another variant.
 */
const META_WORDS = 'default 0; only blocks of that meta are placed'

function boxVolume(b: { x1: number; y1: number; z1: number; x2: number; y2: number; z2: number }): number {
  return (Math.abs(b.x2 - b.x1) + 1) * (Math.abs(b.y2 - b.y1) + 1) * (Math.abs(b.z2 - b.z1) + 1)
}


// ── Moving ──

/**
 * Whether it may pillar up with blocks while walking (shared by go_to, go_to_player and follow_player). Not by
 * default: leaving blocks in the world should be the model's own choice.
 */
const climb = bool('true: may stack blocks (dirt, cobblestone) under you to climb. Default false.')
/**
 * For the tasks that walk to where their work is (a container, a machine, a crafting table, a block or an entity to
 * click, a player to hand things to): no digging on the way. Always written out, since the body's dig defaults to yes
 * for callers that don't say. These tools have no dig of their own: a way that has to be dug is opened with go_to
 * (dig: true) first, so what gets dug stays the model's own choice.
 */
export const NO_DIG_ON_THE_WAY = { dig: false } as const
/** Whether it may dig natural blocks out of its way while walking to a player (go_to_player and follow_player). */
const walkDig = bool('true: may dig natural blocks out of the way. Default false.')
export const terrainTravel = {
  dig: bool('Allow extra digging for travel (default false; requested digging is unaffected).'),
  climb,
  maxDrop: int('Largest planned drop in blocks (default 3, even if invulnerable).', { min: 0, max: 40 }),
}
export type TravelOptions = { dig?: boolean; climb?: boolean; maxDrop?: number }
export const safeTravel = (i: TravelOptions): TravelOptions => ({ dig: i.dig ?? false, climb: i.climb ?? false, maxDrop: i.maxDrop ?? 3 })

/**
 * Walking. With y given, the height is also checked by range (the body's yRange; without it the body goes by its old
 * rule that 2 blocks off still counts as arrived); a target where it can't stand fails right at the start.
 * No pillaring by default (the body's climb defaults to yes, so it is always written out here): leaving blocks in the
 * world should be the model's own choice.
 */
export const goTo: Tool = {
  name: 'go_to',
  description:
    'Walk to a position (task). x and z alone: the ground at that spot; y too when the height matters (feet). At most about 256 blocks a walk; farther: teleport near first (go_home).',
  inputSchema: obj(
    {
      x: int(),
      y: int(undefined, { min: 0, max: 255 }),
      z: int(),
      range: int('Stop when within this many blocks (default 1); with y, of that height too.', { min: 0, max: 32 }),
      ...terrainTravel,
      fly: bool('false: stay on foot.'),
      takeBack: bool('With climb: on arrival, dig out reachable blocks you stacked.'),
      queue,
    },
    ['x', 'z'],
  ),
  run: (ctx, i: TravelOptions & { x: number; y?: number; z: number; range?: number; fly?: boolean; takeBack?: boolean; queue?: boolean }) =>
    startTask(
      ctx,
      {
        type: 'goto',
        x: i.x,
        y: i.y,
        z: i.z,
        range: i.range,
        yRange: i.y === undefined ? undefined : (i.range ?? 1),
        ...safeTravel(i),
        ...(i.fly === false ? { fly: false } : {}),
        takeBack: i.takeBack === true ? true : undefined,
      },
      i.queue,
    ),
}

export const goToPlayer: Tool = {
  name: 'go_to_player',
  description: 'Walk to a player and stop next to them (task). Fails with "stuck" if you cannot catch up within 5 minutes.',
  inputSchema: obj(
    { player: str('Player name.'), range: int('Stop when within this many blocks (default 2).', { min: 1, max: 32 }), dig: walkDig, climb, queue },
    ['player'],
  ),
  async run(ctx, i: { player: string; range?: number; dig?: boolean; climb?: boolean; queue?: boolean }) {
    if (!PLAYER_NAME_RE.test(i.player)) return fail(`"${i.player}" is not a valid player name`)
    return startTask(ctx, { type: 'goto_player', player: i.player, range: i.range, dig: i.dig === true, climb: i.climb === true }, i.queue)
  },
}

export const followPlayer: Tool = {
  name: 'follow_player',
  description: 'Keep following a player until you cancel it or start another task (task that never ends by itself).',
  inputSchema: obj(
    { player: str('Player name.'), distance: int('Distance to keep (default 3).', { min: 1, max: 32 }), dig: walkDig, climb, queue },
    ['player'],
  ),
  async run(ctx, i: { player: string; distance?: number; dig?: boolean; climb?: boolean; queue?: boolean }) {
    if (!PLAYER_NAME_RE.test(i.player)) return fail(`"${i.player}" is not a valid player name`)
    return startTask(ctx, { type: 'follow', player: i.player, distance: i.distance, dig: i.dig === true, climb: i.climb === true }, i.queue)
  },
}

export const goHome: Tool = {
  name: 'go_home',
  description:
    'Teleport to one of your homes with /home (task). The fastest way to travel far. Homes are set with run_command ("sethome <name>"). Fails with "invalid" if there is no home of that name.',
  inputSchema: obj({ name: str('Home name.'), queue }, ['name']),
  async run(ctx, i: { name: string; queue?: boolean }) {
    if (!HOME_NAME_RE.test(i.name)) return fail('home names may only contain letters, digits, _ and -')
    return startTask(ctx, { type: 'home', name: i.name }, i.queue)
  },
}

/**
 * Sends a server command as the bot and gives it the server's echo unchanged. Which commands can be sent is decided
 * by the body's allow list (allowedCommands in the mod config):
 * the protocol has no way to read that list, so the description only says "those not on the list are denied, and the
 * result says so", and on a denial the default list is written out for reference.
 * Only the echo tells whether a command worked, and no judgment is made here.
 */
export const runCommand: Tool = {
  name: 'run_command',
  description:
    'Run one server command as yourself and get what the server replies. Which commands a bot may run is set by an allow list on the game server; you cannot read that list, and a command that is not on it is refused with a result that says so. Examples: "sethome base" saves where you stand as a home that go_home teleports to; "home list" lists your homes; "team join <team>" joins a ServerUtilities team whose owner invited you (being on their team lets you dig, build and open chests in their claim).',
  inputSchema: obj({ command: str('The command line, without the leading "/", e.g. "sethome base".', { maxLength: COMMAND_MAX_CHARS + 1 }) }, ['command']),
  async run(ctx, i: { command: string }): Promise<ToolResult> {
    const command = i.command.trim().replace(/^\/+\s*/, '')
    if (command.length === 0) return fail('The command is empty.')
    if (/[\u0000-\u001f\u007f\u00a7]/.test(command)) return fail('A command is one line of plain text: no line breaks, control characters or colour codes.')
    if (command.length > COMMAND_MAX_CHARS) return fail(`The command is ${command.length} characters; the game server takes at most ${COMMAND_MAX_CHARS}.`)
    let output: string[]
    try {
      output = await sendCommand(ctx, command)
    } catch (e) {
      // Not on the allow list: say so truthfully and give the default list for reference (the body doesn't tell us
      // the current one)
      if (e instanceof BridgeError && e.code === 'denied' && /allow list/i.test(e.message)) {
        return fail(
          `The game server refused "/${command}": it is not on its allow list of commands for bots. Asking again gives the same answer. ` +
            `The list is in the mod's config (allowedCommands) and cannot be read from here; unless your owner changed it, it holds: ${DEFAULT_ALLOWED_COMMANDS.join(', ')}. A player can run the command, or your owner can add it to the list.`,
        )
      }
      throw e
    }
    // A whisper sent this way (tell / msg / w) also counts as "already spoke to someone": otherwise the text it
    // leaves at the end of this turn would be said publicly once more as a fallback.
    // One that wasn't delivered because the other person is offline doesn't count (judged by the echo, as in
    // whisper).
    const told = WHISPER_COMMAND_RE.exec(command)
    if (told && !WHISPER_FAILED_RE.test(output.join(' | '))) ctx.hooks.spoke?.({ kind: 'whisper', to: told[1]!, text: told[2]! })
    return {
      content: output.length > 0 ? `Ran /${command}. The server replied: ${output.join(' | ')}` : `Ran /${command}. The server printed nothing (a late reply would show up as a system message).`,
      data: { command, output },
    }
  },
}

/**
 * An old name: not in the list sent to the model (merged into run_command), but it still runs when a program or an
 * old note calls it (it also records the place in memory along the way).
 */
export const setHome: Tool = {
  name: 'set_home',
  description:
    'Save your current position as a home (/sethome) so you can teleport back with go_home. Give a note saying what the place is; it is stored in your memory as "home:<name>".',
  inputSchema: obj(
    {
      name: str('Home name: letters, digits, _ and - only.', { maxLength: 32 }),
      note: str('What this place is, e.g. "main storage room".', { maxLength: 200 }),
    },
    ['name'],
  ),
  async run(ctx, i: { name: string; note?: string }) {
    if (!HOME_NAME_RE.test(i.name)) return fail('home names may only contain letters, digits, _ and -')
    const me = await botBlock(ctx)
    const output = (await sendCommand(ctx, COMMANDS.setHome(i.name))).join(' | ')
    let remembered = ''
    try {
      ctx.memory.set(`home:${i.name}`, `${formatPos(me)} dim ${me.dim ?? '?'}${i.note ? ` — ${i.note}` : ''}`)
      remembered = ` Recorded in memory as "home:${i.name}".`
    } catch (e) {
      remembered = ` Could not record it in memory: ${errorText(e)}.`
    }
    // Only the server's echo tells whether the command worked: give it to the model unchanged to judge
    return `Ran /sethome ${i.name} at ${formatPos(me)}. Server replied: ${output || '(nothing yet; a late reply would show up as a system message)'}.${remembered}`
  },
}

/** An old name, as above. */
export const joinTeam: Tool = {
  name: 'join_team',
  description:
    'Join a ServerUtilities team that has invited you (/team join). Being on your owner\'s team is what lets you dig, build and open chests inside their protected claim. The team owner must invite you first with "/team status <your name> invited".',
  inputSchema: obj({ team: str('Team id, as the owner tells you.', { maxLength: 35 }) }, ['team']),
  async run(ctx, i: { team: string }) {
    if (!TEAM_ID_RE.test(i.team)) return fail('team ids may only contain letters, digits, _ and -')
    const output = (await sendCommand(ctx, COMMANDS.joinTeam(i.team))).join(' | ')
    // Only the server's echo tells whether it worked. Measured: when the team doesn't exist it answers Team 'name'
    // not found!
    if (/not found|not invited|can(?:'|no)t|denied|permission/i.test(output)) return fail(`Could not join. The server replied: ${output}`)
    return `Ran /team join ${i.team}. The server replied: ${output || '(nothing)'}`
  },
}

/** An old name, as above. */
export const listHomes: Tool = {
  name: 'list_homes',
  description: 'List the homes you have set on the server.',
  inputSchema: obj({}),
  async run(ctx) {
    const output = await sendCommand(ctx, COMMANDS.listHomes())
    return output.length > 0
      ? `Server replied: ${output.join(' | ')}`
      : 'The server printed nothing (maybe no homes are set; a late reply would show up as a system message).'
  },
}

// ── Working ──

export const flattenArea: Tool = {
  name: 'flatten_area',
  description: `Level a rectangle so the ground surface is at height y (task, at most ${FLATTEN_MAX_SIDE}×${FLATTEN_MAX_SIDE}): digs away what is above y, then fills the holes at y and below. The rectangle: any two opposite corners (x1, z1) and (x2, z2).`,
  inputSchema: obj(
    {
      x1: int(),
      z1: int(),
      x2: int(),
      z2: int(),
      y: int('y of the top ground layer afterwards.', { min: 0, max: 255 }),
      fill: bool('Fill holes at y and below (default true).'),
      fillItems: arr('Block ids to fill with. Default: the usual fillers (dirt, cobblestone and the like).', str(), { min: 1, max: 16 }),
      maxFillDepth: int('Deepest hole to fill, in layers (default 3); deeper ones are skipped and reported.', { min: 1, max: 64 }),
      dropoff,
      supply: supply('fill material'),
      ...terrainTravel,
      overflow,
      queue,
    },
    ['x1', 'z1', 'x2', 'z2', 'y'],
  ),
  async run(ctx, i) {
    const width = Math.abs(i.x2 - i.x1) + 1
    const depth = Math.abs(i.z2 - i.z1) + 1
    if (width > FLATTEN_MAX_SIDE || depth > FLATTEN_MAX_SIDE) {
      return fail(`area is ${width}×${depth}; at most ${FLATTEN_MAX_SIDE}×${FLATTEN_MAX_SIDE} per task. Split it and queue the pieces.`)
    }
    const { queue: q, ...params } = i
    return startTask(ctx, { type: 'flatten', ...params, ...safeTravel(i) }, q)
  },
}

export const clearArea: Tool = {
  name: 'clear_area',
  description: `Dig out every block in a box, from the top down (task, volume at most ${BOX_MAX_VOLUME}). Chests, drawers, machines, liquids and bedrock are left alone. ${BOX_WORDS}`,
  inputSchema: obj({ ...boxProps, ...terrainTravel, dropoff, overflow, queue }, boxRequired),
  async run(ctx, i) {
    const volume = boxVolume(i)
    if (volume > BOX_MAX_VOLUME) return fail(`box volume is ${volume}; at most ${BOX_MAX_VOLUME} per task. Split it and queue the pieces.`)
    const { queue: q, ...params } = i
    return startTask(ctx, { type: 'clear', ...params, ...safeTravel(i) }, q)
  },
}

/** The neighbours a block can be placed against, by the body's names for them. */
const AGAINST = ['below', 'above', 'north', 'south', 'west', 'east']

export const fillArea: Tool = {
  name: 'fill_area',
  description: `Place a block in every empty spot of a box, bottom up (task, volume at most ${BOX_MAX_VOLUME}). The blocks come from your inventory and "supply". ${BOX_WORDS}`,
  inputSchema: obj(
    {
      ...boxProps,
      item: str('Item id of the block to place.'),
      meta: int(`Its meta (${META_WORDS}).`, { min: 0 }),
      blockMeta: int('The meta every block must end up with, as in place_blocks.', { min: 0, max: 15 }),
      against: str(),
      look: str(),
      shape: str('solid (default), hollow (only the six faces) or walls (only the four sides).', { enum: ['solid', 'hollow', 'walls'] }),
      supply: supply('the block'),
      ...terrainTravel,
      queue,
    },
    [...boxRequired, 'item'],
  ),
  async run(ctx, i) {
    const volume = boxVolume(i)
    if (volume > BOX_MAX_VOLUME) return fail(`box volume is ${volume}; at most ${BOX_MAX_VOLUME} per task. Split it and queue the pieces.`)
    const { queue: q, ...params } = i
    // Without a meta the body takes it as "any kind will do" and would mix several blocks of the same id; the default
    // 0 written in the description has to be really passed to it.
    // With blockMeta but no meta, the body chooses which item to use (one that can come out with that facing), as in
    // place_blocks
    return startTask(ctx, { type: 'fill', ...params, ...safeTravel(i), ...(i.meta === undefined && i.blockMeta !== undefined ? {} : { meta: i.meta ?? 0 }) }, q)
  },
}

export const digBlocks: Tool = {
  name: 'dig_blocks',
  description: `Dig specific blocks, nearest first (task, at most ${BLOCK_LIST_MAX}). A chest, drawer or machine listed here is dug as a player digs it: what is inside drops on the ground. clear_area does whole boxes.`,
  inputSchema: obj({ blocks: arr('Positions to dig.', pos(), { min: 1, max: BLOCK_LIST_MAX }), ...terrainTravel, queue }, ['blocks']),
  run: (ctx, i: TravelOptions & { blocks: unknown[]; queue?: boolean }) => startTask(ctx, { type: 'dig', blocks: i.blocks, ...safeTravel(i) }, i.queue),
}

export const placeBlocks: Tool = {
  name: 'place_blocks',
  description: `Place specific blocks, lowest first (task, at most ${BLOCK_LIST_MAX}). Each needs an existing block next to it to attach to. fill_area does whole boxes.`,
  inputSchema: obj(
    {
      blocks: arr(
        `Each {x, y, z, item, meta?, blockMeta?, against?, look?}: item is the block's item id, meta its meta (${META_WORDS}). blockMeta: the meta it must end up with (how stairs, logs, slabs face). against: the neighbour clicked; look: the way you face (machines, pipes).`,
        obj(
          {
            x: int(),
            y: int(undefined, { min: 0, max: 255 }),
            z: int(),
            item: str(),
            meta: int(undefined, { min: 0 }),
            blockMeta: int(undefined, { min: 0, max: 15 }),
            against: str(undefined, { enum: AGAINST }),
            look: str(undefined, { enum: ['north', 'south', 'west', 'east', 'up', 'down'] }),
          },
          ['x', 'y', 'z', 'item'],
        ),
        { min: 1, max: BLOCK_LIST_MAX },
      ),
      supply: supply('blocks'),
      ...terrainTravel,
      queue,
    },
    ['blocks'],
  ),
  run: (ctx, i: TravelOptions & { blocks: { meta?: number; blockMeta?: number }[]; supply?: unknown[]; queue?: boolean }) =>
    startTask(
      ctx,
      {
        type: 'place',
        // With blockMeta but no meta, the body chooses which item to place with (one that can come out with that
        // facing; a spruce log lying sideways, /5, uses item log:1, for example); otherwise 0 by default
        blocks: i.blocks.map((b) => (b.meta === undefined && b.blockMeta !== undefined ? b : { ...b, meta: b.meta ?? 0 })),
        supply: i.supply,
        ...safeTravel(i),
      },
      i.queue,
    ),
}

// ── Moving items ──

export const depositItems: Tool = {
  name: 'deposit_items',
  description:
    'Walk to a container (a chest or similar, Storage Drawers, a machine, an ME terminal) and put items into it (task). Without "items": everything except tools, food and the ids in "keep". Fails with container_full if it does not fit. Give "container" or "bag".',
  inputSchema: obj({
    container: containerAt,
    bag,
    items: arr(`What to put in, ${EACH_ITEM}. A bag needs this list.`, itemFilter, { min: 1, max: 36 }),
    keep: arr('Item ids to keep in your inventory.', str(), { min: 1, max: 36 }),
    queue,
  }),
  async run(ctx, i: { container?: unknown; bag?: { id: string; meta?: number }; items?: unknown[]; keep?: string[]; queue?: boolean }) {
    const where = containerOrBag(i)
    if ('error' in where) return fail(where.error)
    // The body's rule: putting things into a bag requires saying what (otherwise "everything except tools and food"
    // would empty the whole inventory into it)
    if (i.bag && i.items === undefined) return fail('Putting things into a bag needs "items": list what goes in.')
    return startTask(ctx, { type: 'deposit', container: where.container, items: i.items, keep: i.keep, ...NO_DIG_ON_THE_WAY }, i.queue)
  },
}

export const withdrawItems: Tool = {
  name: 'withdraw_items',
  description:
    'Walk to a container (a chest or similar, Storage Drawers, a machine, an ME terminal) and take items out (task); counts are exact. It ends as done even when there was not enough: "missing" in the result says what. Give "container" or "bag".',
  inputSchema: obj(
    {
      container: containerAt,
      bag,
      items: arr(`What to take, ${EACH_ITEM}.`, itemFilter, { min: 1, max: 36 }),
      fromInputs: bool('For a machine: true takes from its other slots (a mold or shape left there, unused inputs, fuel) instead of its products.'),
      queue,
    },
    ['items'],
  ),
  async run(ctx, i: { container?: unknown; bag?: { id: string; meta?: number }; items: unknown[]; fromInputs?: boolean; queue?: boolean }) {
    const where = containerOrBag(i)
    if ('error' in where) return fail(where.error)
    if (i.fromInputs === true && i.bag) return fail('"fromInputs" is for a machine: give its position as "container", not a bag.')
    return startTask(ctx, { type: 'withdraw', container: where.container, items: i.items, ...(i.fromInputs === true ? { fromInputs: true } : {}), ...NO_DIG_ON_THE_WAY }, i.queue)
  },
}

export const haulItems: Tool = {
  name: 'haul_items',
  brief: '{from, to, items?}: a task, so in routines only: carry items between two containers -> task, state, result',
  description:
    'Carry items from one container to another (chests or similar, or Storage Drawers), in as many trips as it takes (task). Without "items": everything in the source. Your own inventory is not touched.',
  inputSchema: obj(
    {
      from: pos('Source container (chest or drawers).'),
      to: pos('Destination container (chest or drawers).'),
      items: arr(`What to move, ${EACH_ITEM}. Omit for everything.`, itemFilter, { min: 1, max: 36 }),
      queue,
    },
    ['from', 'to'],
  ),
  run: (ctx, i: { from: unknown; to: unknown; items?: unknown[]; queue?: boolean }) =>
    startTask(ctx, { type: 'haul', from: i.from, to: i.to, items: i.items, ...NO_DIG_ON_THE_WAY }, i.queue),
}

export const collectItems: Tool = {
  name: 'collect_items',
  description: 'Pick up items lying on the ground around a position (task). Defaults to around where you stand.',
  inputSchema: obj({
    x: int('x of the center (default: your position).'),
    y: int('y of the center.', { min: 0, max: 255 }),
    z: int('z of the center.'),
    radius: int('Radius in blocks (default 8).', { min: 1, max: 32 }),
    ...terrainTravel,
    queue,
  }),
  async run(ctx, i: TravelOptions & { x?: number; y?: number; z?: number; radius?: number; queue?: boolean }) {
    let center: { x: number; y: number; z: number }
    if (i.x !== undefined && i.y !== undefined && i.z !== undefined) {
      center = { x: i.x, y: i.y, z: i.z }
    } else if (i.x === undefined && i.y === undefined && i.z === undefined) {
      const me = await botBlock(ctx)
      center = { x: me.x, y: me.y, z: me.z }
    } else {
      return fail('give all of x, y, z or none of them')
    }
    return startTask(ctx, { type: 'collect', ...center, radius: i.radius, ...safeTravel(i) }, i.queue)
  },
}

export const giveItems: Tool = {
  name: 'give_items',
  description:
    'Walk up to a player and toss items from your inventory to them (task). Fails with "unreachable" if the player is not around and "no_material" if you carry none of the items.',
  inputSchema: obj(
    {
      player: str('Player name.'),
      items: arr(`What to give, ${EACH_ITEM}.`, itemFilter, { min: 1, max: 36 }),
      queue,
    },
    ['player', 'items'],
  ),
  async run(ctx, i: { player: string; items: unknown[]; queue?: boolean }) {
    if (!PLAYER_NAME_RE.test(i.player)) return fail(`"${i.player}" is not a valid player name`)
    return startTask(ctx, { type: 'give', player: i.player, items: i.items, ...NO_DIG_ON_THE_WAY }, i.queue)
  },
}


/**
 * Right-clicking as a player does: holding something (or with an empty hand), into the air or at a block; which side
 * to click, which point on it and how many clicks in a row can be given.
 * This is the general-purpose hand: whatever has no ready-made tool (eating, putting things on, pressing buttons,
 * pulling levers, double-clicking a drawer to put in everything of its kind) is done with it.
 */
export const useItem: Tool = {
  name: 'use_item',
  description:
    'Player clicks (task): hold a carried item, or omit id for an empty hand. Right-click in air (eat, drink, wear, open), on a block, or an entity from list_entities (shear, feed, etc.); walk into reach first, following a moving entity. left:true taps a block (e.g. chisel) or attacks the entity. Reports attempts and observed changes, not assumed success. Details: inventory manual.',
  inputSchema: obj({
    id: str('Item to hold. Omit for an empty hand (on or entity needed).'),
    meta: int('Its meta. Omit to match any.', { min: 0 }),
    on: pos('Block to click; mutually exclusive with entity. Neither: use in air.'),
    approach: str('For on: walk (default, at most 60s) or current (no movement; needs reach and sight). No automatic flight or landing.', { enum: ['walk', 'current'] }),
    entity: ENTITY,
    side: str('Which face of the block to click (default: the one facing you). For a horizontal face you first walk in front of it.', { enum: USE_SIDES }),
    hit: obj({ x: num(undefined, { min: 0, max: 1 }), y: num(undefined, { min: 0, max: 1 }), z: num(undefined, { min: 0, max: 1 }) }, ['x', 'y', 'z'], 'The point of the block to click, each 0 to 1 from its lowest corner (default: the middle of the face).'),
    times: int('How many clicks in a row (default 1), like holding the button down.', { min: 1, max: 64 }),
    every: int('Ticks between the clicks (default 4).', { min: 1, max: 40 }),
    sneak: bool('true: sneak while using it; some items then do something else.'),
    left: bool('true: attack entity, or tap block on (nothing needing sustained digging is dug). times counts attacks too.'),
    queue,
  }),
  async run(ctx, i: { id?: string; meta?: number; on?: unknown; approach?: 'walk' | 'current'; entity?: { uuid: string; dim: number }; side?: string; hit?: unknown; times?: number; every?: number; sneak?: boolean; left?: boolean; queue?: boolean }) {
    if (i.approach !== undefined && i.on === undefined) return fail('approach is for a block target: give on.')
    if (i.entity !== undefined && i.on !== undefined) return fail('entity and on are mutually exclusive.')
    if (i.left === true && i.on === undefined && i.entity === undefined) return fail('A left click needs on (a block) or entity (a stable identity from list_entities).')
    if (i.id === undefined && i.on === undefined && i.entity === undefined) return fail('Give id (an item to use in air), on (a block), or entity:{uuid,dim}.')
    if (i.on === undefined && (i.side !== undefined || i.hit !== undefined)) return fail('"side" and "hit" say where on a block to click: give the block as "on".')
    const item = i.id === undefined ? undefined : i.meta === undefined ? { id: i.id } : { id: i.id, meta: i.meta }
    return startTask(ctx, { type: 'use', item, on: i.on, approach: i.approach, ...(i.entity === undefined ? {} : { entity: i.entity }), side: i.side, hit: i.hit, times: i.times, every: i.every, sneak: i.sneak, ...(i.left === true ? { left: true } : {}), ...NO_DIG_ON_THE_WAY }, i.queue)
  },
}

// ── Managing tasks ──

export const taskStatus: Tool = {
  name: 'task_status',
  description: 'Your running task with its progress, the queue, and the tasks that ended recently with their results or errors.',
  inputSchema: obj({}),
  async run(ctx) {
    const list = await ctx.bridge.taskList(ctx.botName)
    const lines: string[] = []
    lines.push(`Running: ${list.active ? formatTask(list.active, { params: true }) : 'nothing'}`)
    const queued = list.queue ?? []
    lines.push(queued.length > 0 ? `Queue (${queued.length}):` : 'Queue: empty')
    for (const t of queued.slice(0, 20)) lines.push(`- ${formatTask(t, { params: true })}`)
    const recent = list.recent ?? []
    if (recent.length > 0) {
      lines.push('Recently ended (newest first):')
      const sorted = [...recent].sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
      for (const t of sorted.slice(0, 10)) lines.push(`- ${formatTask(t)}`)
    }
    return lines.join('\n')
  },
}

export const cancelTask: Tool = {
  name: 'cancel_task',
  description: 'Cancel one task by id, or (without id) the running task and the whole queue.',
  inputSchema: obj({ id: str('Task id, e.g. "t42". Omit to cancel everything.') }),
  async run(ctx, i: { id?: string }) {
    let ids: readonly string[] = []
    let n = 0
    ctx.hooks.cancelStart?.()
    try {
      const res = await ctx.bridge.taskCancel(ctx.botName, i.id)
      ids = res.ids ?? []
      n = res.canceled ?? ids.length
    } finally {
      ctx.hooks.cancelEnd?.(ids)
    }
    if (n === 0) return i.id ? `No running or queued task has id ${i.id}.` : 'Nothing was running or queued.'
    return `Canceled ${n} task(s)${ids.length > 0 ? `: ${ids.join(', ')}` : ''}.`
  },
}
