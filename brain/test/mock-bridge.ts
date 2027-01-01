// Mock bridge: a server implemented by docs/PROTOCOL.md that stands in for the mod in the game.
// Its behavior follows the real mod (response fields, the order of events and responses, command echoes and the shape
// of task results were all measured against the test server),
// while the world itself is fake: a small piece of fixed terrain, a chest, a set of drawers, a crafting table, a
// blueprint, a recipe book with only a dozen items,
// a quest book with only six quests, two GregTech machines (a lathe with power and an assembler without) and one real
// player.
// Tests can push events by script, have tasks end as set, drop connections and simulate a server restart.
// It also runs on its own, for looking at the panel by hand:
//   npm run mock-bridge -- [--port 25600] [--token mock-token] [--auto 5000] [--bot Alu]
// The default port is 25600. Mock services use only 25600–25699 or temporary ports; the ports of game servers and the
// real mod are always refused (see ports.ts).
// When run on its own it reads commands from standard input; type help for the list.

import crypto from 'node:crypto'
import net from 'node:net'
import readline from 'node:readline'
import zlib from 'node:zlib'
import { countBy, pick } from 'rambda'
import type { BlockPos, SkinProperty, Tank, TaskInfo, TaskState, Vec3 } from '../src/bridge/protocol.ts'
import { MockSquad } from './mock-squad.ts'
import { MOCK_BRIDGE_DEFAULT_PORT, checkMockPort } from './ports.ts'

type Json = Record<string, unknown>

type Kind = { id: string; meta: number }
type TaskError = { code: string; message: string; detail?: Json }

/** How a task ends: failed when it has an error, otherwise done. */
interface Outcome {
  result?: Json
  error?: TaskError
}

export interface MockTask extends TaskInfo {
  /** As in the real mod, type is in params too. */
  params: Json
  progress: { done: number; total: number; phase: string; note: string }
  createdAt: number
  error?: TaskError
}

export interface MockStack extends Kind {
  count: number
  name: string
}

export interface MockItem extends MockStack {
  slot: number
  durability?: number
}

export interface MockBot {
  name: string
  /** Which player it is: decided when created, unchanged by renaming. */
  uuid: string
  /** The signed skin (given by bot.spawn or bot.profile). */
  skin?: SkinProperty
  online: boolean
  dim: number
  pos: Vec3
  health: number
  food: number
  inventory: MockItem[]
  settings: Json
  homes: string[]
  task: MockTask | null
  queue: MockTask[]
  /** Those that ended recently, newest first. */
  recent: MockTask[]
  /**
   * What is worn on the back (the slot of the Adventure Backpack mod): put there by tests. data is exactly as the
   * real body gives it (a copter pack's wearableData.status is 0 off, 1 normal, 2 hover).
   */
  worn?: (MockStack & { slot: string; tanks?: MockTank[]; data?: Json })[]
}

export interface MockContainer extends BlockPos {
  id: string
  name: string
  slots: number
  items: (MockStack & { dataSlots?: number[]; moreDataSlots?: number })[]
  /**
   * Drawers (Storage Drawers) are "drawers": count is the real stock and slots the number of compartments.
   * "drawer_controller" is a drawer controller: it holds nothing itself and manages all drawers.
   */
  kind?: 'drawers' | 'drawer_controller'
  /** Hoppers and pipes attached to it (then it is an automated container). */
  attached?: (BlockPos & { name: string; kind: string })[]
  /** Its fluid tanks (tanks, super tanks). */
  tanks?: MockTank[]
}

/** A fake blueprint. A readable one has a size and what each cell is; an unreadable one only a name and the reason. */
export interface MockBlueprint {
  name: string
  size: BlockPos
  /** kinds[0] is "no block here". byHand: why a person has to place it. */
  kinds: { id: string; meta: number; name: string; byHand?: string }[]
  /**
   * Each cell is an index into kinds: cells[x + (y * size.z + z) * size.x], in the same order as in a .schematic
   * file.
   */
  cells: Uint16Array
}
export type MockBlueprintFile = MockBlueprint | { name: string; error: string }

/** An item in the fake recipe book, with how it is made. */
export interface MockRecipeItem extends Kind {
  name: string
  /** The ore dictionary names it is registered under. */
  ores?: string[]
  crafting?: MockCrafting[]
  /** Machine recipes in the shape of an entry of machines in the protocol's recipe.find. */
  machines?: Json[]
  smeltedFrom?: MockStack[]
}

/** A GregTech single-block processing machine. */
export interface MockMachine extends BlockPos {
  name: string
  /** Which kind of recipe it runs: the same word as machine in the recipe book's machine recipes. */
  recipes: string
  /**
   * The id + meta of this machine as an item, and the page of the recipes it runs in the recipe book (for matching
   * with the local one).
   */
  id?: string
  meta?: number
  recipeKey?: string
  /** The machine's tier: ULV, LV, MV, … */
  tier: string
  inputSlots: number
  /** 0 means no power. */
  storedEU: number
  inputVoltage: number
  /** Processing something else. */
  active?: boolean
  /** Switched off by someone. */
  switchedOff?: boolean
  /** Reason the machine shut itself down (e.g. "Shut down due to power loss."). */
  shutdownReason?: string
  /** Stalled due to power or steam loss. */
  powerfail?: boolean
  /** Single-block steam machine whose exhaust face is blocked. */
  ventBlocked?: boolean
  ventSide?: string
  /** If set, a collecting process task stalls with a powerfail after completing at most this many rounds. */
  powerfailAfterRounds?: number
  /**
   * What is in the input slots now (molds and dies the owner left there). With it the machine appears in
   * world.containers like a real one (kind:"machine"),
   * withdraw with fromInputs can take them out, and deposit can put them back; when the occupied slots plus what is
   * to be put in exceed inputSlots, process can't put anything in.
   */
  inputs?: MockStack[]
  /**
   * What is in the output slots now: process without collect leaves the products here, and withdraw (without
   * fromInputs) takes from here.
   */
  outputs?: MockStack[]
  /** The programmed circuit set in the GUI (0 or absent is none). Set by process without collect, it isn't changed back. */
  circuit?: number
  /**
   * Further fields of this machine in world.machines, given out as they are. Controllers of multiblock machines
   * depend on it:
   * kind:"multiblock", formed, heat, idleReason, inputBuses / outputBuses / inputHatches (buses and hatches, which
   * can have attached).
   */
  more?: Json
  /**
   * Covers on its sides. Those that hold items (slot extensions) have slots and items: these aren't in the machine's
   * own slots, and getting them takes clicking that side while sneaking.
   */
  covers?: MockCover[]
  /** What is in its fluid tanks now (an empty tank has only capacity). */
  tanks?: MockTank[]
  /**
   * Everything it knows about itself (given out when world.block has detail): what it tells a scanner, and the saved
   * data.
   */
  says?: string[]
  saved?: Json
  /**
   * What its GUI has besides slots (switches, options, buttons, …). With it, screen.open on this machine opens its
   * own GUI:
   * the input slots and an output slot, plus these controls, a fluid slot per tank and a tab per cover that holds
   * items (cover_panel_<side>).
   */
  controls?: MockControl[]
  /** The buttons that were pressed (for tests to look at). */
  pressed?: string[]
  /** What feeds it by itself (pipes and covers on its input faces), as world.block gives them. */
  feeds?: Json[]
  /** It is running a recipe that nobody in line started. */
  runningOther?: boolean
}

/** A control in a machine's GUI: its names (panel, key) are the GUI's own. */
export interface MockControl {
  panel: string
  key: string
  kind: 'switch' | 'number' | 'text' | 'choice' | 'button' | 'value'
  value?: boolean | number | string
  options?: string[]
  readOnly?: boolean
}

/** A cover on one side of a machine. */
export interface MockCover extends Kind {
  side: string
  name: string
  /** Only covers that hold items have it. */
  slots?: number
  items?: MockStack[]
}

export type MockTank = Tank & { capacity: number }

/** An empty tank has only a capacity. */
const describeTank = (t: MockTank): Json => ((t.amount ?? 0) > 0 ? { ...t } : { amount: 0, capacity: t.capacity })

/** Gives out covers and fluid tanks in the protocol's form (in world.block, world.containers and world.machines). */
const describeCover = (c: MockCover): Json => ({
  ...pick(['side', 'id', 'meta', 'name'])(c),
  screen: true,
  ...(c.slots !== undefined ? { slots: c.slots, usedSlots: (c.items ?? []).length, items: (c.items ?? []).map((i) => ({ ...i })), moreKinds: 0 } : {}),
})
const attachments = (x: { covers?: MockCover[]; tanks?: MockTank[] }): Json => ({
  ...(x.covers?.length ? { covers: x.covers.map(describeCover) } : {}),
  ...(x.tanks?.length ? { tanks: x.tanks.map(describeTank) } : {}),
})

interface MockSlot {
  kind: 'in' | 'out' | 'ghost'
  item?: MockStack
}

/**
 * A machine the body doesn't know: a block with a GUI (a vanilla furnace, another mod's machine). The body only knows
 * which slots its GUI has and which of them accept nothing (output slots).
 * What it does by itself is in recipes: once the slots that accept things have all of inputs (and fuel for those that
 * need it), they become outputs in the output slot.
 */
export interface MockDevice extends BlockPos {
  id: string
  name: string
  /**
   * Its own slots in the GUI, numbered by index: in accepts things, out only gives products (takesNothing), ghost
   * only displays.
   */
  slots: MockSlot[]
  recipes: { inputs: (Kind & { count: number })[]; fuel?: Kind; outputs: MockStack[] }[]
  /** How many more rounds the fuel that is burning lasts (one piece of fuel burns for 8 rounds). */
  burning?: number
}

/**
 * A quest in the fake quest book. tasks / rewards have the shape of the protocol's quest.get (without complete, which
 * is worked out per player).
 */
export interface MockQuest {
  /** The quest book's own number: a short hexadecimal number for old quests and a full UUID for new ones. */
  id: string
  name: string
  /** The chapter it is in. */
  line: string
  description: string
  /** The ids of the prerequisites. */
  requires: string[]
  tasks: Json[]
  rewards: Json[]
}

/**
 * An ingredient: a definite item (id; without meta any variant), or an ore dictionary name (ore). tool is a tool
 * that only wears and isn't consumed.
 */
interface MockIngredient {
  count: number
  id?: string
  meta?: number
  ore?: string
  tool?: boolean
}

export interface MockCrafting {
  /** How many one craft gives. */
  gives: number
  grid: '2x2' | '3x3'
  ingredients: MockIngredient[]
  /** Another mod's own recipe type whose ingredients can't be read. */
  unreadable?: boolean
}

export interface RecordedRequest {
  method: string
  params: Json
  client: string
}

export interface MockBridgeOptions {
  host?: string
  port?: number
  token?: string
  /** Tasks finish automatically this long after they start; without it the test has to call finishTask itself. */
  autoFinishMs?: number
  /** The bots that are online from the start. */
  bots?: string[]
}

interface Conn {
  socket: net.Socket
  authed: boolean
  client: string
  buffer: string
}

class RpcError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

/** What the body does with a type of task. One without anything here is only accepted, and ends with a sample result. */
interface TaskRules {
  /** What the real mod refuses with bad_request before a task exists. */
  check?: (spec: Json) => void
  /** Why the task is bound to fail from the start. */
  doomed?: (bot: MockBot, p: Json) => Outcome | undefined
  /** How a task ends that is over in its first moment; undefined when it goes on. */
  begins?: (bot: MockBot, p: Json) => Outcome | undefined
  /** How it ends naturally, worked out from the fake world. */
  ends?: (bot: MockBot, p: Json) => Outcome
}

/** The keys the real mod reports on a server with Adventure Backpack (bot.keys). */
export const MOCK_KEYS = [
  { key: 'keys.adventureBackpack.openInventory', name: 'Open Inventory', category: 'Adventure Backpack' },
  { key: 'keys.adventureBackpack.toggleActions', name: 'Toggle Actions', category: 'Adventure Backpack' },
]

/**
 * GUIs drawn only in the client (the real body says this in bot.keys and for screen.open with the quest book in
 * hand).
 */
export const MOCK_CLIENT_ONLY = {
  screen: 'the quest book (BetterQuesting)',
  item: { id: 'questbook:ItemQuestBook' },
  key: 'key.betterquesting.quests',
  keyName: 'Open Quests',
  instead: ['quest.submit', 'quest.check', 'quest.choose', 'quest.claim'],
}

/** The real mod's default allowedCommands. An entry can have several words: team join only allows team join …. */
const ALLOWED_COMMANDS = ['home', 'sethome', 'delhome', 'homes', 'spawn', 'back', 'tell', 'msg', 'w', 'tpa', 'tpaccept', 'team join', 'gtnhteam accept', 'gtnhteam deny', 'gtnhteam info', 'chunks claim', 'chunks unclaim', 'chunks load', 'chunks unload', 'chunks info']

/** A command has at most 100 characters including the slash. */
const COMMAND_MAX_CHARS = 99
/** Measured: 9 messages at once all go through and the 10th is refused; it recovers after 1 second. */
const CHAT_BURST = 9
const CHAT_BURST_WINDOW_MS = 1000
/** The walking limit (config maxTravel). */
const MAX_TRAVEL = 256
/** Block items that can be held and placed in the fake world (use right-clicking a block places one). */
const MOCK_BLOCK_ITEM = /stairs|slab|minecraft:log|planks|minecraft:stone$|cobblestone|minecraft:dirt$|ladder|blockcasings/
/** GregTech's wrench (one of gt.metatool.01): the tool that takes machine casings apart in the fake world. */
const MOCK_WRENCH = 'gregtech:gt.metatool.01'
/** GregTech's items: one id, the meta says which. */
const GT_ITEM = 'gregtech:gt.metaitem.01'
/** The limit of the task queue. */
const MAX_QUEUE = 32

/** The welcome messages the server sends the bot when it comes online (a dozen lines on a real server). */
const JOIN_MESSAGES = ['A magic bubble of protection appears...', 'Welcome to GregTech: New Horizons 2.9.0', 'Visit our Discord at https://discord.gg/gtnh']

/** Beyond this range counts as "chunk not loaded". */
const LOADED_RADIUS = 1000

/** The size limit of blueprint files, the same as the real mod's. */
const BLUEPRINT_MAX_BYTES = 2 * 1024 * 1024
/** The widest area the blueprint task handles at once. */
const BLUEPRINT_MAX_SIDE = 64
/** Each table of blueprint.check has at most 30 kinds, and in task results at most 8. */
const BLUEPRINT_LIST_LIMIT = 30
const BLUEPRINT_SUMMARY_LIMIT = 8
const BLUEPRINT_FOLDER = 'config/aiplayer/schematics'
/** GregTech's voltage tiers from low to high. */
const TIERS = ['ULV', 'LV', 'MV', 'HV', 'EV', 'IV', 'LuV', 'ZPM', 'UV', 'UHV']
/** The range in which the craft task looks for a crafting table. */
const CRAFT_TABLE_SEARCH = 24
const NO_TABLE = `this recipe needs a crafting table and none is within ${CRAFT_TABLE_SEARCH} blocks; give the position of one`
/** Where the cell outside each side of a block is, seen from the block. */
const SIDES: Record<string, Vec3> = {
  down: { x: 0, y: -1, z: 0 },
  up: { x: 0, y: 1, z: 0 },
  north: { x: 0, y: 0, z: -1 },
  south: { x: 0, y: 0, z: 1 },
  west: { x: -1, y: 0, z: 0 },
  east: { x: 1, y: 0, z: 0 },
}
/** What world.block says of a solid block without contents. */
const SOLID = { air: false, solid: true, liquid: false, replaceable: false, hardness: 2, tileEntity: false, inventory: false }
/** … and of one that holds things. */
const HOLDER = { ...SOLID, tileEntity: true, inventory: true }
/** "natural" in clear: the configured natural blocks. */
const NATURAL_BLOCKS = new Set(['minecraft:dirt', 'minecraft:grass', 'minecraft:sand', 'minecraft:gravel', 'minecraft:snow_layer', 'minecraft:leaves'])
/** "plants" in clear: what grows. */
const PLANT_BLOCKS = new Set(['minecraft:leaves', 'minecraft:tallgrass', 'minecraft:red_flower', 'minecraft:yellow_flower', 'minecraft:wheat'])

// ── What requests ask for ──

const numberOr = <T>(v: unknown, otherwise: T): number | T => (typeof v === 'number' ? v : otherwise)
/** A number a request may give, kept within what the body allows. */
const clamped = (v: unknown, least: number, most: number, otherwise: number): number => Math.max(least, Math.min(most, numberOr(v, otherwise)))
const listOf = (v: unknown): Json[] => (Array.isArray(v) ? (v as Json[]) : [])
/** A text to search for, or nothing when it is blank. */
const needle = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 ? v.trim().toLowerCase() : undefined)

/** supply / dropoff: a position or an array of positions. */
const positions = (v: unknown): BlockPos[] =>
  (Array.isArray(v) ? v : [v]).filter((p): p is BlockPos => p !== null && typeof p === 'object' && typeof (p as Json).x === 'number')

function num(p: Json, key: string): number {
  const v = p[key]
  if (typeof v !== 'number') throw badRequest(`missing or non-numeric field: ${key}`)
  return v
}

const isItem = (item: unknown): boolean => item !== null && typeof item === 'object' && typeof (item as Json).id === 'string'
const outside = (n: unknown, most: number): boolean => typeof n !== 'number' || n < 1 || n > most
/** Whether the container of deposit or withdraw is a carried bag: {item:{id, meta?}}. */
function usesBag({ container }: Json): boolean {
  const bag = (container as Json | undefined)?.item
  if (bag !== undefined && !isItem(bag)) throw badRequest('container.item must be {id, meta?}')
  return bag !== undefined
}

const position = (p: Json): BlockPos => ({ x: num(p, 'x'), y: num(p, 'y'), z: num(p, 'z') })

/** Two opposite edges of a box, the lower one first. */
function span(p: Json, a: string, b: string): [number, number] {
  const [u, v] = [num(p, a), num(p, b)]
  return [Math.min(u, v), Math.max(u, v)]
}

function radiusOf(p: Json, least: number, otherwise: number, most: number): number {
  const radius = Math.max(least, numberOr(p.radius, otherwise))
  if (radius > most) throw new RpcError('too_large', `radius is limited to ${most}`)
  return radius
}

function botName(raw: unknown): string {
  const name = String(raw)
  if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) throw badRequest('invalid bot name')
  return name
}

function signedSkin(raw: unknown): SkinProperty {
  const { value, signature } = (raw ?? {}) as Json
  if (typeof value !== 'string' || typeof signature !== 'string') throw badRequest('skin needs both value and signature')
  return { value, signature }
}

// ── Places ──

const posOf = ({ x, y, z }: BlockPos): BlockPos => ({ x, y, z })
const blockOf = (pos: Vec3): BlockPos => ({ x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) })
const cellKey = (p: BlockPos): string => `${p.x},${p.y},${p.z}`
const distance = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
const roundedDistance = (a: Vec3, b: Vec3): number => Math.round(distance(a, b) * 10) / 10
/** Whether a is in the cube of radius blocks in each direction around b. */
const within = (a: BlockPos, b: BlockPos, radius: number): boolean => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y), Math.abs(a.z - b.z)) <= radius

function findAt<T extends BlockPos>(things: readonly T[], at: unknown): T | undefined {
  const pos = (at ?? {}) as Json
  return things.find((t) => t.x === pos.x && t.y === pos.y && t.z === pos.z)
}

/**
 * The cells of a box as a palette and "index, run length", x fastest, then z, then y. Two entries with the same id
 * and meta are the same kind.
 */
function encodeCells(from: BlockPos, to: BlockPos, entryAt: (at: BlockPos) => { id: string; meta?: number }): Json {
  const palette: { id: string; meta?: number }[] = [{ id: 'minecraft:air', meta: 0 }]
  const index = new Map<string, number>([['minecraft:air/0', 0]])
  const runs: number[] = []
  for (let y = from.y; y <= to.y; y++) {
    for (let z = from.z; z <= to.z; z++) {
      for (let x = from.x; x <= to.x; x++) {
        const entry = entryAt({ x, y, z })
        const key = `${entry.id}/${entry.meta ?? ''}`
        const at = index.get(key) ?? palette.push(entry) - 1
        index.set(key, at)
        if (runs.at(-2) === at) runs[runs.length - 1]++
        else runs.push(at, 1)
      }
    }
  }
  return { ...posOf(from), sx: to.x - from.x + 1, sy: to.y - from.y + 1, sz: to.z - from.z + 1, palette, runs }
}

/** A block as task results name it: registry name/meta. */
const blockRef = (block: Json | Kind): string => `${String(block.id)}/${Number(block.meta ?? 0)}`

// ── Items ──

const total = (stacks: readonly { count: number }[]): number => stacks.reduce((n, i) => n + i.count, 0)
const stackOf = (i: MockStack, count = i.count): MockStack => ({ id: i.id, meta: i.meta, count, name: i.name })
/** Whether an item is what a request or a recipe names: without a meta any variant is. */
const matches = (want: Json | Kind) => (i: { id: unknown; meta?: unknown }): boolean => i.id === want.id && (typeof want.meta !== 'number' || i.meta === want.meta)
/** Which item or block it is, with its name. */
const kindOf = ({ id, meta, name }: Kind & { name: string }): Kind & { name: string } => ({ id, meta, name })
const sameKind = (a: Kind) => (b: Kind): boolean => a.id === b.id && a.meta === b.meta
/** id and meta as a request gave them. */
const selector = (want: Json): Json => ({ id: want.id, ...(typeof want.meta === 'number' ? { meta: want.meta } : {}) })
/** An entry of a machine recipe, with this many of it. */
const recipeItem = (i: Json, count: number): MockStack => ({ id: String(i.id), meta: Number(i.meta ?? 0), name: String(i.name ?? i.id), count })

/** Takes up to n matching ones from a group of items and returns what was taken (by kind). */
function takeItems(items: MockStack[], fits: (item: MockStack) => boolean, n: number): MockStack[] {
  const taken: MockStack[] = []
  for (const stack of items) {
    if (n <= 0) break
    if (!fits(stack) || stack.count <= 0) continue
    const take = Math.min(stack.count, n)
    stack.count -= take
    n -= take
    taken.push(stackOf(stack, take))
  }
  return taken
}

/** Adds a stack to a group of items: onto the one of its kind if there is one. */
function addTo(items: MockStack[], item: MockStack): void {
  const stack = items.find(sameKind(item))
  if (stack) stack.count += item.count
  else items.push({ ...item })
}

const freeSlots = (bot: MockBot): number => 36 - bot.inventory.length

function dropEmpty(bot: MockBot): void {
  bot.inventory = bot.inventory.filter((i) => i.count > 0)
}

/** Uses up to n matching ones of what the bot carries, and returns what was used. */
function spend(bot: MockBot, fits: (item: MockStack) => boolean, n: number): MockStack[] {
  const spent = takeItems(bot.inventory, fits, n)
  dropEmpty(bot)
  return spent
}

/** Puts something into the lowest empty slot of the inventory. */
function putInFreeSlot(bot: MockBot, item: MockStack): void {
  let slot = 0
  while (bot.inventory.some((i) => i.slot === slot)) slot++
  bot.inventory.push({ slot, ...stackOf(item) })
}

/**
 * Puts something into the inventory: stacked onto the slot that has the same kind (the limit of 64 per stack is
 * ignored here), otherwise into an empty slot.
 */
function putInInventory(bot: MockBot, item: MockStack, count = item.count): void {
  if (count <= 0) return
  const stack = bot.inventory.find(sameKind(item))
  if (stack) stack.count += count
  else putInFreeSlot(bot, stackOf(item, count))
}

// ── Slots of a GUI ──

const itemsIn = (slots: MockSlot[]): MockStack[] => slots.flatMap((x) => (x.item ? [x.item] : []))
/** This many slots that accept things, with these items in the first ones. */
const slotsWith = (items: MockStack[], size: number): MockSlot[] => Array.from({ length: size }, (_, n) => ({ kind: 'in', item: items[n] }))

