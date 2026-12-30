// Tools that start tasks. Tasks are asynchronous: they are only started here, and the results come back later as
// events.
// Also run_command, which sends a server command as the bot (setting a home, listing homes and joining a team are all
// done with it; the old set_home, list_homes and join_team
// aren't in the list any more but still run when called). haul_items is a library function: not in the list, called
// from routines, and the model calling it directly starts the task too.

import { mapObject } from 'rambda'
import { BridgeError } from '../bridge/protocol.ts'
import type { TaskSpec } from '../bridge/protocol.ts'
import { COMMANDS, COMMAND_MAX_CHARS, COMMAND_REPLY_WAIT_MS, DEFAULT_ALLOWED_COMMANDS, HOME_NAME_RE, PLAYER_NAME_RE, TEAM_ID_RE, WHISPER_COMMAND_RE } from './commands.ts'
import { formatPos, formatTask } from './format.ts'
import { botBlock } from './observe.ts'
import { formatBotTeams } from './quest-actions.ts'
import { defined } from '../util.ts'
import { answered, refusal } from './refusals.ts'
import { arr, bool, int, must, num, obj, pos, str } from './schema.ts'
import type { Schema } from './schema.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext, ToolResult } from './types.ts'
import { errorText } from '../util.ts'
import { ENTITY } from './entities.ts'
import { itemFilter, itemFilters, itemKind, writtenId } from './query.ts'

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

/**
 * A block with a screen (a chest, drawers, a terminal, a machine) is used in turns, which the body keeps for every
 * bot and player. Every tool that works such a block takes its turn the same way and has this one option: by default
 * it waits for the turn (and process_items for a busy machine to be idle), with it it fails at once and says who
 * holds the block and who is ahead.
 */
export const failIfBusy = bool('true: fail instead of waiting for your turn at the block.')
/** The option as the body takes it, on a task or on opening a screen. */
export const turnOption = (i: { failIfBusy?: boolean }): { failIfBusy?: true } => (i.failIfBusy === true ? { failIfBusy: true } : {})


/** The six sides of a block (use_item's side, and which side to click when storing, retrieving and opening GUIs). */
export const USE_SIDES = ['down', 'up', 'north', 'south', 'west', 'east']

/**
 * A container's position for storing and retrieving. With side / sneak it isn't an ordinary right-click on it but a
 * click on that side (sneaking or not), and things go into or come out of whatever GUI opens:
 * a cover on a side of a machine (slot extension) has a GUI of its own, and only this way can its contents be
 * reached.
 */
const containerAt = obj({ x: must(int()), y: must(int()), z: must(int()), side: str(undefined, { enum: USE_SIDES }), sneak: bool() }, 'Position of the container. "side" (a face) and "sneak": that face is clicked, sneaking or not, and the screen that opens is used (a cover on a machine\'s face has its own).')

/**
 * Two opposite corners of a box. The explanation is in the tool's own description (BOX_WORDS) instead of a sentence
 * for each of the six coordinates.
 */
export const boxProps = { x1: int(), y1: int(undefined, { min: 0, max: 255 }), z1: int(), x2: int(), y2: int(undefined, { min: 0, max: 255 }), z2: int() }
const neededBox = mapObject(must)(boxProps)
export const BOX_WORDS = 'The box: any two opposite corners (x1, y1, z1) and (x2, y2, z2).'

/** An entry of an item list. How to write it is explained by the list parameter's description (EACH_ITEM). */
const itemEntry = obj({ id: must(str()), count: int(undefined, { min: 1 }) })
export const EACH_ITEM = 'each {id, count?}; id "mod:name/meta" ("mod:name/*": any meta), no count: all of it'

type ItemEntry = { id: string; count?: number }

/** A list of items as the body takes it; a refusal when an entry is not an exact id. */
const listed = (ctx: ToolContext, items: ItemEntry[] | undefined): { items?: unknown[] } | ToolResult => {
  if (items === undefined) return {}
  const filters = itemFilters(ctx.packdata?.items, items, 'items')
  return 'content' in filters ? filters : { items: filters }
}