function clearEmpty(slots: MockSlot[]): void {
  for (const x of slots) if (x.item && x.item.count <= 0) delete x.item
}

function putInSlot(slot: MockSlot, item: MockStack, count = item.count): void {
  if (slot.item) slot.item.count += count
  else slot.item = stackOf(item, count)
}

/** Puts a stack where a player's Shift-click would: onto the same kind, otherwise into an empty slot. False: no room. */
function putInSlots(slots: MockSlot[], item: MockStack): boolean {
  const open = slots.filter((x) => x.kind === 'in')
  const slot = open.find((x) => x.item && sameKind(item)(x.item)) ?? open.find((x) => !x.item)
  if (slot) putInSlot(slot, item)
  return slot !== undefined
}

/** A GUI a bot has open. panels: the tabs that are open, with where their slots begin. */
interface Screen {
  title: string
  slots: MockSlot[]
  device?: MockDevice
  cursor?: MockStack
  machine?: MockMachine
  panels?: Map<string, number>
}

function refuseReadOnly(control: MockControl, p: Json): void {
  if (control.readOnly) throw new RpcError('denied', `the screen only shows "${String(p.key)}"; it does not take a change of it from a player`)
}

/** What the deposit and withdraw tasks move things into and out of. */
interface Store {
  items: MockStack[]
  /** Puts a stack in; false when it has no room for it. */
  put(item: MockStack): boolean
  /** What happens once things were moved. */
  settle(): void
}

/** A plain group of items; slots: how many kinds fit (without it any number). */
const storeOf = (items: MockStack[], slots = Number.POSITIVE_INFINITY): Store => ({
  items,
  put(item) {
    const fits = items.length < slots || items.some(sameKind(item))
    if (fits) addTo(items, item)
    return fits
  },
  settle() {
    // In place: a bag and what is in it are the same array
    for (let n = items.length - 1; n >= 0; n--) if (items[n].count <= 0) items.splice(n, 1)
  },
})

/** Moves what is wanted out of the inventory into a store; refused: some of it had no room and was kept. */
function store(bot: MockBot, into: Store, wanted: Json[], mayGo: (item: Kind) => boolean = () => true): { moved: number; refused: boolean } {
  let moved = 0
  let refused = false
  for (const want of wanted) {
    for (const got of takeItems(bot.inventory, (i) => matches(want)(i) && mayGo(i), numberOr(want.count, Number.POSITIVE_INFINITY))) {
      if (into.put(got)) {
        moved += got.count
      } else {
        putInInventory(bot, got)
        refused = true
      }
    }
  }
  dropEmpty(bot)
  return { moved, refused }
}

/** Moves what is wanted out of a store into the inventory; what the store is short of is in missing. */
function retrieve(bot: MockBot, from: Store, wanted: Json[]): Json {
  const missing: Json[] = []
  let moved = 0
  for (const want of wanted) {
    const got = takeItems(from.items, matches(want), numberOr(want.count, Number.POSITIVE_INFINITY))
    for (const item of got) putInInventory(bot, item)
    moved += total(got)
    const short = numberOr(want.count, 0) - total(got)
    if (short > 0) missing.push({ ...selector(want), count: short })
  }
  return missing.length > 0 ? { moved, missing } : { moved }
}

// ── Quests ──

interface QuestProgress {
  complete: Set<string>
  claimed: Set<string>
}

/** What a process task will do. given: how much of each ingredient goes in. */
interface ProcessPlan {
  machine: MockMachine
  recipe: Json
  rounds: number
  given: { id: string; meta: number | undefined; count: number }[]
}

/** One press of a button in the quest book. slot: this quest of this player; before: the quest's state until now. */
interface QuestPress {
  q: MockQuest
  who: QuestProgress
  slot: string
  before: string
}

const questRef = ({ q, before }: QuestPress, state = before): Json => ({ id: q.id, name: q.name, state, ...(state !== before ? { was: before } : {}) })
const notPressed = (press: QuestPress, button: string, why: string): Json => ({ pressed: false, button, why, quest: questRef(press) })

// ── Outcomes ──

type Failure = Outcome & { error: TaskError }
const failed = (code: string, message: string, result?: Json, detail?: Json): Failure => ({
  error: { code, message, ...(detail ? { detail } : {}) },
  ...(result ? { result } : {}),
})
const ifFailed = (outcome: object): Outcome | undefined => ('error' in outcome && outcome.error ? (outcome as Failure) : undefined)
const badRequest = (message: string): RpcError => new RpcError('bad_request', message)
const unknownMethod = (method: string): RpcError => new RpcError('unknown_method', `unknown method: ${method}`)

export class MockBridge {
  readonly token: string
  epoch = crypto.randomBytes(9).toString('hex')
  /** The number of the last event sent. */
  seq = 0
  port = 0
  /** All requests received (without hello), in order of arrival. */
  readonly requests: RecordedRequest[] = []
  /** The parameters of each hello received. */
  readonly hellos: Json[] = []
  /** The short handshakes of a brain asking which world is loaded before it opens its stores (bridge/probe.ts). */
  readonly probes: Json[] = []
  /** What the bots said in public chat. */
  readonly chatLog: { bot: string; message: string }[] = []
  /** Whether the body starts brains itself (managed mode); without it brain.ready and squad.* answer unknown_method. */
  managesBrains = true
  /** What a body with managed mode adds to its hello response (role, managed, identity); none by default. */
  helloExtra: Json = {}
  /** The managed squad's stored identities (squad.list, squad.start, squad.stop); only the leader's role may ask. */
  readonly squad = new MockSquad({ fail: (code, message) => new RpcError(code, message), emit: (event, data) => void this.emit(event, data) })
  /** Whether the server has the Share Where I am mod; without it waypoint.share answers not_found. */
  waypointSharing = true
  /** The commands the bots ran. */
  readonly commandLog: { bot: string; command: string }[] = []
  readonly bots = new Map<string, MockBot>()
  players: { name: string; uuid: string; dim: number; pos: Vec3 }[] = [{ name: 'Steve', uuid: 'uuid-steve', dim: 0, pos: { x: 12.5, y: 64, z: 3.5 } }]
  /** A real person joins the server (the event is sent whether or not the bot is online). */
  playerJoin(name: string): void {
    const uuid = `uuid-${name.toLowerCase()}`
    if (!this.players.some((p) => p.name === name)) this.players.push({ name, uuid, dim: 0, pos: { x: 12.5, y: 64, z: 3.5 } })
    this.emit('player.join', { player: name, uuid })
  }

  /** A real person leaves the server. */
  playerLeave(name: string): void {
    this.players = this.players.filter((p) => p.name !== name)
    this.emit('player.leave', { player: name, uuid: `uuid-${name.toLowerCase()}` })
  }

  /**
   * Stacks that carry data of their own (world.stacks), put there by tests: in the bot's inventory ("inventory"), in
   * the container at a position, or in a player's hand.
   */
  stacks: { where: 'inventory' | BlockPos | { player: string }; slot: number; item: MockStack & { durability?: number }; data?: Json }[] = []
  containers: MockContainer[] = [
    {
      x: 12,
      y: 64,
      z: -4,
      id: 'minecraft:chest',
      name: 'Chest',
      slots: 27,
      items: [
        { id: 'minecraft:cobblestone', meta: 0, count: 320, name: 'Cobblestone' },
        { id: 'minecraft:torch', meta: 0, count: 12, name: 'Torch' },
        // The materials for Copter Blades: shafts, screws, a screwdriver (for the recipe see defaultRecipeBook)
        { id: 'IC2:itemRecipePart', meta: 12, count: 8, name: 'Shaft (Refined Iron)' },
        { id: 'gregtech:gt.metaitem.01', meta: 27305, count: 16, name: 'Steel Screw' },
        { id: 'gregtech:gt.metatool.01', meta: 22, count: 1, name: 'Screwdriver' },
        // The lathe's material: steel ingots are turned into steel rods
        { id: 'gregtech:gt.metaitem.01', meta: 11305, count: 8, name: 'Steel Ingot' },
      ],
    },
    // A set of drawers: two compartments, one with over ten thousand cobblestone and one without an item assigned
    {
      x: 14,
      y: 64,
      z: -4,
      id: 'StorageDrawers:fullDrawers2',
      name: 'Oak Drawers 1x2',
      slots: 2,
      kind: 'drawers',
      items: [{ id: 'minecraft:cobblestone', meta: 0, count: 12800, name: 'Cobblestone' }],
    },
  ]
  /**
   * Machines the body doesn't know (furnaces, other mods' machines): they aren't in world.machines but in
   * world.containers; process, storing, retrieving and GUI actions all work on them.
   */
  devices: MockDevice[] = []
  /** The GUI each bot has open now (opened by screen.open). */
  private readonly screens = new Map<string, Screen>()
  /**
   * Who holds which block with a screen and who waits for it, by "x,y,z": set by tests (hold / release), and by the
   * mock itself for the block whose screen a bot opens and the machine a bot leaves a batch in.
   */
  private readonly turns = new Map<string, Json>()
  /** The block whose screen each bot opened. */
  private readonly screenBlocks = new Map<string, BlockPos>()
  /** Tasks that wait: for their turn at a block, or for a busy machine to be idle and empty. */
  private waitingTasks: { bot: MockBot; task: MockTask }[] = []

  /** Someone holds a block: {bot | player, how} with how "screen", "task" or "batch"; more: players, waiting, lapsed. */
  hold(at: BlockPos, holder: { bot?: string; player?: string; how?: string; ticks?: number }, more: Json = {}): void {
    this.turns.set(cellKey(at), { holder: { how: 'task', ticks: 0, ...holder }, ...more })
  }

  /** The block is free again: the tasks that waited for it go on. */
  release(at: BlockPos): void {
    this.turns.delete(cellKey(at))
    this.recheck()
  }

  /** Looks again at the tasks that wait (after a test changed what they wait for). */
  recheck(): void {
    const waiting = this.waitingTasks
    this.waitingTasks = []
    for (const { bot, task } of waiting) if (bot.task === task) this.begin(bot, task)
  }

  private turnsField(at: BlockPos): Json {
    const turns = this.turns.get(cellKey(at))
    return turns ? { turns } : {}
  }

  /** The block a task works that is someone else's now, as the body describes the turn it waits for. */
  private awaitedTurn(bot: MockBot, p: Json): Json | undefined {
    for (const key of ['machine', 'container', 'from', 'to', 'table', 'at']) {
      const [at] = positions(p[key])
      const turns = at ? this.turns.get(cellKey(at)) : undefined
      const holder = turns?.holder as Json | undefined
      if (!at || !turns || holder?.bot === bot.name) continue
      const ahead = listOf(turns.waiting).map((w) => String(w.bot))
      const place = ahead.length + 1
      const who = holder?.player !== undefined ? `the player ${String(holder.player)}` : String(holder?.bot ?? '?')
      const how = holder?.how === 'batch' ? 'a batch it left in the machine' : holder?.how === 'screen' ? 'its screen is open' : 'a task is working there'
      const line = `(${at.x}, ${at.y}, ${at.z}): held by ${who} (${how}, for 0 s)${ahead.length > 0 ? `; ahead in line: ${ahead.join(', ')}` : ''}`
      return { ...posOf(at), ...turns, place, line }
    }
    return undefined
  }

  /** What a machine is busy with that is not the bot's, as the body words each reason. */
  private busyWith(bot: MockBot, m: MockMachine): Json[] {
    const own = (this.turns.get(cellKey(m))?.holder as Json | undefined)?.bot === bot.name
    return [
      ...(m.runningOther === true && !own ? [{ reason: 'running', text: 'it is running a recipe that nobody in line started' }] : []),
      ...((m.inputs ?? []).length > 0 && !own ? [{ reason: 'inputs', items: m.inputs, text: `its input slots hold items that are not this bot's: ${(m.inputs ?? []).map((i) => `${i.count}x ${i.name ?? i.id}`).join(', ')}` }] : []),
      ...((m.feeds ?? []).length > 0 ? [{ reason: 'fed', by: m.feeds, text: `something feeds it by itself: ${(m.feeds ?? []).map((f) => `${String(f.name)} on the ${String(f.face)} face (${String(f.setting)})`).join(', ')}` }] : []),
    ]
  }
  /** GregTech single-block machines: an MV lathe with power and an LV assembler without. */
  machines: MockMachine[] = [
    { x: 16, y: 64, z: -4, name: 'Advanced Lathe', recipes: 'Lathe', tier: 'MV', inputSlots: 1, storedEU: 51200, inputVoltage: 128 },
    { x: 18, y: 64, z: -4, name: 'Basic Assembling Machine', recipes: 'Assembler', tier: 'LV', inputSlots: 6, storedEU: 0, inputVoltage: 0 },
  ]
  /**
   * Bags that are carried: items whose right-click opens a GUI, item id → what is in the bag. When container in
   * deposit / withdraw is {item:{id}}, this is what they work on.
   */
  readonly bags = new Map<string, MockStack[]>([['Backpack:backpack', []]])
  /**
   * Every click of the use task on a block (pressing buttons with an empty hand, clicking blocks with something in
   * hand): who, which block, which side, how many.
   */
  readonly clickLog: Json[] = []
  /**
   * The use task: what right-clicking with this item does. food: one is eaten and the food level rises by this much;
   * wear: it is put on (and disappears from the inventory). A bag opens a GUI; anything else has no visible change.
   */
  readonly usable = new Map<string, { food?: number; wear?: boolean }>([
    ['minecraft:bread', { food: 5 }],
    ['minecraft:iron_helmet', { wear: true }],
  ])
  /** Crafting tables (a 3x3 recipe can only be made next to one, after walking there). */
  craftingTables: BlockPos[] = [{ x: 8, y: 64, z: -4 }]
  /** The recipe book: used by item.search, recipe.find and the craft task. */
  recipeBook: MockRecipeItem[] = defaultRecipeBook()
  /**
   * Right after the server starts the recipe index isn't built yet: set to false, item.search and recipe.find return
   * busy.
   */
  recipesReady = true
  /** The quest book (BetterQuesting). undefined means that the server has no quest book. */
  questBook: MockQuest[] | undefined = defaultQuestBook()
  /**
   * Each player's progress: player name (lower case) → which quests are complete and for which of them the reward was
   * claimed. The quest book only knows the players here and those online.
   */
  readonly questProgress = new Map<string, QuestProgress>([
    ['steve', { complete: new Set(['1', '2']), claimed: new Set(['1']) }],
  ])
  /** The blueprints on the server (the files in config/aiplayer/schematics), by name. */
  readonly blueprints = new Map<string, MockBlueprintFile>([['hut', hutBlueprint('hut')]])
  /**
   * The blocks the blueprint task placed or dug, laid over the fake terrain: "x,y,z" → block; null was dug into air.
   */
  readonly changedBlocks = new Map<string, (Kind & { name: string }) | null>()
  /** Liquids put there by tests ("x,y,z" → water, lava; meta 0 is a source block). */
  readonly liquids = new Map<string, Kind & { name: string; fluid: string }>()
  autoFinishMs: number | undefined

  private readonly host: string
  private readonly wantPort: number
  private server: net.Server | undefined
  private readonly conns = new Set<Conn>()
  private buffer: Json[] = []
  private nextTask = 1
  private readonly overrides = new Map<string, (params: Json) => unknown>()
  private readonly waiters: { test: (r: RecordedRequest) => boolean; resolve: (r: RecordedRequest) => void }[] = []
  private readonly timers = new Set<NodeJS.Timeout>()
  /** When each bot last spoke or ran a command, for simulating "refused when too frequent". */
  private readonly chatTimes = new Map<string, number[]>()
  /** Teams that have invited a bot: team id → bot name. */
  readonly teamInvites = new Map<string, string>()

  constructor(opts: MockBridgeOptions = {}) {
    this.host = opts.host ?? '127.0.0.1'
    this.wantPort = opts.port ?? 0
    this.token = opts.token ?? crypto.randomBytes(12).toString('hex')
    this.autoFinishMs = opts.autoFinishMs
    for (const name of opts.bots ?? []) this.addBot(name, true)
  }

  // ── Life cycle ──

  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.onConnection(socket))
      server.once('error', reject)
      server.listen(this.wantPort || this.port, this.host, () => {
        this.server = server
        this.port = (server.address() as net.AddressInfo).port
        resolve(this.port)
      })
    })
  }

  /** Stops listening and closes all connections (the port number is kept, so start can go back to the same port). */
  stop(): Promise<void> {
    this.clearTimers()
    this.dropConnections()
    const server = this.server
    this.server = undefined
    return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()))
  }

  private later(ms: number, act: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      act()
    }, ms)
    this.timers.add(timer)
  }

  private clearTimers(): void {
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
  }

  /** Disconnects all clients while the server keeps running (simulates a short network failure). */
  dropConnections(): void {
    for (const c of this.conns) c.socket.destroy()
    this.conns.clear()
  }

  /**
   * Simulates a server restart: a new epoch, seq counted from 1 again, the event buffer cleared.
   * As with the real mod, bots that were online before the restart come online by themselves, and unfinished tasks
   * start over (tasks and the queue are stored in the world save).
   */
  restart(): void {
    // When the real mod shuts down, it first sends server.stopping and then for each bot that is online a
    // bot.despawned with the reason "server stopping"
    this.emit('server.stopping', {})
    for (const bot of this.onlineBots()) this.emit('bot.despawned', { bot: bot.name, reason: 'server stopping' })
    this.dropConnections()
    this.clearTimers()
    this.epoch = crypto.randomBytes(9).toString('hex')
    this.seq = 0
    this.buffer = []
    for (const bot of this.onlineBots()) {
      this.welcome(bot)
      if (bot.task) {
        const task = bot.task
        task.state = 'queued'
        task.progress = { ...task.progress, done: 0 }
        delete task.result
        this.run(bot, task)
      }
    }
  }

  get connectedClients(): number {
    // A brain asking which world is loaded (bridge/probe.ts) is not a client that stays
    return [...this.conns].filter((c) => c.authed && !c.client.endsWith(' world-probe')).length
  }

  // ── Scripting ──

  /**
   * Replaces the implementation of a method. The return value becomes result; throwing rpcError(...) returns an
   * error.
   */
  on(method: string, handler: (params: Json) => unknown): void {
    this.overrides.set(method, handler)
  }

  rpcError(code: string, message: string): Error {
    return new RpcError(code, message)
  }

  /** Pushes an event: into the buffer and to all authenticated clients. */
  emit(event: string, data: Json): number {
    const msg = { event, seq: ++this.seq, time: Date.now(), data }
    this.buffer.push(msg)
    if (this.buffer.length > 1000) this.buffer.shift()
    const line = `${JSON.stringify(msg)}\n`
    for (const c of this.conns) if (c.authed) c.socket.write(line)
    return msg.seq
  }

  chat(player: string, message: string): number {
    const speaker = this.playerView(player)
    return this.emit('chat', { player, uuid: `uuid-${player.toLowerCase()}`, message, isBot: false, ...(speaker ? { speaker } : {}) })
  }

  whisper(bot: string, from: string, message: string): number {
    const speaker = this.playerView(from)
    return this.emit('whisper', { bot, from, message, ...(speaker ? { speaker } : {}) })
  }

  private playerNamed(name: string): MockBridge['players'][number] | undefined {
    return this.players.find((pl) => pl.name.toLowerCase() === name.toLowerCase())
  }

  private onlineBots(): MockBot[] {
    return [...this.bots.values()].filter((b) => b.online)
  }

  /** Whether a player or a bot of this name is online, whatever its case. */
  private isOnline(name: string): boolean {
    return this.playerNamed(name) !== undefined || this.onlineBots().some((b) => b.name.toLowerCase() === name.toLowerCase())
  }

  /**
   * Where an online player stands, looks and points (the result of world.player, and speaker in chat events).
   * In the fake world he always faces north, with the crosshair on the container nearest to him and the nearest
   * containers in front of him.
   */
  private playerView(name: string): Json | undefined {
    const player = this.playerNamed(name)
    if (!player) return undefined
    const { dim, pos } = player
    const seen = this.containers
      .map((c) => ({ ...posOf(c), id: c.id, meta: 3, name: c.name, kind: c.kind ?? 'container', dist: roundedDistance(c, pos), ...(c.attached ? { attached: c.attached } : {}) }))
      .filter((c) => c.dist <= 12)
      .sort((a, b) => a.dist - b.dist)
    return {
      dim,
      pos,
      block: blockOf(pos),
      yaw: 180,
      pitch: 0,
      facing: 'north',
      ...(seen[0] ? { lookingAt: { ...seen[0], side: 'south' } } : {}),
      ahead: seen.slice(0, 6),
    }
  }

  addBot(name: string, online: boolean): MockBot {
    const bot: MockBot = {
      name,
      uuid: `uuid-${name}`,
      online,
      dim: 0,
      pos: { x: 10.5, y: 64, z: -3.5 },
      health: 20,
      food: 20,
      // In GTNH only Tinkers' tools are usable
      inventory: [
        { slot: 0, id: 'TConstruct:pickaxe', meta: 0, count: 1, name: 'Steel Pickaxe', durability: 0.85 },
        { slot: 1, id: 'TConstruct:shovel', meta: 0, count: 1, name: 'Steel Shovel', durability: 0.97 },
        { slot: 2, id: 'TConstruct:hatchet', meta: 0, count: 1, name: 'Steel Hatchet', durability: 1 },
        { slot: 9, id: 'minecraft:dirt', meta: 0, count: 64, name: 'Dirt' },
        { slot: 10, id: 'minecraft:dirt', meta: 0, count: 32, name: 'Dirt' },
        { slot: 11, id: 'minecraft:cobblestone', meta: 0, count: 64, name: 'Cobblestone' },
        { slot: 12, id: 'gregtech:gt.metaitem.01', meta: 5036, count: 3, name: 'Crushed Zinc Ore' },
      ],
      settings: { invulnerable: true, hunger: false, defends: true },
      homes: ['base'],
      task: null,
      queue: [],
      recent: [],
    }
    this.bots.set(name, bot)
    return bot
  }

  /** Ends a bot's current task. Without an id it is the one being executed. */
  finishTask(botName: string, outcome: Outcome & { state?: 'done' | 'failed' | 'canceled' } = {}, id?: string): MockTask {
    const bot = this.bot(botName)
    const task = bot.task
    if (!task || (id !== undefined && task.id !== id)) throw new Error(`no running task${id ? ` ${id}` : ''} for ${botName}`)
    this.markRunning(bot, task)
    this.endTask(bot, task, outcome, outcome.state)
    return task
  }

  /**
   * Has the current task "end naturally": the blueprint task's result is worked out from the fake world (failing with
   * no_material when materials are missing),
   * and the others get a sample result in the real mod's shape. Automatic completion and the done command when run on
   * its own use it.
   */
  completeTask(botName: string): MockTask {
    const bot = this.bot(botName)
    const task = bot.task
    if (!task) throw new Error(`no running task for ${botName}`)
    return this.finishTask(botName, this.tasks[task.type].ends?.(bot, task.params) ?? { result: sampleResult(task) })
  }

  /**
   * The bot dies: the current task fails with interrupted, the queue is cleared, and it respawns by itself after
   * about 1.5 seconds.
   */
  kill(botName: string, cause = 'Zombie'): void {
    const bot = this.onlineBot(botName)
    bot.health = 0
    this.emit('bot.message', { bot: bot.name, text: `${bot.name} was slain by ${cause}` })
    this.emit('bot.death', { bot: bot.name, cause, dim: bot.dim, pos: { ...bot.pos } })
    this.interrupt(bot, 'the bot died')
    this.cancelAll(bot)
    this.later(1500, () => {
      bot.health = 20
      this.emit('bot.spawned', { bot: bot.name, respawn: { dim: bot.dim, pos: { ...bot.pos }, bed: 'none', drops: 'dropped' } })
    })
  }

  /** The bot is kicked: it goes offline and stays offline. */
  kick(botName: string, reason = 'Kicked by an operator.'): void {
    this.despawn(this.onlineBot(botName), reason)
  }

  private despawn(bot: MockBot, reason: string): Json {
    this.interrupt(bot, 'the bot went offline')
    bot.online = false
    this.emit('bot.despawned', { bot: bot.name, reason })
    return {}
  }

  /** Waits for a request that meets a condition (one that has already arrived counts too). */
  waitForRequest(method: string, test: (params: Json) => boolean = () => true, timeoutMs = 5000): Promise<RecordedRequest> {
    const match = (r: RecordedRequest) => r.method === method && test(r.params)
    const seen = this.requests.find(match)
    if (seen) return Promise.resolve(seen)
    return new Promise((resolve, reject) => {
      const waiter = { test: match, resolve: (r: RecordedRequest) => (clearTimeout(timer), resolve(r)) }
      const timer = setTimeout(() => {
        this.waiters.splice(this.waiters.indexOf(waiter), 1)
        reject(new Error(`timed out waiting for request ${method}; got: ${this.requests.map((r) => r.method).join(', ')}`))
      }, timeoutMs)
      this.waiters.push(waiter)
    })
  }

  requestsOf(method: string): Json[] {
    return this.requests.filter((r) => r.method === method).map((r) => r.params)
  }

  // ── Connections ──

  private onConnection(socket: net.Socket): void {
    const conn: Conn = { socket, authed: false, client: '', buffer: '' }
    this.conns.add(conn)
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      conn.buffer += chunk
      for (;;) {
        const nl = conn.buffer.indexOf('\n')
        if (nl === -1) break
        const line = conn.buffer.slice(0, nl)
        conn.buffer = conn.buffer.slice(nl + 1)
        if (line.trim().length > 0) this.onLine(conn, line)
      }
    })
    socket.on('error', () => {})
    socket.on('close', () => this.conns.delete(conn))
  }

  private reply(conn: Conn, id: unknown, result: unknown): void {
    conn.socket.write(`${JSON.stringify({ id, ok: true, result })}\n`)
  }

  private replyError(conn: Conn, id: unknown, code: string, message: string): void {
    conn.socket.write(`${JSON.stringify({ id, ok: false, error: { code, message } })}\n`)
  }

  private onLine(conn: Conn, line: string): void {
    let msg: Json
    try {
      msg = JSON.parse(line) as Json
    } catch {
      this.replyError(conn, null, 'bad_request', 'not JSON')
      return
    }
    const method = String(msg.method ?? '')
    const params = (msg.params ?? {}) as Json

    if (!conn.authed) {
      if (method !== 'hello' || params.token !== this.token) {
        this.replyError(conn, msg.id, 'unauthorized', method === 'hello' ? 'bad token' : 'say hello first')
        conn.socket.end()
        return
      }
      conn.authed = true
      conn.client = String(params.client ?? '')
      if (conn.client.endsWith(' world-probe')) this.probes.push(params)
      else this.hellos.push(params)
      this.reply(conn, msg.id, {
        protocol: 3,
        modVersion: 'v0.1.0-mock',
        mcVersion: '1.7.10',
        serverEpoch: this.epoch,
        seq: this.seq,
        ...this.helloExtra,
      })
      // Replay, right after the hello response:
      //   with an epoch that matches → those with seq > lastSeq; with one that doesn't → everything in the buffer
      //   since this start; without one → nothing.
      if (typeof params.serverEpoch === 'string') {
        const after = params.serverEpoch === this.epoch && typeof params.lastSeq === 'number' ? params.lastSeq : 0
        for (const e of this.buffer) {
          if ((e.seq as number) > after) conn.socket.write(`${JSON.stringify(e)}\n`)
        }
      }
      return
    }

    const record: RecordedRequest = { method, params, client: conn.client }
    this.requests.push(record)
    for (const w of [...this.waiters]) {
      if (w.test(record)) {
        this.waiters.splice(this.waiters.indexOf(w), 1)
        w.resolve(record)
      }
    }
    const after: (() => void)[] = []
    try {
      const answer = this.overrides.get(method) ?? (Object.hasOwn(this.methods, method) ? this.methods[method] : undefined)
      if (!answer) throw unknownMethod(method)
      const result = answer(params, after)
      if (result !== NO_REPLY) this.reply(conn, msg.id, result ?? {})
    } catch (e) {
      if (e instanceof RpcError) this.replyError(conn, msg.id, e.code, e.message)
      else this.replyError(conn, msg.id, 'internal', e instanceof Error ? e.message : String(e))
    }
    // What happens only after the response is written (such as the running event of a new task)
    for (const fn of after) fn()
  }

  // ── Protocol methods ──

  private bot(name: unknown): MockBot {
    const bot = this.bots.get(String(name))
    if (!bot) throw new RpcError('not_found', `no such bot: ${String(name)}`)
    return bot
  }

  private onlineBot(name: unknown): MockBot {
    const bot = this.bot(name)
    if (!bot.online) throw new RpcError('offline', `bot is offline: ${bot.name}`)
    return bot
  }

  /** A bot that is given has to be online; the answer then has how much of each thing it carries. */
  private carrier(p: Json): MockBot | undefined {
    return p.bot === undefined ? undefined : this.onlineBot(p.bot)
  }

  /** The center of world.find / containers / entities: {x,y,z} or {bot}. */
  private center(p: Json): BlockPos {
    return typeof p.bot === 'string' ? blockOf(this.onlineBot(p.bot).pos) : position(p)
  }

  /** The welcome messages arrive before bot.spawned. */
  private welcome(bot: MockBot, more: Json = {}): void {
    for (const text of JOIN_MESSAGES) this.emit('bot.message', { bot: bot.name, text })
    this.emit('bot.spawned', { bot: bot.name, ...more })
  }

  private statusOf(bot: MockBot): Json {
    const base = { name: bot.name, uuid: bot.uuid, online: bot.online, settings: bot.settings, task: bot.task, queue: bot.queue, ...(bot.skin ? { skin: true } : {}) }
    // A bot that is offline has only the fields above
    if (!bot.online) return base
    return {
      ...base,
      dim: bot.dim,
      pos: bot.pos,
      block: blockOf(bot.pos),
      yaw: 90,
      pitch: 0,
      onGround: true,
      inWater: false,
      health: bot.health,
      maxHealth: 20,
      food: bot.food,
      xpLevel: 0,
      heldSlot: 0,
      held: bot.inventory.find((i) => i.slot === 0) ?? null,
      inventory: bot.inventory,
      armor: [null, null, null, null],
      ...(bot.worn && bot.worn.length > 0 ? { worn: bot.worn } : {}),
      aboveGround: 0,
      motion: { x: 0, y: -0.08, z: 0 },
      freeSlots: freeSlots(bot),
    }
  }

  /**
   * Presses a mod key once (bot.key), like the real body: busy while a task runs, bad_request for a key that doesn't
   * exist;
   * with a copter pack on, toggleActions while sneaking switches it on or off and without sneaking between normal and
   * hover, and the result has the values that changed in its data and what the game said. Otherwise nothing changes.
   */
  private pressKey(bot: MockBot, p: Json): Json {
    if (bot.task) throw new RpcError('busy', 'a task is running; keys are pressed when the bot is idle')
    const key = String(p.key ?? '')
    if (!MOCK_KEYS.some((k) => k.key === key)) throw badRequest(`no such key: ${key}; the keys are ${JSON.stringify(MOCK_KEYS)}`)
    const copter = bot.worn?.find((w) => w.id === 'adventurebackpack:copterPack')
    const data = copter?.data?.wearableData as Json | undefined
    if (key !== 'keys.adventureBackpack.toggleActions' || !data) return { key }
    const was = Number(data.status ?? 0)
    const now = p.sneak === true ? (was === 0 ? 1 : 0) : was === 0 ? 0 : was === 1 ? 2 : 1
    if (now === was) return { key }
    data.status = now
    return { key, changed: [{ slot: copter!.slot, key: 'wearableData.status', was: String(was), now: String(now) }], said: [`CopterPack: ${['Off', 'Normal Mode', 'Hover Mode'][now]}.`] }
  }

  /**
   * What a cell of the fake world is: y=64 is grass, below it stone, above it air; cells the blueprint task changed
   * are as changed.
   */
  private blockAt({ x, y, z }: BlockPos): Json {
    const at = { x, y, z }
    if (Math.abs(x) > LOADED_RADIUS || Math.abs(z) > LOADED_RADIUS) return { ...at, loaded: false }
    const chest = findAt(this.containers, at)
    if (chest) return { ...at, id: chest.id, meta: 3, name: chest.name, ...HOLDER, hardness: 2.5, ...attachments(chest), ...this.turnsField(at) }
    const machine = findAt(this.machines, at)
    if (machine) return { ...at, id: 'gregtech:gt.blockmachines', meta: 0, name: machine.name, ...HOLDER, ...attachments(machine), ...(machine.feeds ? { feeds: machine.feeds } : {}), ...this.turnsField(at) }
    if (findAt(this.craftingTables, at)) return { ...at, id: 'minecraft:crafting_table', meta: 0, name: 'Crafting Table', ...SOLID, hardness: 2.5 }
    const liquid = this.liquids.get(cellKey(at))
    if (liquid) return { ...at, id: liquid.id, meta: liquid.meta, name: liquid.name, ...SOLID, solid: false, liquid: true, replaceable: true, hardness: 100 }
    const changed = this.changedBlocks.get(cellKey(at))
    if (changed) return { ...at, id: changed.id, meta: changed.meta, name: changed.name, ...SOLID }
    if (y > 64 || changed === null) return { ...at, id: 'minecraft:air', meta: 0, name: 'Air', ...SOLID, air: true, solid: false, replaceable: true, hardness: 0 }
    if (y === 64) return { ...at, id: 'minecraft:grass', meta: 0, name: 'Grass Block', ...SOLID, hardness: 0.6 }
    return { ...at, id: 'minecraft:stone', meta: 0, name: 'Stone', ...SOLID, hardness: 1.5 }
  }

  /**
   * world.block with detail: everything a machine knows about itself. Like the real body, path looks at just one key
   * of the saved data (only top-level keys here).
   */
  private blockInDetail(at: BlockPos, path: string): Json {
    const block = this.blockAt(at)
    if (block.loaded === false) return block
    const machine = findAt(this.containers, at) ? undefined : findAt(this.machines, at)
    // A block without data of its own: only the usual fields plus a sentence saying so
    if (!machine) return { ...block, detail: 'this block keeps no data of its own: its id and meta are all there is' }
    const saved = machine.saved ?? {}
    const part = path ? saved[path] : saved
    return {
      ...block,
      class: 'gregtech.api.metatileentity.BaseMetaTileEntity',
      ...(machine.says ? { says: machine.says } : {}),
      ...(path ? { path, ...(part === undefined ? { pathNotFound: true } : {}) } : {}),
      saved: part === undefined ? saved : part,
    }
  }

  private blueprintFile(raw: unknown): MockBlueprint {
    const name = blueprintName(raw)
    const file = this.blueprints.get(name)
    if (!file) throw badRequest(`there is no blueprint named "${name}"; blueprint.list shows the ones there are`)
    if ('error' in file) throw badRequest(`blueprint "${name}": ${file.error}`)
    return file
  }

  /** What only a body that starts brains itself answers. */
  private forManaged<T>(method: string, answer: () => T): T {
    if (!this.managesBrains) throw unknownMethod(method)
    return answer()
  }

  private squadCall(method: 'squad.list' | 'squad.start' | 'squad.stop', p: Json): unknown {
    return this.forManaged(method, () => this.squad.handle(method, p, typeof this.helloExtra.role === 'string' ? this.helloExtra.role : undefined))
  }

  /** The protocol's methods. after: what happens only once the response is written. */
  private readonly methods: Record<string, (p: Json, after: (() => void)[]) => unknown> = {
    'server.info': () => ({
      tick: 123456,
      tps: 20,
      tickMs: 3.4,
      worldTime: 123456,
      dayTime: 3000,
      isDay: true,
      raining: false,
      difficulty: 3,
      players: [
        ...this.players.map((pl) => ({ ...pl, isBot: false })),
        ...this.onlineBots().map((b) => ({ name: b.name, uuid: `uuid-${b.name}`, dim: b.dim, pos: b.pos, isBot: true })),
      ],
      bots: [...this.bots.keys()],
    }),
    'world.block': (p) => {
      const path = typeof p.path === 'string' ? p.path.trim() : ''
      return p.detail === true || path ? this.blockInDetail(position(p), path) : this.blockAt(position(p))
    },
    'world.stacks': (p) => {
      const slots = Array.isArray(p.slots) && p.slots.length > 0 ? (p.slots as number[]) : undefined
      if (slots && slots.length > 16) throw new RpcError('too_large', 'at most 16 slots at a time')
      const one = (s: (typeof this.stacks)[number] | undefined, slot: number): Json => (s ? { ...s.item, slot, ...(s.data !== undefined ? { data: s.data } : {}) } : { slot, empty: true })
      if (typeof p.player === 'string') {
        const name = p.player
        if (!this.playerNamed(name)) throw new RpcError('not_found', `no player named ${name} is online`)
        const held = this.stacks.find((s) => typeof s.where === 'object' && 'player' in s.where && s.where.player.toLowerCase() === name.toLowerCase())
        return { where: 'held', stacks: [one(held, held?.slot ?? 0)] }
      }
      const at = typeof p.x === 'number' ? position(p) : undefined
      const box = at && findAt(this.containers, at)
      if (at && !box) throw new RpcError('not_found', `no inventory at ${cellKey(at)}`)
      const here = this.stacks.filter((s) => (at ? typeof s.where === 'object' && 'x' in s.where && cellKey(s.where) === cellKey(at) : s.where === 'inventory'))
      const size = box ? box.slots : 36
      const where = at ? 'container' : 'inventory'
      if (!slots) return { where, slots: size, stacks: here.filter((s) => s.data !== undefined).map((s) => ({ ...s.item, slot: s.slot, dataChars: JSON.stringify(s.data).length })) }
      for (const slot of slots) if (slot < 0 || slot >= size) throw badRequest(`no slot ${slot}: the slots are 0..${size - 1}`)
      return { where, slots: size, stacks: slots.map((slot) => one(here.find((s) => s.slot === slot), slot)) }
    },
    'world.scan': (p) => {
      const [x1, x2] = span(p, 'x1', 'x2')
      const [z1, z2] = span(p, 'z1', 'z2')
      const [wide, deep] = [x2 - x1 + 1, z2 - z1 + 1]
      if (wide > 64 || deep > 64) throw new RpcError('too_large', 'at most 64x64 columns')
      // A small fixed terrain: mostly grass at y=64, a small mound, a cell of water in the corner
      const columns = (of: (x: number, z: number) => number): number[][] => Array.from({ length: deep }, (_, z) => Array.from({ length: wide }, (_, x) => of(x, z)))
      const pond = (x: number, z: number): boolean => x === wide - 1 && z === deep - 1
      const heights = columns((x, z) => (pond(x, z) ? 63 : 64 + Math.max(0, 3 - Math.floor(Math.hypot(x - 4, z - 4)))))
      const flat = heights.flat()
      return {
        x1,
        z1,
        x2,
        z2,
        heights,
        tops: columns((x, z) => (pond(x, z) ? 1 : 0)),
        palette: ['minecraft:grass', 'minecraft:water'],
        liquidPalette: [1],
        stats: { minY: Math.min(...flat), maxY: Math.max(...flat), modeY: 64, meanY: flat.reduce((a, b) => a + b, 0) / flat.length, columns: flat.length, unloaded: 0 },
        liquidColumns: 1,
        tileEntities: this.containers.filter((c) => c.x >= x1 && c.x <= x2 && c.z >= z1 && c.z <= z2).map((c) => ({ ...posOf(c), id: c.id })),
      }
    },
    // All blocks in a box; cells that aren't loaded are {id:"?"}
    'world.blocks': (p) => {
      const [[x1, x2], [y1, y2], [z1, z2]] = [span(p, 'x1', 'x2'), span(p, 'y1', 'y2'), span(p, 'z1', 'z2')]
      if (x2 - x1 >= 64 || y2 - y1 >= 64 || z2 - z1 >= 64) throw new RpcError('too_large', 'at most 64 blocks along each side')
      let unloaded = 0
      const cells = encodeCells({ x: x1, y: y1, z: z1 }, { x: x2, y: y2, z: z2 }, (at) => {
        const block = this.blockAt(at) as { loaded?: boolean } & Kind
        if (block.loaded !== false) return { id: block.id, meta: block.meta }
        unloaded++
        return { id: '?' }
      })
      return { ...cells, unloaded }
    },
    'world.find': (p) => {
      const c = this.center(p)
      const matches = [
        ...this.containers.map((box) => ({ ...posOf(box), id: box.id, meta: 3 })),
        ...this.craftingTables.map((t) => ({ ...t, id: 'minecraft:crafting_table', meta: 0 })),
      ]
        .filter((b) => Array.isArray(p.blocks) && p.blocks.includes(b.id))
        .map((b) => ({ ...b, dist: distance(b, c) }))
        .sort((a, b) => a.dist - b.dist)
      return { matches, total: matches.length }
    },
    'world.containers': (p) => {
      const c = this.center(p)
      const offset = Math.max(0, numberOr(p.offset, 0))
      const controller = this.containers.find((x) => x.kind === 'drawer_controller')
      const drawers = this.containers.filter((x) => x.kind === 'drawers')
      const listing = (items: MockStack[], slots: number): { slots: number; usedSlots: number; items: MockStack[] } => ({ slots, usedSlots: items.length, items })
      // From near to far; drawers have kind:"drawers", which ordinary chests don't; the drawer controller holds
      // nothing itself
      const containers = [...this.containers]
        .sort((a, b) => distance(a, c) - distance(b, c))
        .map((box) => ({
          ...posOf(box),
          id: box.id,
          name: box.name,
          ...listing(box.items, box.slots),
          ...(box.kind ? { kind: box.kind } : {}),
          ...(box.kind === 'drawer_controller'
            ? { slots: drawers.reduce((n, d) => n + d.slots, 0), usedSlots: drawers.reduce((n, d) => n + d.items.length, 0), items: [], drawers: drawers.length }
            : {}),
          ...(box.kind === 'drawers' && controller ? { controller: posOf(controller) } : {}),
          ...(box.attached ? { attached: box.attached } : {}),
          ...attachments(box),
          ...this.turnsField(box),
        }))
      // Machines with something in their input slots are containers too (input and output slots listed together);
      // so are machines with covers or tanks, which come along as usual
      const machines = this.machines
        .filter((m) => m.inputs ?? m.covers ?? m.tanks)
        .map((m) => ({ ...attachments(m), ...posOf(m), id: m.id ?? 'gregtech:gt.blockmachines', name: m.name, kind: 'machine', ...listing(m.inputs ?? [], m.inputSlots + 1) }))
      const devices = this.devices.map((d) => ({ ...posOf(d), id: d.id, name: d.name, ...listing(itemsIn(d.slots.filter((x) => x.kind !== 'ghost')), d.slots.length) }))
      // Like the real body: only those in the cube of radius blocks in each direction around the center (radius 0
      // is the container on the center block itself)
      const radius = radiusOf(p, 0, 12, 32)
      const all = [...containers, ...machines, ...devices].filter((box) => within(box, c, radius))
      // At most kinds kinds are listed per container (60 by default), with those not listed counted in moreKinds
      const kinds = clamped(p.kinds, 1, 2000, 60)
      const listed = all.slice(offset, offset + clamped(p.limit, 1, 100, 40)).map((box) => (box.items.length > kinds ? { ...box, items: box.items.slice(0, kinds), moreKinds: box.items.length - kinds } : box))
      // total is the number in range, containers just the page from offset on
      return { containers: listed, total: all.length, offset }
    },
    // All drawers a drawer controller manages, compartment by compartment; when the given position is an ordinary
    // drawer, only that one
    'world.drawers': (p) => {
      const at = position(p)
      const here = findAt(this.containers, at)
      if (here?.kind !== 'drawers' && here?.kind !== 'drawer_controller') throw badRequest('there are no drawers at that position')
      const managed = here.kind === 'drawer_controller' ? this.containers.filter((box) => box.kind === 'drawers') : [here]
      const below = numberOr(p.below, undefined)
      // front / hit: the side and position a player clicks for this compartment (the drawers here all face south, and a
      // block's compartments are arranged from top to bottom)
      const hit = (box: MockContainer, slot: number): Vec3 => ({ x: 0.5, y: Math.round((1 - (slot + 0.5) / box.slots) * 100) / 100, z: 1 })
      const slots = managed.flatMap((box) => [
        ...box.items
          .map((item, slot) => ({ ...posOf(box), slot, ...stackOf(item), room: Math.max(0, 2048 - item.count), front: 'south', hit: hit(box, slot) }))
          .filter(({ count }) => below === undefined || count < below),
        // Empty compartments without an item assigned (only listed when not filtering by count)
        ...(below === undefined ? Array.from({ length: Math.max(0, box.slots - box.items.length) }, (_, n) => ({ ...posOf(box), slot: box.items.length + n, empty: true })) : []),
      ])
      const offset = Math.max(0, numberOr(p.offset, 0))
      return {
        ...(here.kind === 'drawer_controller' ? { controller: at } : {}),
        drawers: managed.length,
        slotsTotal: managed.reduce((n, box) => n + box.slots, 0),
        slotsUsed: managed.reduce((n, box) => n + box.items.length, 0),
        slots: slots.slice(offset, offset + clamped(p.limit, 1, 500, 200)),
        total: slots.length,
        offset,
      }
    },
    'world.player': (p) => {
      const name = String(p.name ?? '')
      const view = this.playerView(name)
      if (!view) throw new RpcError('not_found', `player ${name} is not online`)
      return { name: this.playerNamed(name)!.name, isBot: false, ...view }
    },
    'item.search': (p) => {
      this.requireRecipes()
      const query = String(p.query ?? '').trim().toLowerCase()
      if (query.length < 2) throw badRequest('query needs at least two characters')
      const words = query.split(/\s+/)
      // The name or id contains every word of query; an exact name comes first, then names that begin with it, and
      // those that can be made come before those that can't
      const hits = this.recipeBook
        .filter((e) => words.every((w) => e.name.toLowerCase().includes(w) || e.id.toLowerCase().includes(w)))
        .map((e) => {
          const lower = e.name.toLowerCase()
          const recipes = { crafting: e.crafting?.length ?? 0, machine: e.machines?.length ?? 0, smelting: e.smeltedFrom?.length ?? 0 }
          const made = recipes.crafting + recipes.machine + recipes.smelting > 0
          return { e, recipes, score: (lower === query ? 0 : (lower.startsWith(query) ? 1000 : 2000) + lower.length) + (made ? 0 : 500) }
        })
        .sort((a, b) => a.score - b.score)
        .slice(0, clamped(p.limit, 1, 40, 12))
      return { items: hits.map(({ e, recipes }) => ({ id: e.id, meta: e.meta, name: e.name, recipes, ...(e.ores && e.ores.length > 0 ? { ores: e.ores } : {}) })) }
    },
    'recipe.find': (p) => {
      this.requireRecipes()
      const meta = Math.max(0, numberOr(p.meta, 0))
      const entry = this.recipeEntry(p.id, meta)
      if (!entry) throw new RpcError('not_found', `no such item is known: ${String(p.id)}/${meta}; item.search finds ids`)
      const bot = this.carrier(p)
      const filter = needle(p.machine)
      const crafting = (entry.crafting ?? []).slice(0, clamped(p.crafting, 0, 12, 4)).map((r, index) =>
        r.unreadable
          ? { index, gives: r.gives, unreadable: true }
          : { index, gives: r.gives, grid: r.grid, ingredients: r.ingredients.map((ing) => this.ingredientJson(ing, ing.count, bot)) },
      )
      const all = [...(entry.machines ?? [])].sort((a, b) => Number(a.eut) - Number(b.eut) || Number(a.seconds) - Number(b.seconds))
      // Two of each kind of machine are listed first; with machine only those of that kind
      const perMachine: Record<string, number> = {}
      const shown = all.filter((m) => {
        const name = String(m.machine)
        perMachine[name] = (perMachine[name] ?? 0) + 1
        return filter === undefined ? perMachine[name] <= 2 : name.toLowerCase().includes(filter)
      })
      return {
        item: kindOf(entry),
        crafting,
        machines: shown.slice(0, clamped(p.machines, 0, 24, 8)),
        ...(all.length > 0 ? { machineRecipeCounts: perMachine } : {}),
        ...(entry.smeltedFrom && entry.smeltedFrom.length > 0 ? { smeltedFrom: entry.smeltedFrom.slice(0, 6) } : {}),
        total: { crafting: entry.crafting?.length ?? 0, machines: all.length, smelting: entry.smeltedFrom?.length ?? 0 },
      }
    },
    'world.machines': (p) => {
      const c = this.center(p)
      const radius = radiusOf(p, 1, 32, 64)
      const want = needle(p.name)
      // From near to far; with name only those whose name or kind of recipe contains it
      const found = this.machines
        .filter((m) => within(m, c, radius) && (want === undefined || `${m.name} ${m.recipes}`.toLowerCase().includes(want)))
        .map((m) => ({ ...describeMachine(m), ...this.turnsField(m), dist: roundedDistance(m, c) }))
        .sort((a, b) => a.dist - b.dist)
      return { machines: found.slice(0, clamped(p.limit, 1, 60, 30)), total: found.length }
    },
    'world.stock': (p) => {
      const c = this.center(p)
      const wanted = listOf(p.items)
      if (wanted.length === 0 || wanted.length > 24) throw badRequest('items must list 1 to 24 items')
      const radius = radiusOf(p, 1, 32, 64)
      const near = this.containers.filter((box) => within(box, c, radius))
      const sources = [
        ...near.map((box) => ({ place: { ...posOf(box), container: box.name, ...(box.kind ? { kind: box.kind } : {}) }, items: box.items })),
        // Covers on a machine's sides that hold items: what is in them counts as stock too, and that place has
        // kind:"cover", the cover's name and the side
        ...this.machines
          .filter((m) => within(m, c, radius))
          .flatMap((m) => (m.covers ?? []).map((cover) => ({ place: { ...posOf(m), container: m.name, kind: 'cover', cover: cover.name, side: cover.side }, items: cover.items ?? [] }))),
      ]
      const items = wanted.map((want) => {
        const ore = typeof want.ore === 'string' ? want.ore : undefined
        const id = String(want.id ?? '')
        const meta = numberOr(want.meta, undefined)
        const places = sources
          .map(({ place, items }) => ({ place, found: items.filter((i) => i.count > 0 && (ore !== undefined ? this.hasOre(i, ore) : matches({ id, meta })(i))) }))
          .filter(({ found }) => found.length > 0)
          // For a search by ore dictionary name or without meta, say which kinds this place has
          .map(({ place, found }) => ({ ...place, count: total(found), ...(ore !== undefined || meta === undefined ? { items: found.slice(0, 4).map((i) => stackOf(i)) } : {}) }))
          .sort((a, b) => b.count - a.count)
        return {
          ...(ore !== undefined ? { ore } : meta === undefined ? { id } : { id, meta }),
          total: total(places),
          places: places.slice(0, 6),
          ...(places.length > 6 ? { morePlaces: places.length - 6 } : {}),
        }
      })
      return { items, containersLookedInto: near.length }
    },
    // Who completed which quests. The brain has the quests' content itself (local packdata), so there are only ids
    // here.
    'quest.progress': (p) => {
      const book = this.quests()
      if (typeof p.player !== 'string' || p.player.length === 0) throw badRequest('missing or non-text field: player')
      const known = this.questProgress.get(p.player.toLowerCase())
      // A player who was never online isn't an error: no completed quests, with known:false
      if (!known && !this.isOnline(p.player)) return { player: p.player, completed: [], known: false }
      const completed = [...(known?.complete ?? [])]
      // Complete, with a reward that hasn't been claimed yet
      const withReward = new Set(book.filter((q) => q.rewards.length > 0).map((q) => q.id))
      return { player: p.player, completed, unclaimed: completed.filter((id) => withReward.has(id) && !known?.claimed.has(id)) }
    },
    'quest.lines': (p) => {
      const book = this.quests()
      const who = this.questPlayer(p.player)
      const lines = [...new Set(book.map((q) => q.line))].map((name) => {
        const states = book.filter((q) => q.line === name).map((q) => this.questState(q, who))
        // complete / available only when player is given
        return { name, quests: states.length, ...(who ? { complete: states.filter((st) => st?.startsWith('complete')).length, available: states.filter((st) => st === 'available').length } : {}) }
      })
      return { lines, quests: book.length }
    },
    'quest.search': (p) => {
      const book = this.quests()
      const state = typeof p.state === 'string' ? p.state : undefined
      if (state !== undefined && !['available', 'complete', 'locked'].includes(state)) throw badRequest('state must be available, complete or locked')
      const who = this.questPlayer(p.player)
      if (state !== undefined && !who) throw badRequest('state needs a player')
      const words = needle(p.query)?.split(/\s+/) ?? []
      const line = typeof p.line === 'string' ? p.line.trim().toLowerCase() : ''
      const hits: { quest: Json; score: number }[] = []
      for (const q of book) {
        const st = this.questState(q, who)
        const title = q.name.toLowerCase()
        const text = q.description.toLowerCase()
        if (!q.line.toLowerCase().includes(line) || (state !== undefined && !st?.startsWith(state)) || !words.every((w) => title.includes(w) || text.includes(w))) continue
        // Words that only occur in the description rank lower than those in the title
        const score = words.filter((w) => !title.includes(w)).length * 10 + (words.length > 0 ? Math.floor(title.length / 8) : 0)
        hits.push({ quest: { id: q.id, name: q.name, line: q.line, ...(st !== undefined ? { state: st } : {}) }, score })
      }
      hits.sort((a, b) => a.score - b.score)
      return { quests: hits.slice(0, clamped(p.limit, 1, 60, 20)).map((h) => h.quest), total: hits.length }
    },
    'quest.get': (p) => {
      const book = this.quests()
      const id = String(p.id ?? '').trim().toLowerCase()
      if (!/^[0-9a-f]{1,12}$/.test(id) && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw badRequest(`not a quest id: ${String(p.id)}`)
      const q = this.quest(p.id)
      const who = this.questPlayer(p.player)
      const st = this.questState(q, who)
      return {
        id: q.id,
        name: q.name,
        line: q.line,
        description: q.description,
        ...(st !== undefined ? { state: st } : {}),
        requires: q.requires
          .flatMap((r) => book.find((x) => x.id === r) ?? [])
          .map((r) => ({ id: r.id, name: r.name, ...(who ? { complete: who.complete.has(r.id) } : {}) })),
        // Simplified here: when the quest is complete, each of its tasks counts as complete
        tasks: q.tasks.map((t) => ({ type: t.type, ...(who ? { complete: who.complete.has(q.id) } : {}), ...t })),
        rewards: q.rewards,
      }
    },
    'blueprint.list': () => ({
      blueprints: [...this.blueprints.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((b) => ({ name: b.name, ...('error' in b ? { error: b.error } : describeBlueprint(b)) })),
      folder: BLUEPRINT_FOLDER,
    }),
    'blueprint.read': (p) => readBlueprintAnswer(this.blueprintFile(p.name), p),
    'blueprint.check': (p) => this.surveyBlueprint(this.blueprintPlan(p), this.carrier(p), p.layers !== false),
    'blueprint.put': (p) => {
      const name = blueprintName(p.name)
      if (typeof p.data !== 'string') throw badRequest('missing or non-text field: data')
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(p.data)) throw badRequest('data must be the file in base64')
      const bytes = Buffer.from(p.data, 'base64')
      if (bytes.length > BLUEPRINT_MAX_BYTES) throw badRequest(`the file is larger than ${BLUEPRINT_MAX_BYTES / 1024} KiB`)
      const blueprint = readSchematic(name, bytes)
      this.blueprints.set(name, blueprint)
      return { name, ...describeBlueprint(blueprint) }
    },
    'blueprint.remove': (p) => ({ removed: this.blueprints.delete(blueprintName(p.name)) }),
    'world.entities': (p) => {
      const c = this.center(p)
      const entities = [
        ...[...this.onlineBots(), ...this.players].map(({ name, pos }) => ({ type: 'player', name, pos, dist: Math.hypot(pos.x - c.x, pos.z - c.z) })),
        { type: 'mob', name: 'Dirt Creeper', pos: { x: 20.5, y: 64, z: 5.5 }, dist: 12 },
        { type: 'item', name: 'Dirt', pos: { x: 11, y: 64, z: -2 }, dist: 1.5, item: { id: 'minecraft:dirt', meta: 0, count: 3, name: 'Dirt' } },
      ]
      return { entities, total: entities.length }
    },
    'bot.list': () => ({
      bots: [...this.bots.values()].map((b) => (b.online ? { name: b.name, online: true, dim: b.dim, block: blockOf(b.pos), task: b.task } : { name: b.name, online: false })),
    }),
    'bot.spawn': (p) => {
      const name = botName(p.name ?? '')
      // The same name as a real person who has played on this server: in offline mode the name is the identity, and
      // it would take over that person's save
      if (this.playerNamed(name)) throw new RpcError('denied', `${name} is the name of a real player on this server`)
      const skin = p.skin === undefined ? undefined : signedSkin(p.skin)
      const bot = this.bots.get(name) ?? this.addBot(name, false)
      // The real mod: a bot that is online can't be spawned again
      if (bot.online) throw badRequest(`bot is already online: ${name}`)
      if (skin) bot.skin = skin
      if (typeof p.x === 'number' && typeof p.y === 'number' && typeof p.z === 'number') bot.pos = { x: p.x + 0.5, y: p.y, z: p.z + 0.5 }
      bot.online = true
      bot.health = 20
      this.welcome(bot)
      return this.statusOf(bot)
    },
    // As with the real mod: the same player (uuid unchanged); when online it goes offline and online again, the task
    // is interrupted and the queue cancelled, with the events before the response
    'bot.profile': (p) => {
      const bot = this.bot(p.bot)
      const was = bot.name
      const name = p.name === undefined ? was : botName(p.name)
      // null takes the skin off
      const skin = p.skin === undefined ? bot.skin : p.skin === null ? undefined : signedSkin(p.skin)
      if (p.name === undefined && p.skin === undefined) throw badRequest('give name, skin or both')
      const renamed = name !== was
      if (renamed) {
        if (this.bots.has(name)) throw new RpcError('denied', `another bot is named ${name}`)
        if (this.playerNamed(name)) throw new RpcError('denied', `a player named ${name} is online`)
      }
      if (!renamed && skin?.value === bot.skin?.value && skin?.signature === bot.skin?.signature) return this.statusOf(bot)
      if (bot.online) {
        const reason = renamed ? `rejoining as ${name}` : 'rejoining with another skin'
        this.interrupt(bot, `the bot went offline: ${reason}`)
        this.cancelAll(bot)
        this.screens.delete(was)
        this.emit('bot.despawned', { bot: was, reason, rejoin: true })
      }
      if (renamed) {
        this.bots.delete(was)
        bot.name = name
        this.bots.set(name, bot)
      }
      bot.skin = skin
      if (bot.online) this.welcome(bot, renamed ? { was } : {})
      return this.statusOf(bot)
    },
    'bot.despawn': (p) => this.despawn(this.onlineBot(p.bot), 'despawned'),
    'bot.remove': (p) => {
      const bot = this.bot(p.bot)
      if (bot.online) throw badRequest(`bot is online: ${bot.name}`)
      this.bots.delete(bot.name)
      return {}
    },
    'screen.open': (p) => {
      const bot = this.onlineBot(p.bot)
      if (bot.task) throw new RpcError('busy', 'a task is running; screens can only be used while the bot has no task')
      // The screen that was open is closed for the new one, and the answer says so
      const closedScreen = this.putAwayScreen(bot)
      // A block is used in turns: someone else's is waited for as long as waitMs says, or refused at once
      const at = typeof p.x === 'number' ? position(p) : undefined
      const awaited = at ? this.awaitedTurn(bot, { at }) : undefined
      if (awaited) {
        const { line, ...waiting } = awaited
        if (!(numberOr(p.waitMs, 0) > 0)) throw new RpcError('block_busy', `it is not this bot's turn at ${String(line)}; nothing was done there`)
        return { open: false, waiting, ...(closedScreen ? { closedScreen } : {}) }
      }
      const state = this.screenOpen(bot, p)
      if (at && state.open === true) {
        const lapsed = this.turns.get(cellKey(at))?.lapsed
        if ((this.turns.get(cellKey(at))?.holder as Json | undefined)?.bot !== bot.name) this.turns.set(cellKey(at), { holder: { bot: bot.name, how: 'screen', ticks: 0 }, ...(lapsed ? { lapsed } : {}) })
        this.screenBlocks.set(bot.name, at)
        if (lapsed) state.lapsed = lapsed
      }
      return closedScreen ? { ...state, closedScreen } : state
    },
    'screen.look': (p) => this.screenLook(this.onlineBot(p.bot)),
    'screen.click': (p) => this.screenClick(this.onlineBot(p.bot), p),
    'screen.press': (p) => this.screenPress(this.onlineBot(p.bot), p),
    'screen.set': (p) => this.screenSet(this.onlineBot(p.bot), p),
    'screen.close': (p) => {
      // What is still held on the cursor goes back into the inventory
      const closed = this.putAwayScreen(this.onlineBot(p.bot))
      return { open: false, ...(closed?.cursor ? { cursor: closed.cursor } : {}) }
    },
    'bot.status': (p) => this.statusOf(this.bot(p.bot)),
    'bot.configure': (p) => ({ settings: Object.assign(this.bot(p.bot).settings, p.settings) }),
    'bot.chat': (p) => {
      const bot = this.onlineBot(p.bot)
      this.throttle(bot)
      // At most 1000 characters at a time; the / and whitespace at the start of each line are removed, so chat is
      // never taken for a command
      const whole = String(p.message ?? '')
      const message = whole
        .slice(0, 1000)
        .split(/\r?\n/)
        .map((line) => line.replace(/^[\s/]+/, ''))
        .filter((line) => line.length > 0)
        .join(' ')
      this.chatLog.push({ bot: bot.name, message })
      this.emit('chat', { player: bot.name, uuid: `uuid-${bot.name}`, message, isBot: true })
      // Answers like the real body: how many lines it was split into (at most 100 characters each, broken after
      // punctuation or a space where possible) and how many characters beyond 1000 were cut
      let lines = 0
      for (let rest = message.trim(); rest.length > 0; lines++) {
        let end = Math.min(rest.length, 100)
        if (rest.length > 100) for (let i = 100; i > 60; i--) if ('。！？；，、：）,.!?;:) '.includes(rest[i - 1]!)) { end = i; break }
        rest = rest.slice(end).trim()
      }
      return { lines, ...(whole.length > 1000 ? { cutChars: whole.length - 1000 } : {}) }
    },
    'waypoint.share': (p) => {
      const bot = this.onlineBot(p.bot)
      if (!this.waypointSharing) throw new RpcError('not_found', 'this server has no Share Where I am mod, so a waypoint cannot be shared; say the coordinates in chat')
      const note = String(p.note ?? '')
      const sent = { name: String(p.name), x: Number(p.x), y: Number(p.y), z: Number(p.z), dim: numberOr(p.dim, bot.dim), ...(note.length > 0 ? { note } : {}) }
      // The mod passes it on to the clients; the body hears it on its way in, the bot's own included
      this.emit('waypoint', { kind: 'share', player: bot.name, uuid: `uuid-${bot.name}`, isBot: true, ...sent })
      return sent
    },
    'bot.command': (p) => ({ output: this.command(this.onlineBot(p.bot), String(p.command ?? '')) }),
    'bot.tell': (p) => {
      const bot = this.onlineBot(p.bot)
      const to = [...this.bots.values()].find((b) => b !== bot && b.name.toLowerCase() === String(p.to).toLowerCase())
      if (!to) throw new RpcError('not_found', `no other bot is named ${String(p.to)}`)
      if (!to.online) throw new RpcError('offline', `${to.name} is not in the game`)
      this.emit('whisper', { bot: to.name, from: bot.name, message: String(p.message), isBot: true })
      return { output: [`You whisper to ${to.name}: ${String(p.message)}`] }
    },
    'bot.look': (p) => (this.onlineBot(p.bot), {}),
    'bot.attend': (p) => (this.onlineBot(p.bot), {}),
    'bot.drop': (p) => (this.onlineBot(p.bot), { dropped: 0 }),
    'bot.keys': () => ({ keys: MOCK_KEYS, clientOnly: [MOCK_CLIENT_ONLY] }),
    'quest.submit': (p) => this.questPress(this.onlineBot(p.bot), p, 'submit'),
    'quest.check': (p) => this.questPress(this.onlineBot(p.bot), p, 'check'),
    'quest.choose': (p) => this.questPress(this.onlineBot(p.bot), p, 'choose'),
    'quest.claim': (p) => this.questPress(this.onlineBot(p.bot), p, 'claim'),
    'bot.key': (p) => this.pressKey(this.onlineBot(p.bot), p),
    'bot.probe': (p) => {
      const bot = this.onlineBot(p.bot)
      const block = this.blockAt(position(p))
      if (block.loaded === false || block.air === true) return { ...block, canDig: false, digTicks: 0, toolSlot: -1, inReach: true, candidates: [] }
      // Stone needs a Tinkers' pickaxe; dirt and grass can be dug by hand and faster with a shovel; GregTech
      // machine casings need a wrench (the tool class they name themselves is wrench, level 2)
      const [rightTool, needs, ticks] = String(block.id).startsWith('gregtech:gt.blockcasings')
        ? [MOCK_WRENCH, { tool: 'wrench', level: 2, toolRequired: true }, 3]
        : block.id === 'minecraft:stone'
          ? ['TConstruct:pickaxe', { tool: 'pickaxe', level: 0, toolRequired: true }, 8]
          : ['TConstruct:shovel', { tool: 'shovel', level: 0, toolRequired: false }, 3]
      const byHand = { harvest: !needs.toolRequired, ticks: needs.toolRequired ? 0 : 18 }
      const candidates = [
        { slot: -1, item: 'hand', strength: 0.05, ...byHand },
        ...bot.inventory
          .filter((i) => i.id.startsWith('TConstruct:') || i.id === MOCK_WRENCH)
          .map((i) => ({
            slot: i.slot,
            item: `${i.id}:${i.meta}`,
            ...(i.id === rightTool ? { harvest: true, strength: 0.4, ticks } : { ...byHand, strength: byHand.harvest ? 0.05 : 0 }),
            level: i.id === rightTool || i.id === MOCK_WRENCH ? 3 : -1,
          })),
      ]
      const best = candidates.filter((c) => c.harvest).sort((a, b) => a.ticks - b.ticks)[0]
      return { ...block, canDig: best !== undefined, digTicks: best?.ticks ?? 0, toolSlot: best?.slot ?? -1, inReach: true, needs, candidates }
    },
    'task.start': (p, after) => this.taskStart(p, after),
    // The "task cancelled" events are sent first, and the response comes after them
    'task.cancel': (p) => {
      const bot = this.bot(p.bot)
      let ids: string[] = []
      if (typeof p.id !== 'string') {
        ids = this.cancelAll(bot)
      } else if (bot.task?.id === p.id) {
        ids = [p.id]
        this.endTask(bot, bot.task, {}, 'canceled')
      } else {
        const at = bot.queue.findIndex((t) => t.id === p.id)
        if (at >= 0) {
          ids = [p.id]
          this.finalize(bot, bot.queue.splice(at, 1)[0], 'canceled')
        }
      }
      return { canceled: ids.length, ids }
    },
    'task.list': (p) => {
      const bot = this.bot(p.bot)
      return { active: bot.task, queue: bot.queue, recent: bot.recent.slice(0, 10) }
    },
    'squad.list': (p) => this.squadCall('squad.list', p),
    'squad.start': (p) => this.squadCall('squad.start', p),
    'squad.stop': (p) => this.squadCall('squad.stop', p),
    'brain.ready': (p) =>
      this.forManaged('brain.ready', () => {
        const panel = p.panel as Json | undefined
        if (typeof p.name !== 'string' || typeof panel?.host !== 'string' || typeof panel.port !== 'number') throw badRequest('name and panel {host, port} are required')
        return {}
      }),
  }

  /** Too much speaking and too many commands in a short time: refused (a real server would kick it for spamming). */
  private throttle(bot: MockBot): void {
    const now = Date.now()
    const recent = (this.chatTimes.get(bot.name) ?? []).filter((t) => now - t < CHAT_BURST_WINDOW_MS)
    this.chatTimes.set(bot.name, recent)
    if (recent.length >= CHAT_BURST) throw new RpcError('denied', 'too many chat lines and commands in a short time; try again in a few seconds')
    recent.push(now)
  }

  /** Runs a command as the bot. The echo is both in output and sent as a bot.message event (before the response). */
  private command(bot: MockBot, command: string): string[] {
    const words = command.trim().split(/\s+/)
    const [verb = '', arg, ...rest] = words
    if (command.length > COMMAND_MAX_CHARS) throw badRequest('the command is too long for a chat line')
    // A command has to begin with all words of an entry on the allow list
    if (!ALLOWED_COMMANDS.some((entry) => entry.split(' ').every((w, i) => words[i] === w))) throw new RpcError('denied', `command is not on the bot allow list: ${words.slice(0, 2).join(' ')}`)
    this.throttle(bot)
    this.commandLog.push({ bot: bot.name, command })
    const output = this.commandEcho(bot, verb, arg, rest)
    if (output === undefined) return []
    this.emit('bot.message', { bot: bot.name, text: output })
    return [output]
  }

  private commandEcho(bot: MockBot, verb: string, arg: string | undefined, rest: string[]): string | undefined {
    if (verb === 'homes') return 'Unknown command at position 0: <--[HERE]'
    if (!arg) return undefined
    switch (verb) {
      case 'team':
        if (arg !== 'join' || !rest[0]) return undefined
        return this.teamInvites.get(rest[0]) === bot.name ? `Joined team '${rest[0]}'` : `Team '${rest[0]}' not found!`
      case 'sethome':
        if (!bot.homes.includes(arg)) bot.homes.push(arg)
        return `Home '${arg}' set!`
      case 'home':
        return arg === 'list' ? `${bot.name}: ${bot.homes.length} / 99: ${bot.homes.join(', ')}` : undefined
      case 'delhome': {
        const had = bot.homes.includes(arg)
        bot.homes = bot.homes.filter((h) => h !== arg)
        return had ? `Home '${arg}' deleted!` : `Unknown Home: '${arg}'!`
      }
      case 'tell':
      case 'msg':
      case 'w': {
        const message = rest.join(' ')
        const otherBot = this.onlineBots().find((b) => b.name === arg)
        if (!otherBot && !this.players.some((pl) => pl.name === arg)) return 'That player cannot be found'
        if (otherBot) this.emit('whisper', { bot: otherBot.name, from: bot.name, message })
        return `You whisper to ${arg}: ${message}`
      }
      default:
        return undefined
    }
  }

  // ── Tasks ──

  private taskStart(p: Json, after: (() => void)[]): unknown {
    const bot = this.onlineBot(p.bot)
    const spec = (p.task ?? {}) as Json
    const type = String(spec.type ?? '')
    if (!Object.hasOwn(this.tasks, type)) throw badRequest(`unknown task type: ${type}`)
    this.tasks[type].check?.(spec)
    const append = p.mode === 'append'
    if (append && bot.task && bot.queue.length >= MAX_QUEUE) throw new RpcError('too_large', `at most ${MAX_QUEUE} tasks may wait in the queue`)
    const task: MockTask = {
      id: `t${this.nextTask++}`,
      type,
      params: { ...spec },
      // The response always says queued; a task.update with running is sent when it really starts
      state: 'queued',
      progress: { done: 0, total: 100, phase: '', note: '' },
      createdAt: Date.now(),
    }
    // The canceled events of tasks that are replaced are sent before the response
    const replaced = append ? [] : this.cancelAll(bot)
    if (bot.task) {
      bot.queue.push(task)
    } else {
      this.closeScreenFor(bot, task, true)
      bot.task = task
      after.push(() => this.run(bot, task))
    }
    return { task: { ...task }, replaced }
  }

  /**
   * Closes the screen the bot has open, as the body does before a task or another screen: what is on the cursor
   * goes back into the inventory. Says what was closed; undefined when none was open.
   */
  private putAwayScreen(bot: MockBot): Json | undefined {
    const open = this.screens.get(bot.name)
    if (!open) return undefined
    if (open.cursor) putInInventory(bot, open.cursor)
    this.screens.delete(bot.name)
    // The block whose screen it was goes to the next in line, unless a batch of the bot's keeps it
    const at = this.screenBlocks.get(bot.name)
    this.screenBlocks.delete(bot.name)
    if (at && (this.turns.get(cellKey(at))?.holder as Json | undefined)?.how === 'screen') this.release(at)
    return { screen: open.title, ...(open.cursor ? { cursor: { ...open.cursor } } : {}) }
  }

  /** A task that starts closes the open screen first (waiting is the one a player does with a screen open). */
  private closeScreenFor(bot: MockBot, task: MockTask, atRequest = false): void {
    const closed = task.type === 'wait' ? undefined : this.putAwayScreen(bot)
    if (closed) task.closedScreen = { ...closed, ...(atRequest ? { atRequest: true } : {}) }
  }

  private readonly tasks: Record<string, TaskRules> = {
    goto_player: {}, follow: {}, dig: {}, place: {}, clear: {}, flatten: {}, haul: {}, collect: {}, wait: {},
    goto: {
      check: (spec) => {
        num(spec, 'x')
        num(spec, 'z')
      },
      doomed: (bot, p) => {
        const block = blockOf(bot.pos)
        const far = Math.round(Math.hypot(Number(p.x) - block.x, Number(p.z) - block.z))
        return far > MAX_TRAVEL ? failed('unreachable', `that is ${far} blocks away and the bot walks at most ${MAX_TRAVEL}; teleport closer first`, { block }) : undefined
      },
    },
    home: {
      begins: (bot, p) => {
        const name = String(p.name ?? '')
        if (bot.homes.includes(name)) return undefined
        const message = `Unknown Home: '${name}'!`
        this.emit('bot.message', { bot: bot.name, text: message })
        return failed('invalid', message, { dim: bot.dim, block: blockOf(bot.pos) })
      },
    },
    give: {
      doomed: (bot, p) => {
        const target = String(p.player ?? '')
        if (![...this.players, ...this.onlineBots()].some((who) => who.name === target && who !== bot)) return failed('unreachable', `${target} is not here`, { dropped: 0 })
        return listOf(p.items).some((w) => bot.inventory.some((i) => i.id === w.id)) ? undefined : failed('no_material', 'the bot carries none of those items', { dropped: 0 })
      },
    },
    fill: {
      begins: (bot, p) => {
        // Like the real body: with meta, only that kind counts
        const want = selector({ id: p.item, meta: p.meta })
        if (typeof p.item !== 'string' || bot.inventory.some(matches(want))) return undefined
        const name = want.meta === undefined ? p.item : `${p.item}:${want.meta}`
        return failed('no_material', `out of ${name}; 1 more needed`, { removed: 0, placed: 0, freeSlots: freeSlots(bot) }, { item: want, missing: 1 })
      },
    },
    attack: {
      check: ({ entities }) => {
        if (listOf(entities).length === 0) throw badRequest('give entities: 1 to 16 of {uuid,dim} from world.entities')
      },
    },
    hold: {
      check: ({ ticks }) => {
        if (outside(ticks, 1200)) throw badRequest('ticks is how long to hold the keys: 1 to 1200 (20 make a second)')
      },
    },
    deposit: {
      check: (spec) => {
        if (usesBag(spec) && listOf(spec.items).length === 0) throw badRequest('items must list what goes into the bag')
      },
      begins: (bot, p) => this.moveItems(bot, p, true),
    },
    withdraw: { check: usesBag, begins: (bot, p) => this.moveItems(bot, p, false) },
    use: {
      // Holds item (without it an empty hand, and then on is required); which side to click, where on it and how
      // many times can be given
      check: (spec) => {
        if (spec.item !== undefined && !isItem(spec.item)) throw badRequest('item must be {id, meta?}')
        if (spec.item === undefined && positions(spec.on).length === 0) throw badRequest('an empty hand needs a block to click: give on')
        if (spec.side !== undefined && !Object.hasOwn(SIDES, String(spec.side))) throw badRequest(`side must be one of ${Object.keys(SIDES).join(', ')}`)
        if (spec.times !== undefined && outside(spec.times, 64)) throw badRequest('times must be 1 to 64')
      },
      begins: (bot, p) => this.use(bot, p),
    },
    // A recipe that can't be read, missing materials, or no crafting table nearby when one is needed: the real mod
    // fails in the first moment. The grid form (the caller gives the layout: the 9 cells of the 3×3, row by row) has
    // checks of its own
    craft: {
      check: ({ grid, id }) => {
        if (grid === undefined) {
          if (!this.recipeBook.some((e) => e.id === id)) throw badRequest(`unknown item id: ${String(id)}`)
        } else {
          if (!Array.isArray(grid) || grid.length !== 9) throw badRequest('grid must list the 9 cells of a 3x3 grid, row by row')
          if (grid.every((cell) => cell === null)) throw badRequest('the grid is empty')
        }
      },
      begins: (bot, p) => ifFailed(Array.isArray(p.grid) ? this.craftGrid(bot, p, false) : this.craftPlan(bot, p)),
      ends: (bot, p) => {
        if (Array.isArray(p.grid)) return this.craftGrid(bot, p)
        const plan = this.craftPlan(bot, p)
        return 'error' in plan ? plan : this.make(bot, plan.entry, plan.recipe.ingredients, plan.recipe.gives * plan.rounds, plan.rounds)
      },
    },
    // A machine the body doesn't know: tried as a player would; one that doesn't start (nothing changed inside for 10
    // seconds) fails on the spot with the ingredients still carried.
    // Otherwise: not a machine, ingredients not carried, or the machine didn't start (the real mod waits 3 seconds to
    // see, here it is known at once)
    process: {
      check: (spec) => {
        const inputs = listOf(spec.inputs)
        if (positions(spec.machine).length === 0) throw badRequest('missing or non-numeric field: machine')
        if (inputs.length === 0 || inputs.length > 9) throw badRequest('inputs must list 1 to 9 items')
        if (inputs.some((i) => typeof i.count !== 'number' || i.count <= 0)) throw badRequest('each input needs a count')
      },
      begins: (bot, p) => {
        const device = findAt(this.devices, p.machine)
        return ifFailed(device ? this.processOnDevice(bot, p, device, false) : this.processPlan(bot, p))
      },
      ends: (bot, p) => {
        const device = findAt(this.devices, p.machine)
        return device ? this.processOnDevice(bot, p, device, true) : this.process(bot, p)
      },
    },
    blueprint: {
      // As with the real mod: wrong arguments, no such blueprint and an area beyond 64×64 columns are all refused at
      // the start
      check: (spec) => {
        const { from, to } = this.blueprintPlan(spec)
        const [wide, deep] = [to.x - from.x + 1, to.z - from.z + 1]
        if (wide <= BLUEPRINT_MAX_SIDE && deep <= BLUEPRINT_MAX_SIDE) return
        throw badRequest(`one task works on at most ${BLUEPRINT_MAX_SIDE}x${BLUEPRINT_MAX_SIDE} columns and this covers ${wide}x${deep}; give x1, x2, z1, z2 to take it a part at a time`)
      },
      ends: (bot, p) => this.buildBlueprint(bot, p),
    },
  }

  private markRunning(bot: MockBot, task: MockTask): void {
    if (task.state !== 'queued') return
    task.state = 'running'
    task.startedAt = Date.now()
    this.emit('task.update', { bot: bot.name, task: { ...task } })
  }

  /** A task begins: sends running; some tasks have a result at once, as with the real mod. */
  private run(bot: MockBot, task: MockTask): void {
    if (bot.task !== task || task.state !== 'queued') return
    // A task bound to fail from the start. The real mod then sends two task.updates with failed in a row, the first
    // without finishedAt.
    const rules = this.tasks[task.type]
    const doomed = rules.doomed?.(bot, task.params)
    if (doomed) {
      Object.assign(task, { state: 'failed', startedAt: Date.now(), ...doomed })
      this.emit('task.update', { bot: bot.name, task: { ...task } })
      this.endTask(bot, task, doomed)
      return
    }
    this.markRunning(bot, task)
    this.begin(bot, task)
  }

  /**
   * The task is at its block. It takes its turn there first: a block someone else holds is waited for (or, with
   * failIfBusy, fails the task at once), and so is a machine that is busy with something else, unless override.
   */
  private begin(bot: MockBot, task: MockTask): void {
    const p = task.params
    const waits = (phase: string, note: string, turn?: Json): void => {
      task.progress = { ...task.progress, phase, note, ...(turn ? { turn } : {}) }
      this.waitingTasks.push({ bot, task })
      this.emit('task.update', { bot: bot.name, task: { ...task } })
    }
    const awaited = this.awaitedTurn(bot, p)
    if (awaited) {
      const { line, ...turn } = awaited
      if (p.failIfBusy === true) return this.endTask(bot, task, failed('block_busy', `it is not this bot's turn at ${String(line)}; nothing was done there`, undefined, turn))
      return waits('', `waiting for a turn at ${String(line)}; place ${String(turn.place)} in line`, turn)
    }
    const machine = task.type === 'process' && listOf(p.inputs).length > 0 ? findAt(this.machines, positions(p.machine)[0]) : undefined
    const busy = machine ? this.busyWith(bot, machine) : []
    if (machine && busy.length > 0 && p.override !== true) {
      const said = busy.map((b) => String(b.text)).join('; ')
      const fed = busy.some((b) => b.reason === 'fed')
      if (fed || p.failIfBusy === true) {
        return this.endTask(bot, task, failed(
          'machine_busy',
          `the machine is busy with something else: ${said}. Nothing was put in and its circuit was not changed${fed ? '; what feeds it stays, so waiting does not change that' : '; without failIfBusy the task waits until it is idle and empty'}. override: true loads it as it is`,
          undefined,
          { ...describeMachine(machine), busy },
        ))
      }
      return waits('waiting for the machine to be idle and empty', said)
    }
    task.progress = { done: task.progress?.done ?? 0, total: task.progress?.total ?? 100, phase: '', note: '' }
    const outcome = this.tasks[task.type].begins?.(bot, p)
    if (outcome) {
      this.endTask(bot, task, outcome)
    } else if (this.autoFinishMs !== undefined && task.type !== 'follow') {
      this.later(this.autoFinishMs, () => {
        if (bot.task === task) this.completeTask(bot.name)
      })
    }
  }

  /** The deposit and withdraw tasks: things really move between the inventory and the container. */
  private moveItems(bot: MockBot, p: Json, storing: boolean): Outcome {
    const box = this.storeFor(bot, (p.container ?? {}) as Json, storing, p.fromInputs === true)
    if ('error' in box) return box
    if (!storing) {
      const result = retrieve(bot, box, listOf(p.items))
      box.settle?.()
      // The holder took its products out of the machine it left a batch in: the machine is free again
      const [at] = positions(p.container)
      const machine = at ? findAt(this.machines, at) : undefined
      if (at && machine && (this.turns.get(cellKey(at))?.holder as Json | undefined)?.how === 'batch' && (machine.outputs ?? []).length === 0) this.release(at)
      return { result }
    }
    // Without items: everything but tools (with durability), food and keep (into a machine the body doesn't know:
    // nothing); a bag itself isn't put into itself
    const keep = listOf(p.keep) as unknown[]
    const wanted = Array.isArray(p.items) || box.device ? listOf(p.items) : bot.inventory.filter((i) => i.durability === undefined && this.usable.get(i.id)?.food === undefined && !keep.includes(i.id)).map(({ id, meta }) => ({ id, meta }))
    const { moved, refused } = store(bot, box, wanted, (i) => i.id !== box.bag)
    box.settle?.()
    const result = { moved, freeSlots: freeSlots(bot) }
    return refused && moved === 0 && !box.device ? failed('container_full', 'the container has no room for these items', result) : { result }
  }

  /**
   * What a container in deposit / withdraw stands for: a position, one side of a machine, or "the GUI that opens when
   * right-clicking with this carried item" (a carried bag).
   */
  private storeFor(bot: MockBot, at: Json, storing: boolean, fromInputs: boolean): (Store & { bag?: string; device?: boolean }) | Failure {
    const opener = at.item as (Kind & Json) | undefined
    if (opener) {
      if (!bot.inventory.some(matches(opener))) return failed('no_material', 'the bot carries no such item to open')
      const inside = this.bags.get(opener.id)
      if (!inside) return failed('invalid', 'using that item opened no screen; it may be something to place or to wear instead')
      return { ...storeOf(inside), bag: opener.id }
    }
    if (typeof at.side === 'string') {
      // Clicking that side (while sneaking) opens the GUI of the cover on it, for storing and retrieving there.
      // When not sneaking, or when the side has no cover that holds items, there is no GUI to use
      const cover = at.sneak === true ? this.coverAt(at, at.side) : undefined
      return cover ? storeOf((cover.items ??= []), cover.slots) : failed('invalid', `clicking the ${at.side} face${at.sneak === true ? ' while sneaking' : ''} opened no screen that holds items`)
    }
    const chest = findAt(this.containers, at)
    // Drawers accept only the kinds they already hold, or take the item into a compartment without one assigned
    if (chest) return storeOf(chest.items, chest.kind === 'drawers' ? chest.slots : undefined)
    // GregTech machine: storing puts things into the input slots; retrieving takes only from the output slots by
    // default (process with collect empties them when done, without it the products stay there), and from the
    // input slots only with fromInputs
    const machine = findAt(this.machines, at)
    if (machine) return storing || fromInputs ? storeOf((machine.inputs ??= []), machine.inputSlots) : storeOf((machine.outputs ??= []))
    const device = findAt(this.devices, at)
    return device ? { ...this.deviceStore(device, storing, fromInputs), device: true } : failed('invalid', 'there is no container at that position')
  }

  /** The cover on this side of the machine there, when it is one that holds items. */
  private coverAt(at: unknown, side: unknown): MockCover | undefined {
    return findAt(this.machines, at)?.covers?.find((cv) => cv.side === side && cv.slots !== undefined)
  }

  /**
   * The use task: takes a carried item into the hand (or an empty hand) and right-clicks. The result reports only
   * visible changes, plus how many clicks and on which side.
   */
  private use(bot: MockBot, p: Json): Outcome {
    const want = p.item as (Kind & Json) | undefined
    const on = positions(p.on)[0] as BlockPos | undefined
    const clicks = numberOr(p.times, 1)
    const side = typeof p.side === 'string' ? p.side : 'north'
    const clicked = on ? { clicks, side } : { clicks }
    const log = (item: Json): void => void this.clickLog.push({ bot: bot.name, on, ...item, ...clicked, ...(p.hit !== undefined ? { hit: p.hit } : {}) })
    const used = (what: string, changes: Json): Outcome => ({ result: { used: what, gained: [], lost: [], ...changes, health: bot.health, food: bot.food, freeSlots: freeSlots(bot) } })
    if (!want) {
      log({})
      return used('an empty hand', clicked)
    }
    const held = bot.inventory.find(matches(want))
    if (!held) return failed('no_material', 'the bot carries no such item')
    /** This many of what is in hand are gone. */
    const lose = (count: number): MockStack[] => {
      held.count -= count
      dropEmpty(bot)
      return [stackOf(held, count)]
    }
    // Right-clicking drawers: the first click stores the stack in hand, and a second right after is a "double
    // click" that stores all of that kind being carried
    const drawer = on && findAt(this.containers.filter((box) => box.kind === 'drawers'), on)
    if (drawer) {
      const lost = lose(clicks >= 2 ? held.count : Math.min(64, held.count))
      addTo(drawer.items, lost[0])
      return used(held.name, { lost, ...clicked })
    }
    if (on) {
      log({ item: held.id })
      const liquid = this.liquids.get(cellKey(on))
      if (liquid) return used(held.name, this.useOnLiquid(bot, held, on, liquid, lose))
      if (MOCK_BLOCK_ITEM.test(held.id)) return used(held.name, { ...clicked, ...this.useBlock(held, on, side, lose) })
    }
    const effect = this.usable.get(held.id) ?? {}
    const lost = effect.food !== undefined || effect.wear === true ? lose(1) : []
    if (effect.food !== undefined) bot.food = Math.min(20, bot.food + effect.food)
    return used(held.name, { lost, ...(this.bags.has(held.id) ? { openedScreen: true } : {}), ...clicked })
  }

  /**
   * At a liquid: like the real body, look at its upper surface and right-click, and when the crosshair falls on the
   * block below and nothing happens, use it once more along the line of sight; empty buckets and cells are filled at
   * a source block.
   */
  private useOnLiquid(bot: MockBot, held: MockStack, on: BlockPos, liquid: Kind & { name: string; fluid: string }, lose: (count: number) => MockStack[]): Json {
    const block = blockRef(liquid)
    const source = liquid.meta === 0
    const below = { ...on, y: on.y - 1 }
    let filledIs: (Kind & { name: string }) | undefined
    if (held.id === 'minecraft:bucket') filledIs = { id: `minecraft:${liquid.fluid}_bucket`, meta: 0, name: `${liquid.name} Bucket` }
    if (held.id === 'IC2:itemCellEmpty' && held.meta === 0) filledIs = { id: 'IC2:itemCellEmpty', meta: 1, name: `${liquid.name} Cell` }
    const gained: MockStack[] = []
    let lost: MockStack[] = []
    if (filledIs && source) {
      lost = lose(1)
      gained.push({ ...filledIs, count: 1 })
      const have = bot.inventory.find(sameKind(filledIs))
      if (have) have.count += 1
      else bot.inventory.push({ slot: 35, ...filledIs, count: 1 })
      this.liquids.delete(cellKey(on))
    }
    return {
      clicks: 1,
      lookedAt: 'up',
      liquid: { fluid: liquid.fluid, name: liquid.name, source },
      crosshair: { ...below, side: 'up', block: blockRef(this.blockAt(below)) },
      fluidContainer: filledIs ? { filledIs } : { none: true },
      blockBefore: block,
      blockNow: blockRef(this.blockAt(on)),
      alsoInAir: 1,
      looking: { ...on, side: 'up', block },
      gained,
      lost,
    }
  }

  /**
   * A block in hand: placed into the cell outside the clicked side (reporting what that cell was before and is now
   * like the real body, with the reason when it wasn't placed).
   */
  private useBlock(held: MockStack, on: BlockPos, side: string, lose: (count: number) => MockStack[]): Json {
    const d = SIDES[side]
    const cell = { x: on.x + d.x, y: on.y + d.y, z: on.z + d.z }
    const there = this.blockAt(cell)
    const before = blockRef(there)
    const blockBefore = blockRef(this.blockAt(on))
    let notPlaced: string | undefined
    if (there.air !== true) notPlaced = `the cell the block would go into, (${cellKey(cell)}), is taken by ${before} "${String(there.name ?? '')}"`
    else if (held.id === 'minecraft:ladder' && side === 'up') notPlaced = `the block's own rule says it cannot stand in (${cellKey(cell)}) placed against that face (some blocks need a solid block behind them, or a certain ground)`
    if (notPlaced === undefined) this.changedBlocks.set(cellKey(cell), { id: held.id, meta: 0, name: held.name })
    return {
      blockBefore,
      blockNow: blockBefore,
      placeCell: { ...cell, before, now: blockRef(this.blockAt(cell)) },
      ...(notPlaced ? { notPlaced } : { lost: lose(1) }),
    }
  }

  private finalize(bot: MockBot, task: MockTask, state: TaskState, outcome: Outcome = {}): void {
    task.state = state
    task.finishedAt = Date.now()
    if (outcome.result) task.result = outcome.result
    if (outcome.error) task.error = outcome.error
    if (state === 'done') task.progress = { ...task.progress, done: task.progress.total }
    bot.recent.unshift(task)
    if (bot.recent.length > 10) bot.recent.pop()
    this.emit('task.update', { bot: bot.name, task: { ...task } })
  }

  private endTask(bot: MockBot, task: MockTask, outcome: Outcome, state: TaskState = outcome.error ? 'failed' : 'done'): void {
    if (bot.task === task) bot.task = null
    this.finalize(bot, task, state, outcome)
    if (state === 'failed' && bot.queue.length > 0) {
      this.cancelAll(bot)
      return
    }
    const next = bot.queue.shift()
    if (next && bot.online) {
      this.closeScreenFor(bot, next)
      bot.task = next
      this.run(bot, next)
    }
  }

  /** Cancels the current task and the whole queue and returns the ids cancelled. */
  private cancelAll(bot: MockBot): string[] {
    const tasks = [...(bot.task ? [bot.task] : []), ...bot.queue]
    bot.task = null
    bot.queue = []
    for (const t of tasks) this.finalize(bot, t, 'canceled')
    return tasks.map((t) => t.id)
  }

  /**
   * Going offline or dying: the current task fails with interrupted. (Going offline, a task stays in the save;
   * simplified here to ending it directly.)
   */
  private interrupt(bot: MockBot, message: string): void {
    if (!bot.task) return
    const task = bot.task
    bot.task = null
    this.markRunning(bot, task)
    this.finalize(bot, task, 'failed', failed('interrupted', message))
  }

  // ── Quest book ──

  private quests(): MockQuest[] {
    if (!this.questBook) throw new RpcError('not_found', 'this server has no quest book (BetterQuesting)')
    return this.questBook
  }

  private quest(id: unknown): MockQuest {
    const q = this.quests().find((x) => x.id === String(id ?? '').trim().toLowerCase())
    if (!q) throw new RpcError('not_found', `there is no quest with id ${String(id)}`)
    return q
  }

  /** Whose progress to look at: someone online or known to the quest book. Without a name, no progress. */
  private questPlayer(name: unknown): QuestProgress | undefined {
    if (typeof name !== 'string' || name.length === 0) return undefined
    const known = this.questProgress.get(name.toLowerCase())
    if (!known && !this.isOnline(name)) throw new RpcError('not_found', `the quest book knows no player named ${name}`)
    return known ?? { complete: new Set(), claimed: new Set() }
  }

  /**
   * The tasks of each quest for each player: whether done and how many were handed in (in the order of tasks); for a
   * reward to choose, which was chosen.
   */
  private readonly questTasks = new Map<string, { done: boolean[]; counted: number[][] }>()
  private readonly questChoices = new Map<string, number>()

  /**
   * The quest book's buttons (quest.submit / check / choose / claim), like the real body: only the bot's own progress
   * changes, and a button that is grayed out in the client gives pressed:false with the reason;
   * when handing in or ticking has met all tasks, the quest is complete at the quest book's next check (here: the
   * next request), and this result has tasksDone.
   * Simplified: retrieval tasks count by item id, and other tasks (crafting, hunting) are never "detected" as done.
   */
  private questPress(bot: MockBot, p: Json, button: 'submit' | 'check' | 'choose' | 'claim'): Json {
    if (bot.task) throw new RpcError('busy', 'a task is running; the quest book is for when the bot is idle')
    const q = this.quest(p.id)
    const key = bot.name.toLowerCase()
    const who = this.questProgress.get(key) ?? { complete: new Set(), claimed: new Set() }
    this.questProgress.set(key, who)
    const slot = `${key}|${q.id}`
    const tasks = this.questTasks.get(slot) ?? { done: q.tasks.map(() => who.complete.has(q.id)), counted: q.tasks.map((t) => listOf(t.items).map(() => 0)) }
    this.questTasks.set(slot, tasks)
    const before = this.questState(q, who)!
    const press = { q, who, slot, tasks, before }
    if (button === 'choose') return this.questChoose(bot, p, press)
    if (button === 'claim') return this.questClaim(bot, press)

    const locked = before === 'locked'
    const wasDone = [...tasks.done]
    const wasCounted = tasks.counted.map((c) => [...c])
    let lost: Json[] = []
    if (button === 'submit') {
      if (before.startsWith('complete')) return notPressed(press, 'Detect/Submit', before === 'complete' ? 'the quest is complete and its reward has been claimed' : 'the quest is complete; its reward is waiting to be claimed')
      if (!locked) lost = this.questHandIn(bot, q, tasks)
    } else {
      const n = num(p, 'task')
      if (n < 0 || n >= q.tasks.length) throw badRequest(`the quest has ${q.tasks.length} task(s), numbered from 0; there is no task ${n}`)
      if (q.tasks[n].type !== 'checkbox') throw badRequest(`task ${n} is a ${String(q.tasks[n].type)} task, not a checkbox`)
      if (tasks.done[n]) return notPressed(press, 'checkbox', 'that checkbox is already ticked')
      tasks.done[n] = true
    }
    if (!locked && tasks.done.every((d) => d)) who.complete.add(q.id)
    const unmet = `it needs ${q.requires.filter((r) => !who.complete.has(r)).join(', ')} (requirement logic AND)`
    return {
      pressed: true,
      // All tasks are met: the quest still has its old state in the result and is marked complete at the quest book's
      // next check
      quest: questRef(press),
      tasks: q.tasks.map((t, n) => {
        const progress = tasks.counted[n]
        const changed = progress.some((c, k) => c !== wasCounted[n][k])
        return {
          task: n,
          type: t.type,
          complete: tasks.done[n],
          ...(wasDone[n] !== tasks.done[n] ? { was: wasDone[n] } : {}),
          ...(progress.length > 0 ? { progress, ...(changed ? { progressWas: wasCounted[n] } : {}) } : {}),
        }
      }),
      ...(!locked && who.complete.has(q.id) ? { tasksDone: true } : {}),
      ...(!locked
        ? {}
        : button === 'check'
          ? { note: `the quest is locked: the tick is kept and counts once the quest unlocks; ${unmet}` }
          : { note: `the quest is locked: the quest book takes a submission only for an unlocked quest, so nothing was looked at; ${unmet}` }),
      ...(lost.length > 0 ? { lost } : {}),
      freeSlots: freeSlots(bot),
    }
  }

  /** Counts what the bot carries for each retrieval task, and takes what is consumed. */
  private questHandIn(bot: MockBot, q: MockQuest, tasks: { done: boolean[]; counted: number[][] }): Json[] {
    const lost: Json[] = []
    q.tasks.forEach((t, n) => {
      const items = listOf(t.items)
      const counted = tasks.counted[n]
      if (tasks.done[n] || !/retrieval/.test(String(t.type)) || items.length === 0) return
      items.forEach((want, k) => {
        const fits = matches({ id: want.id })
        const take = Math.min(Number(want.count) - counted[k], total(bot.inventory.filter(fits)))
        if (take <= 0) return
        counted[k] += take
        if (t.consumed !== true) return
        spend(bot, fits, take)
        lost.push({ id: want.id, meta: want.meta ?? 0, name: want.name, count: take })
      })
      tasks.done[n] = items.every((want, k) => counted[k] >= Number(want.count))
    })
    return lost
  }

  private questChoose(bot: MockBot, p: Json, press: QuestPress): Json {
    const r = num(p, 'reward')
    const c = num(p, 'choice')
    const reward = press.q.rewards[r]
    if (reward?.type !== 'choice') throw badRequest(`reward ${r} is not a choice`)
    const items = listOf(reward.items)
    if (c < 0 || c >= items.length) throw badRequest(`reward ${r} has ${items.length} item(s) to choose from, numbered from 0; there is no ${c}`)
    this.questChoices.set(`${press.slot}|${r}`, c)
    return { pressed: true, quest: questRef(press), chosen: { reward: r, choice: c, item: items[c] }, note: 'the server keeps a choice in memory only, not in the save: if it restarts before the reward is claimed, the choice has to be made again', freeSlots: freeSlots(bot) }
  }

  private questClaim(bot: MockBot, press: QuestPress): Json {
    const { q, who, slot, before } = press
    if (q.rewards.length === 0) return notPressed(press, 'Claim', 'the quest has no rewards')
    if (!who.complete.has(q.id)) return notPressed(press, 'Claim', `the quest is not complete (${before})`)
    if (who.claimed.has(q.id)) return notPressed(press, 'Claim', 'the reward has already been claimed')
    const picked = q.rewards.map((_, n) => this.questChoices.get(`${slot}|${n}`))
    const choices = q.rewards.flatMap((r, n) => (r.type === 'choice' && picked[n] === undefined ? [{ reward: n, items: r.items }] : []))
    if (choices.length > 0) return { ...notPressed(press, 'Claim', 'a reward is one to pick from and nothing is picked yet (choices lists it): pick one first'), choices }
    const gained = q.rewards.flatMap((r, n) => (r.type === 'choice' ? [listOf(r.items)[picked[n]!]] : r.type === 'item' ? listOf(r.items) : []))
    for (const it of gained) putInFreeSlot(bot, recipeItem(it, Number(it.count)))
    who.claimed.add(q.id)
    return {
      pressed: true,
      quest: questRef(press, this.questState(q, who)),
      ...(gained.length > 0 ? { gained: gained.map((it) => ({ id: it.id, meta: it.meta ?? 0, name: it.name, count: it.count })) } : {}),
      freeSlots: freeSlots(bot),
    }
  }

  private questState(q: MockQuest, who: QuestProgress | undefined): string | undefined {
    if (!who) return undefined
    if (who.complete.has(q.id)) return who.claimed.has(q.id) ? 'complete' : 'complete, reward unclaimed'
    return q.requires.every((r) => who.complete.has(r)) ? 'available' : 'locked'
  }

  // ── Items, recipes, crafting ──

  private requireRecipes(): void {
    if (!this.recipesReady) throw new RpcError('busy', 'the recipe index is still being built; try again in a few seconds')
  }

  private recipeEntry(id: unknown, meta: number): MockRecipeItem | undefined {
    return this.recipeBook.find((e) => e.id === id && e.meta === meta)
  }

  /** Whether this item is registered under this ore dictionary name. */
  private hasOre(item: Kind, ore: string): boolean {
    return this.recipeEntry(item.id, item.meta)?.ores?.includes(ore) === true
  }

  /** Whether an item meets an ingredient's requirement. */
  private fitsIngredient(ing: MockIngredient): (item: Kind) => boolean {
    return (item) => (ing.ore !== undefined ? this.hasOre(item, ing.ore) : item.id === ing.id && (ing.meta === undefined || item.meta === ing.meta))
  }

  private carried(bot: MockBot, ing: MockIngredient): number {
    return total(bot.inventory.filter(this.fitsIngredient(ing)))
  }

  /** An ingredient of a recipe in the shape of the real mod's ingredients / missing; with a bot it has have. */
  private ingredientJson(ing: MockIngredient, count: number, bot?: MockBot): Json {
    const known = this.recipeBook.filter(this.fitsIngredient(ing))
    // No meta means that any variant will do
    const what = ing.ore === undefined
      ? { name: `${known[0]?.name ?? ing.id}${ing.meta === undefined ? ' (any variant)' : ''}`, ...selector({ id: ing.id, meta: ing.meta }) }
      : { name: `${known[0]?.name ?? '?'} (any ${ing.ore})`, ore: ing.ore, ...(known[0] ? { example: pick(['id', 'meta'])(known[0]) } : {}), ...(known.length > 1 ? { alternatives: known.length } : {}) }
    return { count, ...what, ...(ing.tool ? { tool: true } : {}), ...(bot ? { have: this.carried(bot, ing) } : {}) }
  }

  /** Fails when the bot doesn't carry the ingredients for this many rounds; describe: how the result names each. */
  private lacking(bot: MockBot, ingredients: MockIngredient[], rounds: number, result: Json, describe: (ing: MockIngredient, count: number) => Json): Failure | undefined {
    // A tool is put into its cell each round, so one is enough; the other ingredients are used up once per round
    const missing = ingredients
      .map((ing) => ({ ing, short: (ing.tool ? ing.count : ing.count * rounds) - this.carried(bot, ing) }))
      .filter(({ short }) => short > 0)
      .map(({ ing, short }) => describe(ing, short))
    return missing.length > 0 ? failed('no_material', `the inventory lacks ingredients for ${rounds} round(s) of this recipe`, result, { missing }) : undefined
  }

  /** The crafting table that is given, or the first one near the bot. */
  private tableFor(bot: MockBot, p: Json): BlockPos | undefined {
    return positions(p.table)[0] ?? this.craftingTables.find((t) => within(t, blockOf(bot.pos), CRAFT_TABLE_SEARCH))
  }

  /** The ingredients are used up from the inventory (tools stay) and the product goes into it. */
  private make(bot: MockBot, entry: MockRecipeItem, ingredients: MockIngredient[], crafted: number, rounds: number): Outcome {
    for (const ing of ingredients) if (!ing.tool) spend(bot, this.fitsIngredient(ing), ing.count * rounds)
    putInInventory(bot, { ...entry, count: crafted })
    return { result: { crafted, item: kindOf(entry), freeSlots: freeSlots(bot) } }
  }

  /**
   * What the craft task does in the first moment: find the recipe, count the materials, find a crafting table.
   * Whichever step fails is the reason the task fails (in the real mod's words).
   */
  private craftPlan(bot: MockBot, p: Json): { entry: MockRecipeItem; recipe: MockCrafting; rounds: number } | Failure {
    const meta = Math.max(0, numberOr(p.meta, 0))
    const index = Math.max(0, numberOr(p.recipe, 0))
    const nothing = { crafted: 0, freeSlots: freeSlots(bot) }
    const entry = this.recipeEntry(p.id, meta)
    if (!entry?.crafting?.length) return failed('invalid', `no crafting-table recipe is known for ${String(p.id)}/${meta}`, nothing)
    const recipe = entry.crafting[index]
    if (!recipe) return failed('invalid', `it has ${entry.crafting.length} crafting recipes; there is no number ${index}`, nothing)
    if (recipe.unreadable) return failed('invalid', 'this recipe is of a kind the bot cannot lay out by itself', nothing)
    const rounds = Math.ceil(clamped(p.count, 1, 2304, 1) / recipe.gives)
    const result = { ...nothing, item: kindOf(entry) }
    const lacking = this.lacking(bot, recipe.ingredients, rounds, result, (ing, count) => this.ingredientJson(ing, count))
    if (lacking) return lacking
    if (recipe.grid === '3x3') {
      const table = this.tableFor(bot, p)
      if (!table) return failed('invalid', NO_TABLE, result)
      if (this.blockAt(table).air === true) return failed('invalid', 'there is no crafting table at that position', result, { ...posOf(table) })
    }
    return { entry, recipe, rounds }
  }

  /**
   * The craft task's grid form: the caller says what goes into each cell ({id, meta?}, {ore} or null) and it is made
   * for rounds rounds.
   * What comes out of the layout is up to "the game": here, whether the ingredients match one of the crafting recipes
   * of the item in gives; when they don't, it fails and the materials aren't touched.
   * With apply false it only checks (what the task does in the first moment) and doesn't touch the inventory.
   */
  private craftGrid(bot: MockBot, p: Json, apply = true): Outcome {
    const cells = (p.grid as (Json | null)[]).flatMap((cell, g) => (cell === null ? [] : [{ cell, row: Math.floor(g / 3), column: g % 3 }]))
    const rounds = clamped(p.rounds, 1, 64, 1)
    const nothing = { crafted: 0, freeSlots: freeSlots(bot) }
    // An ingredient takes as many as the cells it occupies; of a tool one is enough, and it isn't consumed
    const ingredients = [...Map.groupBy(cells, ({ cell }) => JSON.stringify(cell)).values()].map((group): MockIngredient => {
      const { ore, id, meta } = group[0].cell as Partial<MockIngredient>
      if (typeof ore !== 'string') return { count: group.length, id, meta }
      return ore.startsWith('craftingTool') ? { count: 1, ore, tool: true } : { count: group.length, ore }
    })
    const lacking = this.lacking(bot, ingredients, rounds, nothing, ({ id, meta, ore }, count) => ({ count, ...(ore !== undefined ? { ore } : { id, ...(meta !== undefined ? { meta } : {}) }) }))
    if (lacking) return lacking
    // Whether it fits into 2×2: no more than two rows and two columns are occupied
    const pocket = [cells.map((c) => c.row), cells.map((c) => c.column)].every((lines) => Math.max(...lines) - Math.min(...lines) <= 1)
    if (!pocket && !this.tableFor(bot, p)) return failed('invalid', NO_TABLE, nothing)
    // What "the game" gives: the crafting recipes of the item in gives, which only count when the amounts of the
    // ingredients match
    const gives = p.gives as Json | undefined
    const entry = gives ? this.recipeEntry(gives.id, numberOr(gives.meta, 0)) : undefined
    const same = (a: MockIngredient, b: MockIngredient): boolean => (a.tool ? 1 : a.count) === b.count && (a.ore !== undefined ? b.ore === a.ore : b.id === a.id && (a.meta === undefined || b.meta === a.meta))
    const recipe = entry?.crafting?.find((r) => !r.unreadable && r.ingredients.length === ingredients.length && r.ingredients.every((ing) => ingredients.some((given) => same(ing, given))))
    if (!entry || !recipe) return failed('invalid', `laid out like this the crafting grid gives ${gives ? `something else than ${String(gives.id)}/${String(gives.meta ?? 0)}` : 'nothing; expected a product'}`, nothing)
    if (!apply) return { result: { ...nothing, item: kindOf(entry) } }
    return this.make(bot, entry, ingredients, recipe.gives * rounds, rounds)
  }

  // ── Machines the body doesn't know, and GUIs in general ──

  /**
   * The machine works by itself: whenever the slots that accept things have a recipe's ingredients (and fuel for
   * those that need it), it goes on until it can't. Returns the number of rounds.
   */
  private runDevice(d: MockDevice): number {
    const ins = d.slots.filter((x) => x.kind === 'in')
    const have = (want: Kind): number => total(itemsIn(ins).filter(sameKind(want)))
    const take = (want: Kind, count: number): void => {
      takeItems(itemsIn(ins), sameKind(want), count)
      clearEmpty(ins)
    }
    let rounds = 0
    for (;;) {
      const recipe = d.recipes.find((r) => r.inputs.every((i) => have(i) >= i.count) && (!r.fuel || (d.burning ?? 0) > 0 || have(r.fuel) >= 1))
      if (!recipe || rounds >= 256) return rounds
      // One piece of fuel burns for 8 rounds
      if (recipe.fuel) {
        if ((d.burning ?? 0) <= 0) {
          take(recipe.fuel, 1)
          d.burning = 8
        }
        d.burning = (d.burning ?? 0) - 1
      }
      for (const i of recipe.inputs) take(i, i.count)
      for (const o of recipe.outputs) {
        const out = d.slots.find((x) => x.kind === 'out' && (!x.item || sameKind(o)(x.item)))
        if (!out) return rounds
        putInSlot(out, o)
      }
      rounds++
    }
  }

  /**
   * Its GUI for storing and retrieving: retrieving takes only from its output slots by default and from the others
   * with fromInputs, and storing puts things into the slots that accept them, after which it works.
   */
  private deviceStore(d: MockDevice, storing: boolean, fromInputs: boolean): Store {
    return {
      items: itemsIn(d.slots.filter((x) => x.kind === (fromInputs ? 'in' : 'out'))),
      put: (item) => putInSlots(d.slots, item),
      settle: () => (storing ? void this.runDevice(d) : clearEmpty(d.slots)),
    }
  }

  /**
   * process on a machine the body doesn't know: click the ingredients in → wait until nothing changes inside any more
   * → fetch what is in the output slots.
   * With apply false it only looks at whether it starts (without touching anything). Nothing changing for 10 seconds
   * means that it didn't start: the ingredients are taken back and it fails with invalid.
   */
  private processOnDevice(bot: MockBot, p: Json, d: MockDevice, apply: boolean): Outcome {
    // tried on a copy
    const trial = apply ? d : { ...d, slots: structuredClone(d.slots) }
    const pack = apply ? bot : { ...bot, inventory: structuredClone(bot.inventory) }
    const wanted = listOf(p.inputs)
    const put = store(pack, this.deviceStore(trial, true, false), wanted).moved
    const rounds = put > 0 ? this.runDevice(trial) : 0
    // Leaving after loading: the body can't tell whether such a machine has started, so putting things in is enough;
    // the products stay in its output slot
    if (p.collect !== true && put > 0) {
      return { result: { put, left: true, note: 'the things are in and the task ended without waiting; whether this machine started cannot be read. What it makes stays in it until it is taken out', freeSlots: freeSlots(pack) } }
    }
    if (rounds === 0) {
      // What was put in is taken back as it was
      if (apply) {
        retrieve(bot, this.deviceStore(d, false, true), wanted)
        clearEmpty(d.slots)
      }
      const message = put > 0 ? 'the machine did not start: nothing inside it changed in 10 seconds. It may need fuel, power, or something these inputs do not include. The inputs are back in the inventory.' : 'the machine took none of the inputs'
      return failed('invalid', message, { put, outputs: [], freeSlots: freeSlots(bot) }, { ...posOf(d), name: d.name })
    }
    const outputs: MockStack[] = []
    for (const x of trial.slots) {
      if (x.kind !== 'out' || !x.item) continue
      outputs.push({ ...x.item })
      putInInventory(pack, x.item)
      delete x.item
    }
    return { result: { put, outputs, freeSlots: freeSlots(pack) } }
  }

  private screenOpen(bot: MockBot, p: Json): Json {
    const show = (screen: Screen): Json => {
      this.screens.set(bot.name, screen)
      return this.screenLook(bot)
    }
    const opener = p.item as (Kind & Json) | undefined
    if (opener) {
      if (!bot.inventory.some(matches(opener))) throw new RpcError('no_material', 'the bot carries no such item')
      // Quest book: its GUI is drawn only in the client, and the real body says so truthfully
      if (opener.id === MOCK_CLIENT_ONLY.item.id) {
        return { open: false, clientOnly: { screen: MOCK_CLIENT_ONLY.screen, instead: MOCK_CLIENT_ONLY.instead, text: `${MOCK_CLIENT_ONLY.screen} is a screen drawn only by a game client` } }
      }
      const inside = this.bags.get(opener.id)
      // An item whose right-click opens no GUI: open is false
      return inside ? show({ title: opener.id, slots: slotsWith(inside, 27) }) : { open: false }
    }
    const at = { x: Number(p.x), y: Number(p.y), z: Number(p.z) }
    if (!within(at, blockOf(bot.pos), 5)) throw new RpcError('out_of_reach', `the block at ${cellKey(at)} is too far to reach`)
    // Clicking the side of a machine with a cover while sneaking: the cover's own GUI opens (its few slots)
    if (typeof p.side === 'string' && p.sneak === true) {
      const cover = this.coverAt(at, p.side)
      return cover ? show({ title: cover.name, slots: slotsWith((cover.items ??= []), cover.slots!) }) : { open: false }
    }
    // A GregTech machine with controls: its own GUI, with the input slots, an output slot and what there is besides
    // slots
    const machine = findAt(this.machines, at)
    if (machine?.controls) return show({ title: machine.name, slots: [...slotsWith(machine.inputs ?? [], machine.inputSlots), { kind: 'out' }], machine })
    const device = findAt(this.devices, at)
    return device ? show({ title: device.name, slots: device.slots, device }) : { open: false }
  }

  private screenLook(bot: MockBot): Json {
    const open = this.screens.get(bot.name)
    if (!open) return { open: false }
    const own = [...bot.inventory].sort((a, b) => a.slot - b.slot)
    return {
      open: true,
      screen: open.title,
      slotCount: open.slots.length + 36,
      slots: [
        ...open.slots.map((x, slot) => ({ slot, ...(x.item ? { item: { ...x.item } } : {}), ...(x.kind === 'out' ? { takesNothing: true } : {}), ...(x.kind === 'ghost' ? { ghost: true } : {}) })),
        // The slots of its own inventory come after them; empty ones aren't listed
        ...own.map((i) => ({ slot: open.slots.length + i.slot, own: true, item: stackOf(i) })),
      ],
      ...(open.cursor ? { cursor: { ...open.cursor } } : {}),
      ...(open.machine ? { controls: this.controlsOf(open.machine, open.panels) } : {}),
    }
  }

  /**
   * What a machine's GUI has besides slots: its own controls, a fluid slot per tank, a tab per cover that holds
   * items.
   */
  private controlsOf(machine: MockMachine, panels?: Map<string, number>): Json[] {
    const main = machine.controls?.[0]?.panel ?? machine.name
    return [
      ...(machine.controls ?? []).map((c) => ({ panel: c.panel, key: c.key, kind: c.kind, ...(c.value !== undefined ? { value: c.value } : {}), ...(c.options ? { options: c.options } : {}), ...(c.readOnly ? { readOnly: true } : {}) })),
      ...(machine.covers ?? []).filter((cv) => cv.slots !== undefined).map((cv) => ({ panel: main, key: `cover_panel_${cv.side}`, kind: 'panel', open: panels?.has(`cover_panel_${cv.side}`) === true })),
      ...(machine.tanks ?? []).map((t, n) => ({ panel: main, key: `auto_sync:tank:${n}`, kind: 'fluid', ...((t.amount ?? 0) > 0 ? { fluid: t.fluid, name: t.name, amount: t.amount } : { amount: 0 }), capacity: t.capacity, fills: false, drains: true })),
    ]
  }

  /**
   * Finds a control of the open GUI by name: in full (fluidAutoOutput:0) or only the part before the colon (when it is
   * unique); panel is needed only when the name isn't unique. own: the machine's record of it, when it has one.
   */
  private findControl(bot: MockBot, p: Json): { open: Screen; machine: MockMachine; control: Json; own: MockControl | undefined } {
    const open = this.screens.get(bot.name)
    if (!open) throw badRequest('no screen is open; open one first')
    const { machine } = open
    if (!machine) throw badRequest('this screen has no controls of that kind (only its slots can be clicked)')
    const key = String(p.key ?? '')
    const panel = typeof p.panel === 'string' ? p.panel : undefined
    const found = this.controlsOf(machine, open.panels).filter((c) => (panel === undefined || c.panel === panel) && (c.key === key || /^(.*):/s.exec(String(c.key))?.[1] === key))
    if (found.length === 0) throw badRequest(`the screen has no control "${key}"${panel !== undefined ? ` in panel "${panel}"` : ''}; screen.look lists them`)
    if (found.length > 1) throw badRequest(`more than one control is called "${key}": give its full key and its panel`)
    const [control] = found
    return { open, machine, control, own: machine.controls?.find((c) => c.key === control.key && c.panel === control.panel) }
  }

  /**
   * Presses it once: a switch flips, a tab opens or closes, a button does its thing. Refuses in the real body's
   * words.
   */
  private screenPress(bot: MockBot, p: Json): Json {
    const { open, machine, control, own } = this.findControl(bot, p)
    const key = String(control.key)
    if (control.kind === 'panel') {
      // A cover's tab: once open, its slots come after the machine's own; pressing it again closes it
      const cover = machine.covers!.find((cv) => `cover_panel_${cv.side}` === key)!
      const panels = (open.panels ??= new Map())
      const at = panels.get(key)
      if (at !== undefined) {
        open.slots = open.slots.filter((_, n) => n < at || n >= at + cover.slots!)
        panels.delete(key)
      } else {
        panels.set(key, open.slots.length)
        open.slots = [...open.slots, ...slotsWith((cover.items ??= []), cover.slots!)]
      }
    } else if (control.kind === 'fluid') {
      throw new RpcError('invalid', 'the screen did not take that: nothing on the cursor holds or takes a fluid')
    } else if (control.kind === 'button') {
      ;(machine.pressed ??= []).push(key)
    } else if (control.kind === 'switch' && own) {
      refuseReadOnly(own, p)
      own.value = own.value !== true
    } else {
      throw badRequest(`"${String(p.key)}" is not something a click works; set its value instead`)
    }
    return this.screenLook(bot)
  }

  /** Sets a value: a switch, a number, a text, an option. */
  private screenSet(bot: MockBot, p: Json): Json {
    const { own } = this.findControl(bot, p)
    const value = p.value
    if (typeof value !== 'boolean' && typeof value !== 'number' && typeof value !== 'string') throw badRequest('value must be true/false, a number or a text')
    if (!own || own.kind === 'button' || own.kind === 'value') throw badRequest(`"${String(p.key)}" is not a value that can be set; press it, or look at what kind it is`)
    refuseReadOnly(own, p)
    if (own.kind === 'choice') {
      const options = own.options ?? []
      const pick = options.find((o) => o.toLowerCase() === String(value).toLowerCase())
      if (pick === undefined) throw badRequest(`"${String(p.key)}" is one of: [${options.join(', ')}]`)
      own.value = pick
    } else if (own.kind === 'switch') {
      own.value = typeof value === 'string' ? value === 'true' : Boolean(value)
    } else {
      own.value = own.kind === 'number' ? Number(value) : String(value)
    }
    return this.screenLook(bot)
  }

  /**
   * Clicks a slot, as in the game's own GUIs: Shift-click moves the whole stack to the other side; left-click picks
   * up or puts down a whole stack, right-click takes half or puts down one.
   */
  private screenClick(bot: MockBot, p: Json): Json {
    const open = this.screens.get(bot.name)
    if (!open) throw new RpcError('invalid', 'no screen is open')
    const slot = Number(p.slot)
    const right = p.button === 1
    const theirs = open.slots[slot]
    const mine = theirs ? undefined : bot.inventory.find((i) => i.slot === slot - open.slots.length)
    const there = theirs?.item ?? mine
    if (theirs?.kind === 'ghost') {
      // It only displays
    } else if (p.shift === true) {
      if (theirs?.item) {
        putInInventory(bot, theirs.item)
        delete theirs.item
      } else if (mine && putInSlots(open.slots, mine)) {
        // Going into the GUI, "where it belongs": the slots that accept things
        mine.count = 0
      }
    } else if (!open.cursor && there) {
      open.cursor = stackOf(there, right ? Math.ceil(there.count / 2) : there.count)
      there.count -= open.cursor.count
    } else if (open.cursor && (!theirs || (theirs.kind === 'in' && (!theirs.item || sameKind(theirs.item)(open.cursor))))) {
      const n = right ? 1 : open.cursor.count
      if (theirs) putInSlot(theirs, open.cursor, n)
      else putInInventory(bot, open.cursor, n)
      open.cursor.count -= n
      if (open.cursor.count <= 0) delete open.cursor
    }
    dropEmpty(bot)
    if (theirs) clearEmpty([theirs])
    if (open.device) this.runDevice(open.device)
    return this.screenLook(bot)
  }

  // ── Machines ──

  /**
   * What the process task does first: walk to the machine, put the ingredients in, see whether it starts.
   * It starts when it has power, isn't switched off and isn't busy, and what was put in matches one of its recipes
   * (of a sufficient tier, without fluids; circuits and molds that aren't consumed have to be there too).
   * When it doesn't start, the ingredients are taken back and it fails with invalid, with the machine's state in
   * detail (in the real mod's words).
   */
  private processPlan(bot: MockBot, p: Json): ProcessPlan | Failure {
    const [at] = positions(p.machine)
    const machine = findAt(this.machines, at)
    const refused = (put: number, message: string, detail: Json): Failure => failed('invalid', message, { put, outputs: [], freeSlots: freeSlots(bot) }, detail)
    if (!machine) return refused(0, 'that is not a processing machine', { ...posOf(at) })
    // How many of each ingredient can really be put in: limited to what is carried
    const given = listOf(p.inputs).map((want) => ({ id: String(want.id), meta: numberOr(want.meta, undefined), count: Math.min(Number(want.count), total(bot.inventory.filter(matches(want)))) }))
    const putIn = (kind: Json | Kind): number => total(given.filter((g) => matches(g)(kind as Kind)))
    // The input slots are occupied by something else (molds the owner left there) and what is to be put in doesn't
    // fit: nothing can be put in
    const inside = machine.inputs ?? []
    const fresh = given.filter((g) => g.count > 0 && !inside.some(matches(g))).length
    const put = inside.length + fresh > machine.inputSlots ? 0 : total(given)
    if (put <= 0) return refused(0, 'the machine took none of the inputs: they are not in the inventory, or its input slots are occupied', describeMachine(machine))
    const runs = machine.storedEU > 0 && machine.switchedOff !== true && machine.ventBlocked !== true && machine.active !== true
    // A programmed circuit needn't be carried: the circuit parameter sets it directly, like a player clicking the
    // circuit slot in the machine's GUI (and it is changed back when done)
    const has = (need: Json): number => {
      if (need.id === 'gregtech:gt.integrated_circuit' && typeof p.circuit === 'number' && need.meta === p.circuit) return 1
      // A mold that is already in the machine needn't be put in again
      return putIn(need) + (need.notConsumed === true ? total(inside.filter((i) => i.id === need.id && i.meta === need.meta)) : 0)
    }
    const recipe = this.recipeBook
      .flatMap((e) => e.machines ?? [])
      .find(
        (r) =>
          r.machine === machine.recipes &&
          TIERS.indexOf(String(r.tier)) <= TIERS.indexOf(machine.tier) &&
          listOf(r.fluidInputs).length === 0 &&
          listOf(r.inputs).every((need) => has(need) >= Math.max(1, Number(need.count))),
      )
    if (!runs || !recipe) {
      return refused(put, 'the machine did not start: it may lack power, a programmed circuit or a fluid, or these inputs are not a recipe it runs. The inputs are back in the inventory.', describeMachine(machine))
    }
    const consumed = listOf(recipe.inputs).filter((need) => need.notConsumed !== true)
    const rounds = Math.min(...consumed.map((need) => Math.floor(has(need) / Number(need.count))))
    return { machine, recipe, rounds, given }
  }

  /**
   * When the process task is done: the ingredients are used up and the products go into the inventory; circuits and
   * molds that weren't consumed and leftover ingredients are "taken back" too and count in outputs.
   */
  private process(bot: MockBot, p: Json): Outcome {
    const plan = this.processPlan(bot, p)
    if ('error' in plan) return plan
    const { rounds } = plan
    const put = total(plan.given)
    // What the machine recorded itself: how many rounds it finished and what it made in all (which the real body
    // reads by watching the machine run)
    const made = listOf(plan.recipe.outputs).map((out) => recipeItem(out, Number(out.count) * rounds))
    const inputs = listOf(plan.recipe.inputs).map((need) => {
      const loaded = plan.given.find((g) => matches(g)(need as Kind & Json))?.count ?? 0
      const used = need.notConsumed === true ? 0 : Number(need.count) * rounds
      return { loaded, used, left: recipeItem(need, loaded - used) }
    })
    // Loaded although it was busy with something else: the result says with what
    const busy = p.override === true ? this.busyWith(bot, plan.machine) : []
    const found = busy.length > 0 ? { busy } : {}
    if (p.collect !== true) {
      const left = this.processAndLeave(bot, p, plan, put, made, inputs)
      // The batch keeps the machine for the bot until its products are out
      this.hold(posOf(plan.machine), { bot: bot.name, how: 'batch' })
      return { result: { ...left, ...found } }
    }
    if (plan.machine.powerfailAfterRounds !== undefined && plan.machine.powerfailAfterRounds < rounds) {
      const doneRounds = Math.max(0, plan.machine.powerfailAfterRounds)
      const partialMade = listOf(plan.recipe.outputs).map((out) => recipeItem(out, Number(out.count) * doneRounds)).filter((i) => i.count > 0)
      const returnedInputs: MockStack[] = []
      const inputsNotReturned: MockStack[] = []
      for (const need of listOf(plan.recipe.inputs)) {
        const loaded = plan.given.find((g) => matches(g)(need as Kind & Json))?.count ?? 0
        const used = need.notConsumed === true ? 0 : Number(need.count) * doneRounds
        // Multiblocks void the in-flight round; single-blocks hold one round stalled inside
        const inFlight = need.notConsumed === true ? 0 : Number(need.count)
        const back = Math.max(0, loaded - used - inFlight)
        spend(bot, sameKind(recipeItem(need, 1)), loaded - back)
        if (back > 0) returnedInputs.push(recipeItem(need, back))
        if (loaded - back > 0) inputsNotReturned.push(recipeItem(need, loaded - back))
      }
      for (const item of partialMade) putInInventory(bot, item)
      plan.machine.powerfail = true
      plan.machine.storedEU = 0
      const multi = plan.machine.more?.kind === 'multiblock'
      if (multi) {
        plan.machine.switchedOff = true
        plan.machine.shutdownReason = 'Shut down due to power loss.'
      }
      return failed(
        'invalid',
        multi
          ? 'the machine shut itself down before the batch finished: Shut down due to power loss. Completed outputs and remaining inputs were collected.'
          : 'the machine stalled mid-recipe: stalled due to insufficient power. Completed outputs and remaining inputs were collected; the round in progress remains stalled in the machine.',
        {
          put,
          outputs: [...partialMade, ...returnedInputs],
          outputsBasis: 'positiveInventoryDeltaSinceLoad',
          collected: partialMade,
          returnedInputs,
          ...(inputsNotReturned.length > 0 ? { inputsNotReturned } : {}),
          ...(doneRounds > 0 && partialMade.length > 0 ? { rounds: doneRounds, made: partialMade } : {}),
          freeSlots: freeSlots(bot),
          ...found,
        },
        describeMachine(plan.machine),
      )
    }
    for (const item of made) putInInventory(bot, item)
    for (const { left, used } of inputs) spend(bot, sameKind(left), used)
    // What was put in and not used is taken back unchanged when done
    const outputs = [...made, ...inputs.map((i) => i.left).filter((i) => i.count > 0)]
    return { result: { put, outputs, freeSlots: freeSlots(bot), ...(rounds > 0 && made.length > 0 ? { rounds, made } : {}), ...found } }
  }

  /**
   * process without collect: once the ingredients are in, the circuit is set and the machine has started, the task ends.
   * The products and what isn't consumed (molds, leftover ingredients) stay in the machine, and the circuit isn't
   * changed back.
   * machine in the result is the state at the moment it started (1 second into the first round); no time passes for
   * the machines here, so it is done whenever someone comes to fetch it.
   */
  private processAndLeave(bot: MockBot, p: Json, { machine: m, recipe }: ProcessPlan, put: number, made: MockStack[], inputs: { loaded: number; left: MockStack }[]): Json {
    for (const item of made) addTo((m.outputs ??= []), item)
    for (const { loaded, left } of inputs) {
      // Everything put in has left the inventory; what wasn't used stays in the input slots
      spend(bot, sameKind(left), loaded)
      if (left.count > 0) addTo((m.inputs ??= []), left)
    }
    const was = m.circuit ?? 0
    const now = numberOr(p.circuit, undefined)
    if (now !== undefined) m.circuit = now
    const ticks = Math.round(Number(recipe.seconds ?? 0) * 20)
    return {
      put,
      left: true,
      note: 'the machine has started and the task ended without waiting for it. What it makes stays in it until it is taken out (withdraw with the machine as the container); what was put in and is not used up, such as a mould, stays in it too',
      machine: { ...describeMachine(m), active: true, ...(ticks > 0 ? { progress: Math.min(20, ticks), maxProgress: ticks } : {}) },
      ...(now !== undefined ? { circuit: { now, was } } : {}),
      freeSlots: freeSlots(bot),
    }
  }

  // ── Blueprints ──

  /**
   * The parameters shared by blueprint.check and the blueprint task: which blueprint, where it goes, which part to
   * handle, which blocks matter, what may be dug.
   */
  private blueprintPlan(p: Json): BlueprintPlan {
    const blueprint = this.blueprintFile(p.name)
    const { size } = blueprint
    const origin = position(p)
    const far = { x: origin.x + size.x - 1, y: origin.y + size.y - 1, z: origin.z + size.z - 1 }
    const range = (a: string, b: string, lo: number, hi: number): [number, number] => {
      if (p[a] === undefined && p[b] === undefined) return [lo, hi]
      if (p[a] === undefined || p[b] === undefined) throw badRequest(`${a} and ${b} go together`)
      const [least, most] = span(p, a, b)
      return [Math.max(lo, least), Math.min(hi, most)]
    }
    const [x1, x2] = range('x1', 'x2', origin.x, far.x)
    const [y1, y2] = range('y1', 'y2', Math.max(0, origin.y), Math.min(255, far.y))
    const [z1, z2] = range('z1', 'z2', origin.z, far.z)
    if (x1 > x2 || y1 > y2 || z1 > z2) {
      throw badRequest(`the given range does not touch the blueprint, which set down there spans x ${origin.x}..${far.x}, y ${origin.y}..${far.y}, z ${origin.z}..${far.z}`)
    }
    const ids = (key: string): Set<string> | undefined => {
      if (p[key] === undefined) return undefined
      if (!Array.isArray(p[key])) throw badRequest(`${key} must be a list of block ids`)
      return new Set(p[key].map(String))
    }
    return { blueprint, origin, from: { x: x1, y: y1, z: z1 }, to: { x: x2, y: y2, z: z2 }, only: ids('only'), clear: ids('clear') ?? new Set(), skip: ids('skip') ?? new Set() }
  }

  /** The cells of the world the blueprint cares about, layer by layer. */
  private *planCells(plan: BlueprintPlan): Generator<PlanCell> {
    const { blueprint: b, origin, from, to, only, skip } = plan
    for (let y = from.y; y <= to.y; y++) {
      for (let x = from.x; x <= to.x; x++) {
        for (let z = from.z; z <= to.z; z++) {
          const want = b.cells[x - origin.x + ((y - origin.y) * b.size.z + (z - origin.z)) * b.size.x]
          const kind = b.kinds[want]
          if (want === 0 ? only : (only && !only.has(kind.id)) || skip.has(kind.id)) continue
          const at = { x, y, z }
          const block = this.blockAt(at)
          const free = block.air === true
          const is = block.loaded === false ? 'unloaded'
            : want === 0 ? (free ? 'empty' : 'extra')
            : sameKind(kind)(block as Json & Kind) ? 'done'
            : !free ? 'blocked'
            : kind.byHand === undefined ? 'toPlace' : 'byHand'
          yield { at, want, kind, block, is, goes: (is === 'extra' || is === 'blocked') && mayRemove(plan, block) }
        }
      }
    }
  }

  /**
   * Compares the fake world with the blueprint cell by cell, with a result in the shape of the real mod's
   * blueprint.check.
   */
  private surveyBlueprint(plan: BlueprintPlan, bot: MockBot | undefined, layers: boolean): Json {
    const cells = [...this.planCells(plan)]
    const count = (some: PlanCell[], is: PlanCell['is']): number => some.filter((c) => c.is === is).length
    const planned = (some: PlanCell[]): number => some.filter((c) => c.want !== 0).length
    // [y, blocks of the blueprint, done, toPlace, blocked, extra]
    const perLayer = [...Map.groupBy(cells, (c) => c.at.y)]
      .map(([y, row]) => [y, planned(row), count(row, 'done'), count(row, 'toPlace'), count(row, 'blocked'), count(row, 'extra')])
      .filter((row) => row[1] > 0 || row[5] > 0)
    const listed = (some: PlanCell[]) => kindsOf(plan, some).sort((a, b) => b.count - a.count).slice(0, BLUEPRINT_LIST_LIMIT)
    /** What is in the way, by the kind of block. */
    const tallies = (is: PlanCell['is']): Json[] =>
      [...Map.groupBy(cells.filter((c) => c.is === is), (c) => String(c.block.id))]
        .sort(([, a], [, b]) => b.length - a.length)
        .slice(0, BLUEPRINT_LIST_LIMIT)
        .map(([id, same]) => {
          const holdsData = same.filter((c) => c.block.tileEntity === true).length
          return { id, name: String(same[0].block.name), count: same.length, removable: same.filter((c) => c.goes).length, ...(holdsData > 0 ? { holdsData } : {}), ...(NATURAL_BLOCKS.has(id) ? { natural: true } : {}) }
        })
    // Once what is in the way is dug, its cell has to be placed too
    const need = listed(cells.filter((c) => c.is === 'toPlace' || (c.is === 'blocked' && c.goes && c.kind.byHand === undefined)))
    const [unloaded, blockedBy, extraBlocks] = [count(cells, 'unloaded'), tallies('blocked'), tallies('extra')]
    const byHandBlocks = listed(cells.filter((c) => c.is === 'byHand')).map(({ byHand: why, ...k }) => ({ ...k, why }))
    return {
      name: plan.blueprint.name,
      origin: plan.origin,
      box: { x1: plan.from.x, y1: plan.from.y, z1: plan.from.z, x2: plan.to.x, y2: plan.to.y, z2: plan.to.z },
      cells: planned(cells),
      ...Object.fromEntries((['done', 'toPlace', 'byHand', 'blocked', 'extra'] as const).map((is) => [is, count(cells, is)])),
      willRemove: cells.filter((c) => c.goes).length,
      // left out when 0
      ...(unloaded > 0 ? { unloaded } : {}),
      // have only when a bot is given
      materials: need.map((k) => ({ ...kindOf(k), need: k.count, ...(bot ? { have: total(bot.inventory.filter(sameKind(k))) } : {}) })),
      ...(byHandBlocks.length > 0 ? { byHandBlocks } : {}),
      ...(blockedBy.length > 0 ? { blockedBy } : {}),
      ...(extraBlocks.length > 0 ? { extraBlocks } : {}),
      ...(layers ? { layers: perLayer } : {}),
    }
  }

  /**
   * When the blueprint task is done: first dig what is in the way and may be dug, then place blocks, with materials
   * from the inventory and, when those run out, from the supply containers.
   * A kind that can't be had anywhere is skipped, and at the end it fails with no_material, with detail.missing
   * listing how many of each are missing.
   * now in the result comes from comparing once more afterwards. (Out of reach, no tool and a full inventory aren't
   * simulated here.)
   */
  private buildBlueprint(bot: MockBot, p: Json): Outcome {
    const plan = this.blueprintPlan(p)
    const supply = positions(p.supply).flatMap((at) => findAt(this.containers, at) ?? [])
    let removed = 0
    for (const { at, goes } of this.planCells(plan)) {
      if (!goes) continue
      this.changedBlocks.set(cellKey(at), null)
      removed++
    }
    const wanted = [...this.planCells(plan)].filter((c) => c.is === 'toPlace')
    const starved = wanted.filter(({ at, kind }) => {
      const had = [bot.inventory, ...supply.map((box) => box.items)].some((items) => takeItems(items, sameKind(kind), 1).length > 0)
      if (had) this.changedBlocks.set(cellKey(at), kindOf(kind))
      return !had
    })
    dropEmpty(bot)
    for (const box of supply) box.items = box.items.filter((i) => i.count > 0)

    const survey = this.surveyBlueprint(plan, bot, false)
    const lists = Object.entries(pick(['materials', 'byHandBlocks', 'blockedBy', 'extraBlocks'])(survey)).map(([key, list]) => [key, listOf(list).slice(0, BLUEPRINT_SUMMARY_LIMIT)])
    const result = {
      removed,
      placed: wanted.length - starved.length,
      freeSlots: freeSlots(bot),
      now: pick(['cells', 'done', 'toPlace', 'byHand', 'blocked', 'extra', 'unloaded'])(survey),
      ...Object.fromEntries(lists),
    }
    const missing = kindsOf(plan, starved).map((k) => ({ ...kindOf(k), count: k.count }))
    if (missing.length === 0) return { result }
    return failed('no_material', `${total(missing)} blocks were left unplaced for want of material${supply.length === 0 ? '; no supply container was given' : ''}`, result, { missing })
  }
}