/**
 * A carried bag as a container (sent as {item:{id,meta?}} for container in the protocol's deposit / withdraw): the
 * GUI that opens when right-clicking with this carried item.
 */
const bag = str('Instead of "container": a bag you carry, the bag item as "mod:name/meta".')

type Stores = { container?: unknown; bag?: string; failIfBusy?: boolean; queue?: boolean }

/** Only one of container and bag may be given. */
const badContainer = (i: Stores): ToolResult | undefined =>
  (i.container === undefined) === (i.bag === undefined) ? fail('give exactly one of "container" (a position) or "bag" (a bag you carry)') : undefined
/** The container for the task's parameters; a refusal when the bag is not an exact id. */
const containerOf = (ctx: ToolContext, i: Stores): { container: unknown } | ToolResult => {
  if (i.bag === undefined) return { container: i.container }
  const item = itemFilter(ctx.packdata?.items, i.bag, 'bag')
  return 'error' in item ? fail(item.error) : { container: { item } }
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
    res = await ctx.bridge.taskStart(ctx.botName, defined(task) as TaskSpec, mode)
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
    return `Task ${t.id} (${t.type}) added to the end of your queue. Its outcome comes to you by itself when it ends.`
  }
  const dropped = replaced.length > 0 ? ` It replaced ${replaced.length} earlier task(s): ${replaced.join(', ')}.` : ''
  return `Task ${t.id} (${t.type}) started.${dropped} Its outcome comes to you by itself when it ends.`
}

/**
 * How meta is worded when placing blocks (shared by fill_area and place_blocks). Different metas of one id are
 * different blocks (Solid Steel Machine Casing and Steel Pipe Casing),
 * so leaving it out means 0 and only that kind is placed; when neither the inventory nor supply has any more of it,
 * the task stops with no_material instead of substituting another variant.
 */
const BLOCK_ITEM_WORDS = '"mod:name/meta"; only blocks of that meta are placed'

/**
 * The item a block is placed with, for the body: one kind, {item, meta}. With blockMeta the body can choose which
 * item comes out that way, and "mod:name/*" leaves it to choose.
 */
function blockItem(ctx: ToolContext, b: { item: string; blockMeta?: number }, where: string): { item: string; meta?: number } | ToolResult {
  const written = writtenId(b.item)
  if (b.blockMeta !== undefined && written?.any) return { item: written.id }
  const kind = itemKind(ctx.packdata?.items, b.item, where)
  return 'error' in kind ? fail(kind.error) : { item: kind.id, meta: kind.meta }
}

type Rect = TravelOptions & { x1: number; z1: number; x2: number; z2: number; queue?: boolean }
type Box = Rect & { y1: number; y2: number }

/** The failed result for a box too large for one task. */
function tooLarge(b: Box): ToolResult | undefined {
  const volume = (Math.abs(b.x2 - b.x1) + 1) * (Math.abs(b.y2 - b.y1) + 1) * (Math.abs(b.z2 - b.z1) + 1)
  return volume > BOX_MAX_VOLUME ? fail(`box volume is ${volume}; at most ${BOX_MAX_VOLUME} per task. Split it and queue the pieces.`) : undefined
}

const badPlayer = ({ player }: { player: string }): ToolResult | undefined => (PLAYER_NAME_RE.test(player) ? undefined : fail(`"${player}" is not a valid player name`))
const badHomeName = (name: string): ToolResult | undefined => (HOME_NAME_RE.test(name) ? undefined : fail('home names may only contain letters, digits, _ and -'))

const isRefusal = (v: Record<string, unknown> | ToolResult): v is ToolResult => v.isError === true && typeof v.content === 'string'

/**
 * A tool that only starts a task: refuse says what is wrong with the input, params makes the task's parameters of it
 * (or is the refusal, when an item in it is not written as an exact id).
 */