/** Task results in the real mod's shape, from what the task was given. */
const SAMPLE_RESULTS: Record<string, (p: Json) => Json> = {
  flatten: (p) => ({
    removed: 37,
    placed: 4,
    skipped: { 'hole deeper than maxFillDepth (columns)': 1 },
    skippedExamples: [{ x: Number(p.x1 ?? 0) + 1, y: Number(p.y ?? 64) - 4, z: Number(p.z1 ?? 0) + 1, reason: 'hole deeper than maxFillDepth (columns)' }],
    freeSlots: 20,
    level: Number(p.y ?? 64),
  }),
  clear: (p) => ({ removed: 120, placed: 0, freeSlots: 12, clearedDownTo: Math.min(Number(p.y1 ?? 0), Number(p.y2 ?? 0)) }),
  // From which item the blocks were placed (the real body goes by the stack in hand while placing)
  fill: (p) => ({ removed: 0, placed: 64, ...(typeof p.item === 'string' ? { placedItems: [{ id: p.item, meta: numberOr(p.meta, 0), count: 64 }] } : {}), freeSlots: 30 }),
  place: (p) => {
    const blocks = listOf(p.blocks)
    const placedItems = [...Map.groupBy(blocks, (b) => `${String(b.item)}/${numberOr(b.meta, 0)}`).values()].map((same) => ({ id: String(same[0].item), meta: numberOr(same[0].meta, 0), count: same.length }))
    return { removed: 0, placed: blocks.length, ...(blocks.length > 0 ? { placedItems } : {}), freeSlots: 30 }
  },
  dig: (p) => ({ removed: listOf(p.blocks).length, placed: 0, freeSlots: 28 }),
  deposit: () => ({ moved: 64, freeSlots: 30 }),
  haul: () => ({ moved: 64, trips: 1 }),
  collect: () => ({ pickedUpStacks: 2 }),
  give: (p) => ({ dropped: listOf(p.items).reduce((n, i) => n + numberOr(i.count, 1), 0) }),
  goto: (p) => ({ block: { x: Number(p.x ?? 0), y: Number(p.y ?? 64), z: Number(p.z ?? 0) } }),
  home: () => ({ dim: 0, block: { x: 0, y: 64, z: 0 } }),
  attack: (p) => ({ killed: listOf(p.entities).map(() => 'Zombie'), health: 20 }),
  // In the fake world pressing keys doesn't move it: it stands in place for the full time (the real body moves by the
  // world and what it wears here)
  hold: (p) => {
    const here = { x: 10.5, y: 64, z: -3.5 }
    return { held: Number(p.ticks ?? 0), stopped: 'ticks', from: here, pos: here, block: { x: 10, y: 64, z: -4 }, onGround: true, aboveGround: 0, motion: { x: 0, y: 0, z: 0 }, lowest: 64, highest: 64, track: [{ ...here, t: 0, above: 0 }] }
  },
}

/** A task result in the real mod's shape, for automatic completion and a manual done. */
export const sampleResult = ({ type, params }: MockTask): Json => SAMPLE_RESULTS[type]?.(params) ?? {}

/** Returned in a handler of on(), it means that this request gets no answer (for testing timeouts). */
export const NO_REPLY = Symbol('no-reply')

// ── Machines ──

/** What a machine looks like in world.machines, which is also the detail when a process task fails. */
const describeMachine = (m: MockMachine): Json => ({
  ...pick(['x', 'y', 'z', 'name', 'recipes', 'tier', 'inputSlots'])(m),
  active: m.active === true,
  ...pick(['storedEU', 'inputVoltage'])(m),
  ...(m.powerfail ? { powerfail: true } : {}),
  ...(m.ventBlocked ? { ventBlocked: true, ...(m.ventSide ? { ventSide: m.ventSide } : {}) } : {}),
  ...(m.switchedOff ? { switchedOff: true, ...(m.shutdownReason ? { shutdownReason: m.shutdownReason } : {}) } : {}),
  ...(m.id !== undefined ? { id: m.id, meta: m.meta ?? 0 } : {}),
  ...pick(['recipeKey'])(m),
  ...m.more,
  ...attachments(m),
})

// ── Quest book ──

/**
 * The quest book that comes with the mock bridge: two chapters with six quests, with each type of task occurring
 * once.
 * In the progress that comes with it Steve has completed the first two (and hasn't claimed the reward of the second),
 * so what he can do now is 43, 4a and the UUID quest, while 47 is still locked.
 */