const starts =
  <I extends { queue?: boolean }>(type: string, params: (i: I, ctx: ToolContext) => Record<string, unknown> | ToolResult, refuse: (i: I) => ToolResult | undefined = () => undefined): Tool['run'] =>
  async (ctx, i: I) => {
    const refused = refuse(i)
    if (refused) return refused
    const made = params(i, ctx)
    return isRefusal(made) ? made : startTask(ctx, { type, ...made }, i.queue)
  }

/** Several parts of a task's parameters put together; the first refusal among them is the result. */
const together = (...parts: (Record<string, unknown> | ToolResult)[]): Record<string, unknown> | ToolResult => parts.find(isRefusal) ?? Object.assign({}, ...parts)

/** The tool's own input as the task's parameters, queue aside, with the ways of travelling written out. */
const asGiven = <T extends TravelOptions & { failIfBusy?: boolean; queue?: boolean }>({ queue: _queue, failIfBusy: fb, ...params }: T): Record<string, unknown> => ({
  ...params,
  ...safeTravel(params),
  ...turnOption({ failIfBusy: fb }),
})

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
  dig: bool('Allow extra digging to walk there (default false).'),
  climb,
  maxDrop: int('Largest planned drop in blocks (default 3).', { min: 0, max: 40 }),
  maxWalk: int('Longest walk in blocks (1–256); refuses longer detours.', { min: 1, max: 256 }),
}
export type TravelOptions = { dig?: boolean; climb?: boolean; maxDrop?: number; maxWalk?: number }
export const safeTravel = (i: TravelOptions): TravelOptions => ({
  dig: i.dig ?? false,
  climb: i.climb ?? false,
  maxDrop: i.maxDrop ?? 3,
  ...(i.maxWalk !== undefined ? { maxWalk: i.maxWalk } : {}),
})

/**
 * Walking. With y given, the height is also checked by range (the body's yRange; without it the body goes by its old
 * rule that 2 blocks off still counts as arrived); a target where it can't stand fails right at the start.
 * No pillaring by default (the body's climb defaults to yes, so it is always written out here): leaving blocks in the
 * world should be the model's own choice.
 */
const ignoreThreats = bool('true: keep going while creatures are after you instead of pausing to fight or flee.')
const threatOption = (i: { ignoreThreats?: boolean }): { ignoreThreats?: true } => (i.ignoreThreats === true ? { ignoreThreats: true } : {})

export const goTo: Tool = {
  name: 'go_to',
  description:
    'Walk to a position (task). x and z alone: the ground at that spot; y too when the height matters (feet). At most about 256 blocks a walk; farther: teleport near first (go_home).',
  inputSchema: obj({
    x: must(int()),
    y: int(undefined, { min: 0, max: 255 }),
    z: must(int()),
    range: int('Stop when within this many blocks (default 1); with y, of that height too.', { min: 0, max: 32 }),
    ...terrainTravel,
    fly: bool('false: stay on foot.'),
    takeBack: bool('With climb: on arrival, dig out reachable blocks you stacked.'),
    ignoreThreats,
    queue,
  }),
  run: starts('goto', (i: TravelOptions & { x: number; y?: number; z: number; range?: number; fly?: boolean; takeBack?: boolean; ignoreThreats?: boolean; queue?: boolean }) => ({
    x: i.x,
    y: i.y,
    z: i.z,
    range: i.range,
    yRange: i.y === undefined ? undefined : (i.range ?? 1),
    ...safeTravel(i),
    ...(i.fly === false ? { fly: false } : {}),
    takeBack: i.takeBack === true ? true : undefined,
    ...threatOption(i),
  })),
}

type Walk = { player: string; dig?: boolean; climb?: boolean; queue?: boolean }

export const goToPlayer: Tool = {
  name: 'go_to_player',
  description: 'Walk to a player and stop next to them (task). Fails with "stuck" if you cannot catch up within 5 minutes.',
  inputSchema: obj({ player: must(str('Player name.')), range: int('Stop when within this many blocks (default 2).', { min: 1, max: 32 }), dig: walkDig, climb, queue }),
  run: starts('goto_player', (i: Walk & { range?: number }) => ({ player: i.player, range: i.range, dig: i.dig === true, climb: i.climb === true }), badPlayer),
}