export function defaultQuestBook(): MockQuest[] {
  const STONE_AGE = 'Tier 0 - Stone Age'
  const STEAM = 'Tier 0.5 - Steam'
  const quest = (id: string, line: string, name: string, description: string, requires: string[], tasks: Json[], rewards: Json[]): MockQuest => ({ id, name, line, description, requires, tasks, rewards })
  const coins = (count: number): Json => ({ type: 'item', items: [{ id: GT_ITEM, meta: 32000, count, name: 'Copper Coin' }] })
  return [
    quest(
      '1', STONE_AGE, 'The Beginning', 'Welcome to GregTech: New Horizons! Punch a tree to get some wood.', [],
      [{ type: 'retrieval', consumed: false, items: [{ id: 'minecraft:log', count: 4, name: 'Oak Wood', ore: 'logWood' }] }],
      [{ type: 'item', items: [{ id: 'minecraft:apple', meta: 0, count: 4, name: 'Apple' }] }],
    ),
    quest(
      '2', STONE_AGE, 'Tools of the Trade', 'Vanilla tools do not work here. Build a Tinkers Construct pickaxe.', ['1'],
      [{ type: 'crafting', items: [{ id: 'TConstruct:pickaxe', count: 1, name: 'Pickaxe' }] }],
      [{ type: 'choice', items: [{ id: 'minecraft:bread', meta: 0, count: 8, name: 'Bread' }, { id: 'minecraft:torch', meta: 0, count: 16, name: 'Torch' }] }],
    ),
    quest(
      '43', STEAM, 'Wired, Weird?!', 'Cables carry electricity. Make some tin cables to get started with LV.', ['2'],
      [{ type: 'retrieval', consumed: true, items: [{ id: 'gregtech:gt.blockmachines', meta: 1246, count: 4, name: '1x Tin Cable' }] }],
      [coins(5)],
    ),
    quest(
      '47', STEAM, 'Basic Crafting: Motors', 'Motors are little devices that turn electricity into motion. You will need a lot of them.', ['43'],
      [
        { type: 'crafting', items: [{ id: GT_ITEM, meta: 32600, count: 2, name: 'Electric Motor (LV)' }] },
        { type: 'optional_retrieval', consumed: false, items: [{ id: GT_ITEM, meta: 23032, count: 2, name: 'Magnetic Iron Rod' }] },
      ],
      [coins(15)],
    ),
    quest(
      '4a', STEAM, 'Take to the Skies', 'A Copter Pack lets you hover around your base. Build one and show it to me.', [],
      [{ type: 'retrieval', consumed: false, items: [{ id: 'adventurebackpack:copterPack', meta: 0, count: 1, name: 'Copter Pack' }] }],
      [coins(10)],
    ),
    quest(
      'a81f1f2c-3d7e-4a4c-9a55-1f2e3d4c5b6a', STONE_AGE, 'Night Watch', 'The nights are dangerous. Thin out the zombies, then visit the old watchtower and bring a bucket of water.', [],
      [
        { type: 'hunt', target: 'Zombie', count: 10 },
        { type: 'location', location: { x: 120, y: 70, z: -340, dim: 0 } },
        { type: 'fluid', fluids: [{ fluid: 'water', mb: 1000 }] },
      ],
      [],
    ),
  ]
}

// ── Items, recipes, crafting ──

/**
 * The recipe book that comes with the mock bridge: enough to go through "give it a goal and it does the rest":
 * Copter Pack needs Copter Blades (3x3 by hand, with screws and a screwdriver that only wears and isn't consumed) and
 * a Copter Engine (only a machine recipe);
 * screws only have a machine recipe; planks and sticks are 2x2; iron ingots are smelted in a furnace.
 */
export function defaultRecipeBook(): MockRecipeItem[] {
  const COPTER_PART = 'adventurebackpack:backpackComponent'
  /** A GregTech item: a kind of thing (17 plate, 26 bolt, …) times 1000 plus the material (305 is steel). */
  const gt = (meta: number, name: string, count: number): MockStack => ({ id: GT_ITEM, meta, name, count })
  /** What has to be in the machine and isn't used up. */
  const setting = (item: MockStack): Json => ({ ...item, notConsumed: true })
  const recipe = (machine: string, tier: string, eut: number, seconds: number, inputs: object[], outputs: MockStack[]): Json => ({ machine, tier, eut, seconds, inputs, outputs })
  const byHand = (gives: number, grid: MockCrafting['grid'], ...ingredients: MockIngredient[]): MockCrafting[] => [{ gives, grid, ingredients }]
  const item = (id: string, meta: number, name: string, more: Partial<MockRecipeItem> = {}): MockRecipeItem => ({ id, meta, name, ...more })
  const circuit = setting({ id: 'gregtech:gt.integrated_circuit', meta: 2, name: 'Programmed Circuit', count: 0 })
  const castScrew = (tier: string, eut: number): Json => ({
    ...recipe('Fluid Solidifier', tier, eut, 1.6, [setting(gt(32307, 'Mold (Screw)', 0))], [gt(27305, 'Steel Screw', 1)]),
    fluidInputs: [{ name: 'Molten Steel', mb: 18 }],
  })
  return [
    item('adventurebackpack:copterPack', 0, 'Copter Pack', {
      crafting: byHand(1, '3x3', { count: 1, id: COPTER_PART, meta: 6 }, { count: 1, id: COPTER_PART, meta: 5 }, { count: 4, ore: 'plateSteel' }),
    }),
    item(COPTER_PART, 6, 'Copter Blades', {
      crafting: byHand(1, '3x3', { count: 4, id: 'IC2:itemRecipePart', meta: 12 }, { count: 3, ore: 'screwSteel' }, { count: 1, ore: 'craftingToolScrewdriver', tool: true }),
    }),
    item(COPTER_PART, 5, 'Copter Engine', {
      machines: [recipe('Assembler', 'LV', 30, 10, [gt(32600, 'Electric Motor (LV)', 2), gt(17305, 'Steel Plate', 4), circuit], [{ id: COPTER_PART, meta: 5, name: 'Copter Engine', count: 1 }])],
    }),
    item('IC2:itemRecipePart', 12, 'Shaft (Refined Iron)'),
    item(GT_ITEM, 27305, 'Steel Screw', {
      ores: ['screwSteel'],
      machines: [recipe('Lathe', 'LV', 16, 2.5, [gt(26305, 'Steel Bolt', 1)], [gt(27305, 'Steel Screw', 1)]), castScrew('ULV', 8), castScrew('LV', 24), castScrew('LV', 30)],
    }),
    item(GT_ITEM, 17305, 'Steel Plate', { ores: ['plateSteel'] }),
    item(GT_ITEM, 11305, 'Steel Ingot', { ores: ['ingotSteel'] }),
    // The one verified in the real base: a lathe turns steel ingots into steel rods and gives two small piles of steel
    // dust along with them
    item(GT_ITEM, 23305, 'Steel Rod', {
      ores: ['stickSteel'],
      machines: [recipe('Lathe', 'LV', 16, 8, [gt(11305, 'Steel Ingot', 1)], [gt(23305, 'Steel Rod', 1), gt(1305, 'Small Pile of Steel Dust', 2)])],
    }),
    item('gregtech:gt.metatool.01', 22, 'Screwdriver', { ores: ['craftingToolScrewdriver'] }),
    item('minecraft:log', 0, 'Oak Wood', { ores: ['logWood'] }),
    item('minecraft:planks', 0, 'Oak Wood Planks', { ores: ['plankWood'], crafting: byHand(4, '2x2', { count: 1, ore: 'logWood' }) }),
    item('minecraft:stick', 0, 'Stick', { ores: ['stickWood'], crafting: byHand(4, '2x2', { count: 2, ore: 'plankWood' }) }),
    item('minecraft:iron_ingot', 0, 'Iron Ingot', { ores: ['ingotIron'], smeltedFrom: [{ id: 'minecraft:iron_ore', meta: 0, name: 'Iron Ore', count: 1 }] }),
    item('minecraft:cobblestone', 0, 'Cobblestone', { ores: ['cobblestone'] }),
  ]
}