export const followPlayer: Tool = {
  name: 'follow_player',
  description: 'Keep following a player until you cancel it or start another task (task that never ends by itself).',
  inputSchema: obj({ player: must(str('Player name.')), distance: int('Distance to keep (default 3).', { min: 1, max: 32 }), dig: walkDig, climb, queue }),
  run: starts('follow', (i: Walk & { distance?: number }) => ({ player: i.player, distance: i.distance, dig: i.dig === true, climb: i.climb === true }), badPlayer),
}

export const goHome: Tool = {
  name: 'go_home',
  description:
    'Teleport to one of your homes with /home (task). Homes are set with run_command ("sethome <name>"). Fails with "invalid" if there is no home of that name.',
  inputSchema: obj({ name: must(str('Home name.')), queue }),
  run: starts('home', (i: { name: string; queue?: boolean }) => ({ name: i.name }), (i) => badHomeName(i.name)),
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
    'Run one server command as yourself and get what the server replies. An allow list on the game server decides which commands you may run. Examples: "sethome base", "home list", "team join <team>" (travel and failures manuals).',
  inputSchema: obj({ command: must(str('The command line, without the leading "/", e.g. "sethome base".')) }),
  async run(ctx, i: { command: string }): Promise<ToolResult> {
    const command = i.command.trim().replace(/^\/+\s*/, '')
    if (command.length === 0) return fail('The command is empty.')
    if (/[\u0000-\u001f\u007f\u00a7]/.test(command)) return fail('A command is one line of plain text: no line breaks, control characters or colour codes.')
    if (WHISPER_COMMAND_RE.test(command)) return fail('Not done: the talk line speaks to players. Tell it in the text that ends your turn, or with report.')
    if (command.length > COMMAND_MAX_CHARS) return fail(`The command is ${command.length} characters; the game server takes at most ${COMMAND_MAX_CHARS}.`)
    // Not on the allow list: say so truthfully and give the default list for reference (the body doesn't tell us
    // the current one)
    const output = await answered(() => sendCommand(ctx, command), refusal({
      denied: (why) => (/allow list/i.test(why)
        ? `The game server refused "/${command}": it is not on its allow list. Asking again gives the same answer. ` +
          `The list is in the mod's config (allowedCommands) and cannot be read from here; unless your owner changed it, it holds: ${DEFAULT_ALLOWED_COMMANDS.join(', ')}. A human can run the command, or your owner can add it to the list.`
        : undefined),
    }))
    if ('content' in output) return output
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
  inputSchema: obj({
    name: must(str('Home name: letters, digits, _ and - only.', { maxLength: 32 })),
    note: str('What this place is, e.g. "main storage room".', { maxLength: 200 }),
  }),
  async run(ctx, i: { name: string; note?: string }) {
    const badName = badHomeName(i.name)
    if (badName) return badName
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

/** Accepts pending invites across ServerUtilities claims, GTNH Teams, and BetterQuesting parties (falls back to /team join on older bodies). */
export const joinTeam: Tool = {
  name: 'join_team',
  description:
    'Accept pending invites across ServerUtilities claims (/team), GTNH Teams (/gtnhteam, shared vending wallet & ore veins), and BetterQuesting parties (shared quests & vending trade unlocks). Pass no arguments to accept all pending invites, or "team" to match a specific team/party.',
  inputSchema: obj({ team: str('Optional team or party name/id filter.', { maxLength: 64 }) }),
  async run(ctx, i: { team?: string }) {
    const wanted = i.team?.trim() || undefined
    if (wanted !== undefined && /\s/.test(wanted) && !/^[\w\s'-]+$/.test(wanted)) {
      return fail('team filter contains invalid characters')
    }
    try {
      const res = await ctx.bridge.botTeams(ctx.botName, { action: 'join', ...(wanted ? { team: wanted } : {}) })
      ctx.questProgress?.forget(ctx.botName)
      const text = formatBotTeams(ctx.botName, res)
      if (wanted !== undefined && (res.joined ?? []).length === 0 && (res.notes ?? []).some((n) => /could not|not invited|failed|error/i.test(n))) {
        return fail(text)
      }
      return { content: text, data: res }
    } catch (e) {
      if (!(e instanceof BridgeError) || e.code !== 'unknown_method') throw e
    }
    if (!wanted) return fail('team id is required on older servers without bot.teams')
    if (!TEAM_ID_RE.test(wanted)) return fail('team ids may only contain letters, digits, _ and -')
    const output = (await sendCommand(ctx, COMMANDS.joinTeam(wanted))).join(' | ')
    if (/not found|not invited|can(?:'|no)t|denied|permission/i.test(output)) return fail(`Could not join. The server replied: ${output}`)
    return `Ran /team join ${wanted}. The server replied: ${output || '(nothing)'}`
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
  inputSchema: obj({
    x1: must(int()),
    z1: must(int()),
    x2: must(int()),
    z2: must(int()),
    y: must(int('y of the top ground layer afterwards.', { min: 0, max: 255 })),
    fill: bool('Fill holes at y and below (default true).'),
    fillItems: arr('Block ids to fill with. Default: the usual fillers (dirt, cobblestone and the like).', str(), { min: 1, max: 16 }),
    maxFillDepth: int('Deepest hole to fill, in layers (default 3); deeper ones are skipped and reported.', { min: 1, max: 64 }),
    dropoff,
    supply: supply('fill material'),
    ...terrainTravel,
    overflow,
    failIfBusy,
    queue,
  }),
  run: starts('flatten', asGiven, (i: Rect) => {
    const width = Math.abs(i.x2 - i.x1) + 1
    const depth = Math.abs(i.z2 - i.z1) + 1
    const fits = width <= FLATTEN_MAX_SIDE && depth <= FLATTEN_MAX_SIDE
    return fits ? undefined : fail(`area is ${width}×${depth}; at most ${FLATTEN_MAX_SIDE}×${FLATTEN_MAX_SIDE} per task. Split it and queue the pieces.`)
  }),
}

export const clearArea: Tool = {
  name: 'clear_area',
  description: `Dig out every block in a box, from the top down (task, volume at most ${BOX_MAX_VOLUME}). Chests, drawers, machines, liquids and bedrock are left alone. ${BOX_WORDS}`,
  inputSchema: obj({ ...neededBox, ...terrainTravel, dropoff, overflow, failIfBusy, queue }),
  run: starts('clear', asGiven, tooLarge),
}

/** The neighbours a block can be placed against, by the body's names for them. */
const AGAINST = ['below', 'above', 'north', 'south', 'west', 'east']

export const fillArea: Tool = {
  name: 'fill_area',
  description: `Place a block in every empty spot of a box, bottom up (task, volume at most ${BOX_MAX_VOLUME}). The blocks come from your inventory and "supply". ${BOX_WORDS}`,
  inputSchema: obj({
    ...neededBox,
    item: must(str(`Item id of the block to place: ${BLOCK_ITEM_WORDS}.`)),
    blockMeta: int('The meta every block must end up with, as in place_blocks.', { min: 0, max: 15 }),
    against: str(),
    look: str(),
    shape: str('solid (default), hollow (only the six faces) or walls (only the four sides).', { enum: ['solid', 'hollow', 'walls'] }),
    supply: supply('the block'),
    ...terrainTravel,
    failIfBusy,
    queue,
  }),
  run: starts(
    'fill',
    // Without a meta the body takes it as "any kind will do" and would mix several blocks of the same id, so the
    // meta is always passed to it.
    // With blockMeta and "mod:name/*", the body chooses which item to use (one that can come out with that facing),
    // as in place_blocks
    (i: Box & { item: string; blockMeta?: number }, ctx) => together(asGiven(i), blockItem(ctx, i, 'item')),
    tooLarge,
  ),
}

export const digBlocks: Tool = {
  name: 'dig_blocks',
  description: `Dig specific blocks, nearest first (task, at most ${BLOCK_LIST_MAX}). A chest, drawer or machine listed here is dug as a player digs it: what is inside drops on the ground. clear_area does whole boxes.`,
  inputSchema: obj({ blocks: must(arr('Positions to dig.', pos(), { min: 1, max: BLOCK_LIST_MAX })), ...terrainTravel, ignoreThreats, queue }),
  run: starts('dig', (i: TravelOptions & { blocks: unknown[]; ignoreThreats?: boolean; queue?: boolean }) => ({ blocks: i.blocks, ...safeTravel(i), ...threatOption(i) })),
}

export const placeBlocks: Tool = {
  name: 'place_blocks',
  description: `Place specific blocks, lowest first (task, at most ${BLOCK_LIST_MAX}). Each needs an existing block next to it to attach to. fill_area does whole boxes.`,
  inputSchema: obj({
    blocks: must(arr(
      `Each {x, y, z, item, blockMeta?, against?, look?}: item is the block's item id, ${BLOCK_ITEM_WORDS}. blockMeta: the meta it must end up with (how stairs, logs, slabs face); with it, item "mod:name/*" takes whichever item comes out that way. against: the neighbour clicked; look: the way you face (machines, pipes).`,
      obj({
        x: must(int()),
        y: must(int(undefined, { min: 0, max: 255 })),
        z: must(int()),
        item: must(str()),
        blockMeta: int(undefined, { min: 0, max: 15 }),
        against: str(undefined, { enum: AGAINST }),
        look: str(undefined, { enum: ['north', 'south', 'west', 'east', 'up', 'down'] }),
      }),
      { min: 1, max: BLOCK_LIST_MAX },
    )),
    supply: supply('blocks'),
    ...terrainTravel,
    failIfBusy,
    queue,
  }),
  run: starts('place', (i: TravelOptions & { blocks: { item: string; blockMeta?: number }[]; supply?: unknown[]; failIfBusy?: boolean; queue?: boolean }, ctx) => {
    // With blockMeta and "mod:name/*", the body chooses which item to place with (one that can come out with that
    // facing; a spruce log lying sideways, /5, uses item log:1, for example)
    const blocks: unknown[] = []
    for (const [n, b] of i.blocks.entries()) {
      const item = blockItem(ctx, b, `blocks[${n}].item`)
      if ('content' in item) return item
      blocks.push({ ...b, ...item })
    }
    return { blocks, supply: i.supply, ...safeTravel(i), ...turnOption(i) }
  }),
}

// ── Moving items ──

export const depositItems: Tool = {
  name: 'deposit_items',
  description:
    'Walk to a container (a chest or similar, Storage Drawers, a machine, an ME terminal) and put items into it (task). Without "items": everything except tools, food and the ids in "keep". Fails with container_full if it does not fit. Give "container" or "bag". "slots": only into those slots, waiting while they keep emptying.',
  inputSchema: obj({
    container: containerAt,
    bag,
    items: arr(`What to put in, ${EACH_ITEM}. A bag needs this list.`, itemEntry, { min: 1, max: 36 }),
    keep: arr('Item ids to keep in your inventory.', str(), { min: 1, max: 36 }),
    slots: arr('Slot numbers, as open_screen lists them.', int(undefined, { min: 0 }), { min: 1, max: 54 }),
    failIfBusy,
    queue,
  }),
  run: starts(
    'deposit',
    (i: Stores & { items?: ItemEntry[]; keep?: string[]; slots?: number[] }, ctx) =>
      together(i.slots && !i.bag ? { container: { ...(i.container as object), slots: i.slots } } : containerOf(ctx, i), listed(ctx, i.items), { keep: i.keep, ...NO_DIG_ON_THE_WAY, ...turnOption(i) }),
    // The body's rule: putting things into a bag requires saying what (otherwise "everything except tools and food"
    // would empty the whole inventory into it)
    (i) => badContainer(i) ?? (i.bag && i.items === undefined ? fail('Putting things into a bag needs "items": list what goes in.') : i.bag && i.slots !== undefined ? fail('"slots" are slots of the screen a block opens: give its position as "container", not a bag.') : undefined),
  ),
}

export const withdrawItems: Tool = {
  name: 'withdraw_items',
  description:
    'Walk to a container (a chest or similar, Storage Drawers, a machine, an ME terminal) and take items out (task); counts are exact. It ends as done even when there was not enough: "missing" in the result says what. Give "container" or "bag".',
  inputSchema: obj({
    container: containerAt,
    bag,
    items: must(arr(`What to take, ${EACH_ITEM}.`, itemEntry, { min: 1, max: 36 })),
    fromInputs: bool('For a machine: true takes from its other slots (a mold or shape left there, unused inputs, fuel) instead of its products.'),
    failIfBusy,
    queue,
  }),
  run: starts(
    'withdraw',
    (i: Stores & { items: ItemEntry[]; fromInputs?: boolean }, ctx) => together(containerOf(ctx, i), listed(ctx, i.items), { ...(i.fromInputs === true ? { fromInputs: true } : {}), ...NO_DIG_ON_THE_WAY, ...turnOption(i) }),
    (i) => badContainer(i) ?? (i.fromInputs === true && i.bag ? fail('"fromInputs" is for a machine: give its position as "container", not a bag.') : undefined),
  ),
}

export const haulItems: Tool = {
  name: 'haul_items',
  brief: '{from, to, items?}: a task, so in routines only: carry items between two containers -> task, state, result',
  description:
    'Carry items from one container to another (chests or similar, or Storage Drawers), in as many trips as it takes (task). Without "items": everything in the source. Your own inventory is not touched.',
  inputSchema: obj({
    from: must(pos('Source container (chest or drawers).')),
    to: must(pos('Destination container (chest or drawers).')),
    items: arr(`What to move, ${EACH_ITEM}. Omit for everything.`, itemEntry, { min: 1, max: 36 }),
    failIfBusy,
    queue,
  }),
  run: starts('haul', (i: { from: unknown; to: unknown; items?: ItemEntry[]; failIfBusy?: boolean; queue?: boolean }, ctx) => together({ from: i.from, to: i.to }, listed(ctx, i.items), NO_DIG_ON_THE_WAY, turnOption(i))),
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
    ignoreThreats,
    queue,
  }),
  async run(ctx, i: TravelOptions & { x?: number; y?: number; z?: number; radius?: number; ignoreThreats?: boolean; queue?: boolean }) {
    const coordinates = [i.x, i.y, i.z].filter((v) => v !== undefined).length
    if (coordinates !== 0 && coordinates !== 3) return fail('give all of x, y, z or none of them')
    const { x, y, z } = coordinates === 3 ? i : await botBlock(ctx)
    return startTask(ctx, { type: 'collect', x, y, z, radius: i.radius, ...safeTravel(i), ...threatOption(i) }, i.queue)
  },
}

export const giveItems: Tool = {
  name: 'give_items',
  description:
    'Walk up to a player and toss items from your inventory to them (task). Fails with "unreachable" if the player is not around and "no_material" if you carry none of the items.',
  inputSchema: obj({
    player: must(str('Player name.')),
    items: must(arr(`What to give, ${EACH_ITEM}.`, itemEntry, { min: 1, max: 36 })),
    queue,
  }),
  run: starts<{ player: string; items: ItemEntry[]; queue?: boolean }>('give', (i, ctx) => together({ player: i.player }, listed(ctx, i.items), NO_DIG_ON_THE_WAY), badPlayer),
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
    id: str('Item to hold: "mod:name/meta" ("mod:name/*": any meta). Omit for an empty hand (on or entity needed).'),
    on: pos('Block to click; mutually exclusive with entity. Neither: use in air.'),
    approach: str('For on: walk (default, at most 60s) or current (no movement; needs reach and sight). No automatic flight or landing.', { enum: ['walk', 'current'] }),
    entity: ENTITY,
    side: str('Which face of the block to click (default: the one facing you). For a horizontal face you first walk in front of it.', { enum: USE_SIDES }),
    hit: obj({ x: must(num(undefined, { min: 0, max: 1 })), y: must(num(undefined, { min: 0, max: 1 })), z: must(num(undefined, { min: 0, max: 1 })) }, 'The point of the block to click, each 0 to 1 from its lowest corner (default: the middle of the face).'),
    times: int('How many clicks in a row (default 1), like holding the button down.', { min: 1, max: 64 }),
    every: int('Ticks between the clicks (default 4).', { min: 1, max: 40 }),
    sneak: bool('true: sneak while using it; some items then do something else.'),
    left: bool('true: attack entity, or tap block on (nothing needing sustained digging is dug). times counts attacks too.'),
    queue,
  }),
  async run(ctx, i: { id?: string; on?: unknown; approach?: 'walk' | 'current'; entity?: { uuid: string; dim: number }; side?: string; hit?: unknown; times?: number; every?: number; sneak?: boolean; left?: boolean; queue?: boolean }) {
    if (i.approach !== undefined && i.on === undefined) return fail('approach is for a block target: give on.')
    if (i.entity !== undefined && i.on !== undefined) return fail('entity and on are mutually exclusive.')
    if (i.left === true && i.on === undefined && i.entity === undefined) return fail('A left click needs on (a block) or entity (a stable identity from list_entities).')
    if (i.id === undefined && i.on === undefined && i.entity === undefined) return fail('Give id (an item to use in air), on (a block), or entity:{uuid,dim}.')
    if (i.on === undefined && (i.side !== undefined || i.hit !== undefined)) return fail('"side" and "hit" say where on a block to click: give the block as "on".')
    const item = i.id === undefined ? undefined : itemFilter(ctx.packdata?.items, i.id, 'id')
    if (item && 'error' in item) return fail(item.error)
    return startTask(ctx, { type: 'use', item, on: i.on, approach: i.approach, ...(i.entity === undefined ? {} : { entity: i.entity }), side: i.side, hit: i.hit, times: i.times, every: i.every, sneak: i.sneak, ...(i.left === true ? { left: true } : {}), ...NO_DIG_ON_THE_WAY }, i.queue)
  },
}

/**
 * Killing creatures. The body's reflex does the fighting by its own rules (it weighs the fight first and does not
 * take one it would lose); this names the targets to it.
 */
export const attack: Tool = {
  name: 'attack',
  description:
    'Kill creatures (task): entities from list_entities. Takes your best weapon, shoots from afar or walks up and hits until each is dead. A fight you would lose fails with outmatched and the numbers. What comes after you is fought or fled by reflex, without this. Details: combat manual.',
  inputSchema: obj({
    entities: must(arr('Targets, all in your dimension.', obj({ uuid: must(str()), dim: must(int()) }), { min: 1, max: 16 })),
    queue,
  }),
  async run(ctx, i: { entities: { uuid: string; dim: number }[]; queue?: boolean }) {
    return startTask(ctx, { type: 'attack', entities: i.entities }, i.queue)
  },
}

// ── Managing tasks ──

export const taskStatus: Tool = {
  name: 'task_status',
  description: 'Your running task with its progress, the queue, and the tasks that ended recently with their results or errors.',
  inputSchema: obj({}),
  async run(ctx) {
    const list = await ctx.bridge.taskList(ctx.botName)
    const queued = list.queue ?? []
    const recent = [...(list.recent ?? [])].sort((a, b) => (b.finishedAt ?? 0) - (a.finishedAt ?? 0))
    return [
      `Running: ${list.active ? formatTask(list.active, { params: true }) : 'nothing'}`,
      ...(list.active ? ['You hear by yourself when it ends (its outcome wakes you; with a queue, as each task ends).'] : []),
      queued.length > 0 ? `Queue (${queued.length}):` : 'Queue: empty',
      ...queued.slice(0, 20).map((t) => `- ${formatTask(t, { params: true })}`),
      ...(recent.length > 0 ? ['Recently ended (newest first):'] : []),
      ...recent.slice(0, 10).map((t) => `- ${formatTask(t)}`),
    ].join('\n')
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