// ── Blueprints ──

interface BlueprintPlan {
  blueprint: MockBlueprint
  /** Where the blueprint's lowest corner is in the world. */
  origin: BlockPos
  /** The area really handled (world coordinates). */
  from: BlockPos
  to: BlockPos
  only: Set<string> | undefined
  skip: Set<string>
  /** Ids of blocks, and the groups "natural" and "plants". */
  clear: Set<string>
}

/** A cell of the world the blueprint cares about. */
interface PlanCell {
  at: BlockPos
  /** What the blueprint wants there: an index into its kinds, 0 is "should be empty". */
  want: number
  kind: MockBlueprint['kinds'][number]
  /** What is there now. */
  block: Json
  is: 'unloaded' | 'empty' | 'extra' | 'done' | 'blocked' | 'toPlace' | 'byHand'
  /** It is in the way and will be dug. */
  goes: boolean
}

/** The kinds of the blueprint these cells want, with how many of each. */
function kindsOf({ blueprint }: BlueprintPlan, cells: PlanCell[]): (MockBlueprint['kinds'][number] & { count: number })[] {
  const counts = countBy((c: PlanCell) => c.want)(cells)
  return blueprint.kinds.flatMap((k, i) => (counts[i] ? [{ ...k, count: counts[i] }] : []))
}

/** Whether a block that is in the way may be dug: nobody touches blocks with data, even when clear names them. */
function mayRemove({ clear }: BlueprintPlan, block: Json): boolean {
  const id = String(block.id)
  return block.tileEntity !== true && (clear.has(id) || (clear.has('natural') && NATURAL_BLOCKS.has(id)) || (clear.has('plants') && PLANT_BLOCKS.has(id)))
}

/** A blueprint's name is its file name without the extension: no directories and no hidden files. */
function blueprintName(raw: unknown): string {
  if (typeof raw !== 'string') throw badRequest('missing or non-text field: name')
  const name = raw.endsWith('.schematic') ? raw.slice(0, -'.schematic'.length) : raw
  if (name.length === 0 || name.length > 80 || name.startsWith('.') || name.includes('..') || /[/\\:*?"<>|\u0000-\u001f]/.test(name)) {
    throw badRequest(`not a usable blueprint name: ${name}`)
  }
  return name
}

function describeBlueprint(b: MockBlueprint): Json {
  return { size: { ...b.size }, blocks: b.cells.reduce((n, kind) => n + (kind === 0 ? 0 : 1), 0) }
}

/**
 * Why the bot can't place this kind of block (it has contents or settings, or its orientation depends on how it is
 * placed); undefined when it can.
 */
function byHandReason(id: string): string | undefined {
  if (/chest|drawers|furnace|hopper|dispenser|blockmachines/i.test(id)) return 'it holds contents or settings'
  if (/stairs|log|torch|ladder|door|lever|button|rail|sign|piston/i.test(id)) return 'which way it faces depends on how it is placed'
  return undefined
}

/** minecraft:stone_slab → Stone Slab: makes up a display name for the blocks of a blueprint. */
function blockLabel(id: string): string {
  return id
    .slice(id.indexOf(':') + 1)
    .split(/[_.]/)
    .filter((w) => w.length > 0)
    .map((w) => w[0]!.toUpperCase() + w.slice(1))
    .join(' ')
}

/**
 * A blueprint that comes with the mock bridge: a 5×4×5 cobblestone hut (floor, four walls, roof) with a chest inside
 * and a doorway two blocks high in the south wall.
 * The bot can place cobblestone; the chest has to be placed by a person.
 */
export function hutBlueprint(name: string): MockBlueprint {
  const size = { x: 5, y: 4, z: 5 }
  const cells = Uint16Array.from({ length: size.x * size.y * size.z }, (_, n) => {
    const [x, z, y] = [n % size.x, Math.floor(n / size.x) % size.z, Math.floor(n / size.x / size.z)]
    const shell = [[x, size.x], [y, size.y], [z, size.z]].some(([at, side]) => at === 0 || at === side - 1)
    const doorway = x === 2 && z === size.z - 1 && (y === 1 || y === 2)
    return shell && !doorway ? 1 : 0
  })
  cells[1 + (1 * size.z + 1) * size.x] = 2
  return {
    name,
    size,
    kinds: [
      { id: 'minecraft:air', meta: 0, name: 'Air' },
      { id: 'minecraft:cobblestone', meta: 0, name: 'Cobblestone' },
      { id: 'minecraft:chest', meta: 3, name: 'Chest', byHand: 'it holds contents or settings' },
    ],
    cells,
  }
}

/** The number tags of NBT: how many bytes each takes, and how it is read. */
const NBT_NUMBERS: Record<number, [size: number, read: (buf: Buffer, at: number) => unknown]> = {
  1: [1, (buf, at) => buf.readInt8(at)],
  2: [2, (buf, at) => buf.readInt16BE(at)],
  3: [4, (buf, at) => buf.readInt32BE(at)],
  4: [8, (buf, at) => buf.readBigInt64BE(at)],
  5: [4, (buf, at) => buf.readFloatBE(at)],
  6: [8, (buf, at) => buf.readDoubleBE(at)],
}

/**
 * Reads uncompressed NBT and returns the root compound tag. Byte arrays are Buffers, integer arrays aren't needed and
 * are skipped. Throws when the data is incomplete.
 */
function readNbt(buf: Buffer): Json {
  let at = 0
  const text = (): string => {
    const n = buf.readUInt16BE(at)
    at += 2 + n
    return buf.toString('utf8', at - n, at)
  }
  const payload = (type: number): unknown => {
    const number = NBT_NUMBERS[type]
    if (number) {
      const [size, read] = number
      at += size
      return read(buf, at - size)
    }
    switch (type) {
      case 7: {
        const n = buf.readInt32BE(at)
        at += 4 + n
        if (n < 0 || at > buf.length) throw new Error('truncated byte array')
        return buf.subarray(at - n, at)
      }
      case 8:
        return text()
      case 9: {
        const itemType = buf.readUInt8(at)
        const n = buf.readInt32BE(at + 1)
        at += 5
        return Array.from({ length: n }, () => payload(itemType))
      }
      case 10: {
        const out: Json = {}
        for (;;) {
          const t = buf.readUInt8(at++)
          if (t === 0) return out
          const name = text()
          out[name] = payload(t)
        }
      }
      case 11:
        at += 4 + buf.readInt32BE(at) * 4
        return undefined
      default:
        throw new Error(`unknown NBT tag ${type}`)
    }
  }
  if (buf.readUInt8(at++) !== 10) throw new Error('the root is not a compound tag')
  text()
  return payload(10) as Json
}

/**
 * The answer of blueprint.read, like the real body: the material list of the whole blueprint (largest first, with
 * byHand for what a person has to place), plus the cells in the box from..to
 * (palette + "index, run length", written as in world.blocks). At most 262144 cells at a time; cells:false gives only
 * the material list.
 */
export function readBlueprintAnswer(b: MockBlueprint, p: Json): Json {
  const counts = countBy(String)([...b.cells])
  const kind = (k: MockBlueprint['kinds'][number]) => ({ ...kindOf(k), ...(k.byHand !== undefined ? { byHand: k.byHand } : {}) })
  const materials = b.kinds.flatMap((k, n) => (n > 0 && counts[n] ? [{ ...kind(k), count: counts[n] }] : [])).sort((x, y) => y.count - x.count)
  const out: Json = { name: b.name, size: b.size, blocks: total(materials), materials }
  if (p.cells === false) return out
  const most = { x: b.size.x - 1, y: b.size.y - 1, z: b.size.z - 1 }
  const corner = (v: unknown, fallback: BlockPos): BlockPos => {
    const o = (v !== null && typeof v === 'object' ? v : {}) as Json
    return { x: Number(o.x ?? fallback.x), y: Number(o.y ?? fallback.y), z: Number(o.z ?? fallback.z) }
  }
  const from = corner(p.from, { x: 0, y: 0, z: 0 })
  const far = corner(p.to, most)
  const to = { x: Math.min(far.x, most.x), y: Math.min(far.y, most.y), z: Math.min(far.z, most.z) }
  if (from.x < 0 || from.y < 0 || from.z < 0 || to.x < from.x || to.y < from.y || to.z < from.z) {
    throw badRequest(`from and to are positions inside the plan, counted from 0 at its lowest corner; it is ${b.size.x} x ${b.size.y} x ${b.size.z}`)
  }
  const cells = (to.x - from.x + 1) * (to.y - from.y + 1) * (to.z - from.z + 1)
  if (cells > 262144) {
    throw new RpcError('too_large', `that is ${cells} cells; one read gives at most 262144: give from and to and read the plan a part at a time (cells:false gives the materials alone)`)
  }
  return { ...out, ...encodeCells(from, to, ({ x, y, z }) => kind(b.kinds[b.cells[x + (y * b.size.z + z) * b.size.x]])) }
}

/**
 * Reads a Schematica .schematic file into a fake blueprint. As with the real mod, blocks are matched by the registry
 * names in the file (SchematicaMapping),
 * and anything that isn't a usable blueprint gives bad_request with the reason (in the real mod's words).
 */
export function readSchematic(name: string, bytes: Buffer): MockBlueprint {
  let tag: Json
  try {
    tag = readNbt(zlib.gunzipSync(bytes))
  } catch {
    throw badRequest('not a .schematic file (it is not gzip-compressed NBT)')
  }
  const size = { x: Number(tag.Width ?? 0), y: Number(tag.Height ?? 0), z: Number(tag.Length ?? 0) }
  if (!(size.x > 0 && size.y > 0 && size.z > 0)) throw badRequest('the file gives no size')
  if (size.y > 256) throw badRequest(`the plan is ${size.y} high; the world is 256`)
  const volume = size.x * size.y * size.z
  const ids = tag.Blocks
  const data = tag.Data
  if (!Buffer.isBuffer(ids) || !Buffer.isBuffer(data) || ids.length !== volume || data.length !== volume) {
    throw badRequest('the block data does not match the size the file gives')
  }
  const names = new Map<number, string>()
  const mapping = tag.SchematicaMapping
  if (mapping !== null && typeof mapping === 'object') {
    for (const [blockId, n] of Object.entries(mapping as Json)) if (typeof n === 'number') names.set(n & 0xffff, blockId)
  }
  if (names.size === 0) throw badRequest('the file does not say which blocks its numbers stand for; save it with Schematica')
  // Ids above 255 have their high bits in the nibbles of AddBlocks. There are two habits of which nibble belongs to
  // which cell, and the right one is where every id has a name.
  const nibbles = Buffer.isBuffer(tag.AddBlocks) && tag.AddBlocks.length >= Math.floor((volume + 1) / 2) ? tag.AddBlocks : undefined
  const idAt = (i: number, schematicaOrder: boolean): number => {
    if (!nibbles) return ids[i]!
    const b = nibbles[i >> 1]!
    return ids[i]! | (((i & 1) === 0) === schematicaOrder ? b >> 4 : b & 0xf) << 8
  }
  const blockIds = (nibbles ? [true, false] : [true])
    .map((order) => Array.from(ids, (_, i) => names.get(idAt(i, order))))
    .find((all): all is string[] => !all.includes(undefined))
  if (!blockIds) throw badRequest(nibbles ? 'the block ids do not match the block names in the file' : 'the file uses a block id it gives no name for')

  const kinds: MockBlueprint['kinds'] = [{ id: 'minecraft:air', meta: 0, name: 'Air' }]
  const seen = new Map<string, number>()
  const cells = Uint16Array.from(blockIds, (id, i) => {
    if (id === 'minecraft:air') return 0
    const meta = data[i]! & 0xf
    const index = seen.get(`${id}/${meta}`) ?? kinds.length
    if (index === kinds.length) {
      const why = byHandReason(id)
      kinds.push({ id, meta, name: blockLabel(id), ...(why ? { byHand: why } : {}) })
      seen.set(`${id}/${meta}`, index)
    }
    return index
  })
  return { name, size, kinds, cells }
}

// ── Running on its own ──

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i !== -1 ? process.argv[i + 1] : undefined
}

async function standalone(): Promise<void> {
  const botName = arg('bot') ?? 'Alu'
  const wantPort = Number(arg('port') ?? process.env.MOCK_BRIDGE_PORT ?? MOCK_BRIDGE_DEFAULT_PORT)
  checkMockPort(wantPort, 'the mock bridge')
  const bridge = new MockBridge({
    port: wantPort,
    token: arg('token') ?? 'mock-token',
    autoFinishMs: Number(arg('auto') ?? 5000),
    bots: [botName],
  })
  const port = await bridge.start()
  console.log(`The mock bridge listens on 127.0.0.1:${port}, token ${bridge.token}; the bot ${botName} is online, and tasks finish by themselves after ${bridge.autoFinishMs} ms.`)
  console.log(`Start the brain: AIPLAYER_BRIDGE_PORT=${port} AIPLAYER_BRIDGE_TOKEN=${bridge.token} npm start`)
  console.log('Type help to see the commands.')

  const player = (name = 'Alex'): Json => ({ player: name, uuid: 'uuid-x' })
  /** What a command does with its first word and the rest of the line, and its line in the help. */
  const commands: Record<string, [act: (word: string | undefined, text: string) => unknown, help?: string]> = {
    chat: [(who = 'Steve', text) => bridge.chat(who, text), 'chat <player> <text>     say something in public chat'],
    whisper: [(who = 'Steve', text) => bridge.whisper(botName, who, text), 'whisper <player> <text>  whisper to the bot'],
    done: [() => bridge.completeTask(botName), 'done                     the current task finishes (a blueprint task goes by the materials in the inventory and supply; too few is no_material)'],
    fail: [(code = 'stuck', text) => bridge.finishTask(botName, failed(code, text || 'failed by hand')), 'fail <code> [text]       the current task fails (e.g. fail no_tool there is no pickaxe)'],
    join: [(who) => bridge.emit('player.join', player(who)), 'join <player> / leave <player>'],
    leave: [(who) => bridge.emit('player.leave', player(who))],
    hurt: [(health = '5') => bridge.emit('bot.hurt', { bot: botName, source: 'zombie', amount: 4, health: Number(health) }), 'hurt <health>            the bot is hurt and has this much health left'],
    die: [() => bridge.kill(botName), 'die                      the bot dies (and respawns by itself after a second or so)'],
    kick: [() => bridge.kick(botName), 'kick                     the bot is kicked'],
    drop: [() => bridge.dropConnections(), 'drop                     breaks all connections (a short disconnect)'],
    restart: [() => bridge.restart(), 'restart                  the server restarts (a new epoch)'],
    status: [() => console.log(JSON.stringify(bridge.bots.get(botName), null, 2)), 'status                   prints the state of the bot'],
    help: [() => console.log(help)],
  }
  const help = Object.values(commands).flatMap(([, line]) => line ?? []).join('\n')

  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    const [cmd, word, ...rest] = line.trim().split(/\s+/)
    if (!cmd) return
    try {
      if (Object.hasOwn(commands, cmd)) commands[cmd][0](word, rest.join(' '))
      else console.log(`unknown command: ${cmd}\n${help}`)
    } catch (e) {
      console.log(`failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  })
  // Print what the bot says and the commands it runs to the terminal
  setInterval(() => {
    for (const c of bridge.chatLog.splice(0)) console.log(`<${c.bot}> ${c.message}`)
    for (const c of bridge.commandLog.splice(0)) console.log(`${c.bot} runs the command /${c.command}`)
  }, 200)
}

if (import.meta.main) {
  standalone().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
