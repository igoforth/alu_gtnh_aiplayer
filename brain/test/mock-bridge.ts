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
import { MockSquad } from './mock-squad.ts'
import { MOCK_BRIDGE_DEFAULT_PORT, checkMockPort } from './ports.ts'

type Json = Record<string, unknown>

export interface MockTask {
  id: string
  type: string
  /** As in the real mod, type is in params too. */
  params: Json
  state: 'queued' | 'running' | 'done' | 'failed' | 'canceled'
  progress: { done: number; total: number; phase: string; note: string }
  createdAt: number
  startedAt?: number
  finishedAt?: number
  result?: Json
  error?: { code: string; message: string; detail?: Json }
}

export interface MockItem {
  slot: number
  id: string
  meta: number
  count: number
  name: string
  durability?: number
}

export interface MockBot {
  name: string
  /** Which player it is: decided when created, unchanged by renaming. */
  uuid: string
  /** The signed skin (given by bot.spawn or bot.profile). */
  skin?: { value: string; signature: string }
  online: boolean
  dim: number
  pos: { x: number; y: number; z: number }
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
  worn?: { slot: string; id: string; meta: number; count: number; name: string; tanks?: MockTank[]; data?: Json }[]
}

export interface MockContainer {
  x: number
  y: number
  z: number
  id: string
  name: string
  slots: number
  items: { id: string; meta: number; count: number; name: string; dataSlots?: number[]; moreDataSlots?: number }[]
  /**
   * Drawers (Storage Drawers) are "drawers": count is the real stock and slots the number of compartments.
   * "drawer_controller" is a drawer controller: it holds nothing itself and manages all drawers.
   */
  kind?: 'drawers' | 'drawer_controller'
  /** Hoppers and pipes attached to it (then it is an automated container). */
  attached?: { x: number; y: number; z: number; name: string; kind: string }[]
  /** Its fluid tanks (tanks, super tanks). */
  tanks?: MockTank[]
}

/** A fake blueprint. A readable one has a size and what each cell is; an unreadable one only a name and the reason. */
export interface MockBlueprint {
  name: string
  size: { x: number; y: number; z: number }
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
export interface MockRecipeItem {
  id: string
  meta: number
  name: string
  /** The ore dictionary names it is registered under. */
  ores?: string[]
  crafting?: MockCrafting[]
  /** Machine recipes in the shape of an entry of machines in the protocol's recipe.find. */
  machines?: Json[]
  smeltedFrom?: { id: string; meta: number; name: string; count: number }[]
}

/** A GregTech single-block processing machine. */
export interface MockMachine {
  x: number
  y: number
  z: number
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
  /**
   * What is in the input slots now (molds and dies the owner left there). With it the machine appears in
   * world.containers like a real one (kind:"machine"),
   * withdraw with fromInputs can take them out, and deposit can put them back; when the occupied slots plus what is
   * to be put in exceed inputSlots, process can't put anything in.
   */
  inputs?: { id: string; meta: number; count: number; name: string }[]
  /**
   * What is in the output slots now: with leave, process leaves the products here, and withdraw (without fromInputs)
   * takes from here.
   */
  outputs?: { id: string; meta: number; count: number; name: string }[]
  /** The programmed circuit set in the GUI (0 or absent is none). Set by process with leave, it isn't changed back. */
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
  /**
   * Once the switch fluidAutoOutput is on, which machine's tank the fluid in its tank goes into (a real machine
   * pushes it out of its output side).
   */
  autoOutputTo?: { x: number; y: number; z: number }
  /**
   * Item auto output is on: what it makes is pushed from this side into the container next to it (the one at that
   * position in containers) and doesn't stay in the output slots.
   * As with the real body, world.machines has autoOutput, and in process's result the products are in elsewhere and
   * not in outputs.
   */
  itemAutoOutput?: { side: string; to: { x: number; y: number; z: number; name: string } }
  /**
   * What it can melt into a fluid (when process puts such a thing in, no item comes out and the tank has more fluid).
   */
  melts?: { id: string; meta: number; fluid: string; name: string; mb: number }[]
  /** The buttons that were pressed (for tests to look at). */
  pressed?: string[]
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
export interface MockCover {
  side: string
  id: string
  meta: number
  name: string
  /** Only covers that hold items have it. */
  slots?: number
  items?: { id: string; meta: number; count: number; name: string }[]
}

export interface MockTank {
  fluid?: string
  name?: string
  amount?: number
  capacity: number
}

/** Gives out covers and fluid tanks in the protocol's form (in world.block, world.containers and world.machines). */
function attachments(x: { covers?: MockCover[]; tanks?: MockTank[] }): Json {
  return {
    ...(x.covers && x.covers.length > 0
      ? {
          covers: x.covers.map((c) => ({
            side: c.side,
            id: c.id,
            meta: c.meta,
            name: c.name,
            screen: true,
            ...(c.slots !== undefined ? { slots: c.slots, usedSlots: (c.items ?? []).length, items: (c.items ?? []).map((i) => ({ ...i })), moreKinds: 0 } : {}),
          })),
        }
      : {}),
    ...(x.tanks && x.tanks.length > 0 ? { tanks: x.tanks.map((t) => ((t.amount ?? 0) > 0 ? { ...t } : { amount: 0, capacity: t.capacity })) } : {}),
  }
}

/**
 * A machine the body doesn't know: a block with a GUI (a vanilla furnace, another mod's machine). The body only knows
 * which slots its GUI has and which of them accept nothing (output slots).
 * What it does by itself is in recipes: once the slots that accept things have all of inputs (and fuel for those that
 * need it), they become outputs in the output slot.
 */
export interface MockDevice {
  x: number
  y: number
  z: number
  id: string
  name: string
  /**
   * Its own slots in the GUI, numbered by index: in accepts things, out only gives products (takesNothing), ghost
   * only displays.
   */
  slots: { kind: 'in' | 'out' | 'ghost'; item?: { id: string; meta: number; count: number; name: string } }[]
  recipes: { inputs: { id: string; meta: number; count: number }[]; fuel?: { id: string; meta: number }; outputs: { id: string; meta: number; count: number; name: string }[] }[]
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

export interface MockCrafting {
  /** How many one craft gives. */
  gives: number
  grid: '2x2' | '3x3'
  /**
   * An ingredient: a definite item (id; without meta any variant), or an ore dictionary name (ore). tool is a tool
   * that only wears and isn't consumed.
   */
  ingredients: { count: number; id?: string; meta?: number; ore?: string; tool?: boolean }[]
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

const TASK_TYPES = new Set(['goto', 'goto_player', 'follow', 'home', 'dig', 'place', 'clear', 'fill', 'flatten', 'deposit', 'withdraw', 'haul', 'collect', 'give', 'blueprint', 'craft', 'process', 'use', 'hold', 'wait'])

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
const ALLOWED_COMMANDS = ['home', 'sethome', 'delhome', 'homes', 'spawn', 'back', 'tell', 'msg', 'w', 'tpa', 'tpaccept', 'team join', 'chunks claim', 'chunks unclaim', 'chunks load', 'chunks unload', 'chunks info']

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
/** "natural" in clear: the configured natural blocks. */
const NATURAL_BLOCKS = new Set(['minecraft:dirt', 'minecraft:grass', 'minecraft:sand', 'minecraft:gravel', 'minecraft:snow_layer', 'minecraft:leaves'])
/** "plants" in clear: what grows. */
const PLANT_BLOCKS = new Set(['minecraft:leaves', 'minecraft:tallgrass', 'minecraft:red_flower', 'minecraft:yellow_flower', 'minecraft:wheat'])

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
  players: { name: string; uuid: string; dim: number; pos: { x: number; y: number; z: number } }[] = [
    { name: 'Steve', uuid: 'uuid-steve', dim: 0, pos: { x: 12.5, y: 64, z: 3.5 } },
  ]
  /** A real person joins the server (the event is sent whether or not the bot is online). */
  playerJoin(name: string): void {
    if (!this.players.some((p) => p.name === name)) this.players.push({ name, uuid: `uuid-${name.toLowerCase()}`, dim: 0, pos: { x: 12.5, y: 64, z: 3.5 } })
    this.emit('player.join', { player: name, uuid: `uuid-${name.toLowerCase()}` })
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
  stacks: { where: 'inventory' | { x: number; y: number; z: number } | { player: string }; slot: number; item: { id: string; meta: number; count: number; name: string; durability?: number }; data?: Json }[] = []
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
  /** GregTech single-block machines: an MV lathe with power and an LV assembler without. */
  /**
   * Machines the body doesn't know (furnaces, other mods' machines): they aren't in world.machines but in
   * world.containers; process, storing, retrieving and GUI actions all work on them.
   */
  devices: MockDevice[] = []
  /** The GUI each bot has open now (opened by screen.open). */
  private readonly screens = new Map<string, { title: string; slots: MockDevice['slots']; device?: MockDevice; cursor?: { id: string; meta: number; count: number; name: string }; machine?: MockMachine; panels?: Map<string, number> }>()
  machines: MockMachine[] = [
    { x: 16, y: 64, z: -4, name: 'Advanced Lathe', recipes: 'Lathe', tier: 'MV', inputSlots: 1, storedEU: 51200, inputVoltage: 128 },
    { x: 18, y: 64, z: -4, name: 'Basic Assembling Machine', recipes: 'Assembler', tier: 'LV', inputSlots: 6, storedEU: 0, inputVoltage: 0 },
  ]
  /**
   * Bags that are carried: items whose right-click opens a GUI, item id → what is in the bag. When container in
   * deposit / withdraw is {item:{id}}, this is what they work on.
   */
  readonly bags = new Map<string, { id: string; meta: number; count: number; name: string }[]>([['Backpack:backpack', []]])
  /**
   * The use task: what right-clicking with this item does. food: one is eaten and the food level rises by this much;
   * wear: it is put on (and disappears from the inventory). A bag opens a GUI; anything else has no visible change.
   */
  /**
   * Every click of the use task on a block (pressing buttons with an empty hand, clicking blocks with something in
   * hand): who, which block, which side, how many.
   */
  readonly clickLog: Json[] = []
  readonly usable = new Map<string, { food?: number; wear?: boolean }>([
    ['minecraft:bread', { food: 5 }],
    ['minecraft:iron_helmet', { wear: true }],
  ])
  /** Crafting tables (a 3x3 recipe can only be made next to one, after walking there). */
  craftingTables: { x: number; y: number; z: number }[] = [{ x: 8, y: 64, z: -4 }]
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
  readonly questProgress = new Map<string, { complete: Set<string>; claimed: Set<string> }>([
    ['steve', { complete: new Set(['1', '2']), claimed: new Set(['1']) }],
  ])
  /** The blueprints on the server (the files in config/aiplayer/schematics), by name. */
  readonly blueprints = new Map<string, MockBlueprintFile>([['hut', hutBlueprint('hut')]])
  /**
   * The blocks the blueprint task placed or dug, laid over the fake terrain: "x,y,z" → block; null was dug into air.
   */
  readonly changedBlocks = new Map<string, { id: string; meta: number; name: string } | null>()
  /** Liquids put there by tests ("x,y,z" → water, lava; meta 0 is a source block). */
  readonly liquids = new Map<string, { id: string; meta: number; name: string; fluid: string }>()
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
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    this.dropConnections()
    const server = this.server
    this.server = undefined
    return new Promise((resolve) => (server ? server.close(() => resolve()) : resolve()))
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
    for (const bot of this.bots.values()) if (bot.online) this.emit('bot.despawned', { bot: bot.name, reason: 'server stopping' })
    this.dropConnections()
    for (const t of this.timers) clearTimeout(t)
    this.timers.clear()
    this.epoch = crypto.randomBytes(9).toString('hex')
    this.seq = 0
    this.buffer = []
    for (const bot of this.bots.values()) {
      if (!bot.online) continue
      for (const text of JOIN_MESSAGES) this.emit('bot.message', { bot: bot.name, text })
      this.emit('bot.spawned', { bot: bot.name })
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

  /**
   * Where an online player stands, looks and points (the result of world.player, and speaker in chat events).
   * In the fake world he always faces north, with the crosshair on the container nearest to him and the nearest
   * containers in front of him.
   */
  private playerView(name: string): Json | undefined {
    const player = this.players.find((pl) => pl.name.toLowerCase() === name.toLowerCase())
    if (!player) return undefined
    const { pos } = player
    const seen = this.containers
      .map((c) => ({ x: c.x, y: c.y, z: c.z, id: c.id, meta: 3, name: c.name, kind: c.kind ?? 'container', dist: Math.round(Math.hypot(c.x - pos.x, c.y - pos.y, c.z - pos.z) * 10) / 10, ...(c.attached ? { attached: c.attached } : {}) }))
      .filter((c) => c.dist <= 12)
      .sort((a, b) => a.dist - b.dist)
    return {
      dim: player.dim,
      pos,
      block: { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) },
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
      settings: { invulnerable: true, hunger: false },
      homes: ['base'],
      task: null,
      queue: [],
      recent: [],
    }
    this.bots.set(name, bot)
    return bot
  }

  /** Ends a bot's current task. Without an id it is the one being executed. */
  finishTask(
    botName: string,
    outcome: { state?: 'done' | 'failed' | 'canceled'; result?: Json; error?: { code: string; message: string; detail?: Json } } = {},
    id?: string,
  ): MockTask {
    const bot = this.bot(botName)
    const task = bot.task
    if (!task || (id !== undefined && task.id !== id)) throw new Error(`no running task${id ? ` ${id}` : ''} for ${botName}`)
    this.markRunning(bot, task)
    this.endTask(bot, task, outcome.state ?? (outcome.error ? 'failed' : 'done'), outcome)
    return task
  }

  /**
   * Has the current task "end naturally": the blueprint task's result is worked out from the fake world (failing with
   * no_material when materials are missing),
   * and the others get a sample result in the real mod's shape. Automatic completion and the done command when run on
   * its own use it.
   */
  completeTask(botName: string): MockTask {
    const task = this.bot(botName).task
    if (!task) throw new Error(`no running task for ${botName}`)
    const bot = this.bot(botName)
    if (task.type === 'blueprint') return this.finishTask(botName, this.buildBlueprint(bot, task))
    if (task.type === 'craft') return this.finishTask(botName, this.craft(bot, task))
    if (task.type === 'process' && this.deviceAt(task.params.machine)) return this.finishTask(botName, this.processOnDevice(bot, task, this.deviceAt(task.params.machine)!, true))
    if (task.type === 'process') return this.finishTask(botName, this.process(bot, task))
    return this.finishTask(botName, { result: sampleResult(task) })
  }

  /**
   * The bot dies: the current task fails with interrupted, the queue is cleared, and it respawns by itself after
   * about 1.5 seconds.
   */
  kill(botName: string, cause = 'Zombie'): void {
    const bot = this.onlineBot(botName)
    bot.health = 0
    this.emit('bot.message', { bot: bot.name, text: `${bot.name} was slain by ${cause}` })
    this.emit('bot.death', { bot: bot.name, cause })
    const queued = bot.queue
    bot.queue = []
    if (bot.task) {
      const task = bot.task
      bot.task = null
      this.finalize(bot, task, 'failed', { error: { code: 'interrupted', message: 'the bot died' } })
    }
    for (const t of queued) this.finalize(bot, t, 'canceled', {})
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      bot.health = 20
      this.emit('bot.spawned', { bot: bot.name })
    }, 1500)
    this.timers.add(timer)
  }

  /** The bot is kicked: it goes offline and stays offline. */
  kick(botName: string, reason = 'Kicked by an operator.'): void {
    const bot = this.onlineBot(botName)
    this.interrupt(bot, 'the bot went offline')
    bot.online = false
    this.emit('bot.despawned', { bot: bot.name, reason })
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
        protocol: 2,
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
      const override = this.overrides.get(method)
      const result = override ? override(params) : this.handle(method, params, after)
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

  private blockOf(bot: MockBot): { x: number; y: number; z: number } {
    return { x: Math.floor(bot.pos.x), y: Math.floor(bot.pos.y), z: Math.floor(bot.pos.z) }
  }

  /** The center of world.find / containers / entities: {x,y,z} or {bot}. */
  private center(p: Json): { x: number; y: number; z: number } {
    if (typeof p.bot === 'string') return this.blockOf(this.onlineBot(p.bot))
    for (const k of ['x', 'y', 'z']) {
      if (typeof p[k] !== 'number') throw new RpcError('bad_request', `missing or non-numeric field: ${k}`)
    }
    return { x: p.x as number, y: p.y as number, z: p.z as number }
  }

  private num(p: Json, key: string): number {
    if (typeof p[key] !== 'number') throw new RpcError('bad_request', `missing or non-numeric field: ${key}`)
    return p[key] as number
  }

  private statusOf(bot: MockBot): Json {
    const base = { name: bot.name, uuid: bot.uuid, online: bot.online, settings: bot.settings, task: bot.task, queue: bot.queue, ...(bot.skin ? { skin: true } : {}) }
    // A bot that is offline has only the fields above
    if (!bot.online) return base
    return {
      ...base,
      dim: bot.dim,
      pos: bot.pos,
      block: this.blockOf(bot),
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
      freeSlots: 36 - bot.inventory.length,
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
    if (!MOCK_KEYS.some((k) => k.key === key)) throw new RpcError('bad_request', `no such key: ${key}; the keys are ${JSON.stringify(MOCK_KEYS)}`)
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
  private blockAt(x: number, y: number, z: number, detail = false, path?: string): Json {
    if (Math.abs(x) > LOADED_RADIUS || Math.abs(z) > LOADED_RADIUS) return { x, y, z, loaded: false }
    const chest = this.containers.find((c) => c.x === x && c.y === y && c.z === z)
    if (chest) {
      return { x, y, z, id: chest.id, meta: 3, name: chest.name, air: false, solid: true, liquid: false, replaceable: false, hardness: 2.5, tileEntity: true, inventory: true, ...attachments(chest) }
    }
    const machine = this.machines.find((m) => m.x === x && m.y === y && m.z === z)
    if (machine) {
      const block = { x, y, z, id: 'gregtech:gt.blockmachines', meta: 0, name: machine.name, air: false, solid: true, liquid: false, replaceable: false, hardness: 2, tileEntity: true, inventory: true, ...attachments(machine) }
      if (!detail) return block
      // Everything it knows about itself: like the real body, path looks at just one key of the saved data (only
      // top-level keys here)
      const saved = (machine.saved ?? {}) as Json
      const part = path !== undefined && path.length > 0 ? saved[path] : saved
      return {
        ...block,
        class: 'gregtech.api.metatileentity.BaseMetaTileEntity',
        ...(machine.says ? { says: machine.says } : {}),
        ...(path !== undefined && path.length > 0 ? { path, ...(part === undefined ? { pathNotFound: true } : {}) } : {}),
        saved: part === undefined ? saved : part,
      }
    }

    if (this.craftingTables.some((t) => t.x === x && t.y === y && t.z === z)) {
      return { x, y, z, id: 'minecraft:crafting_table', meta: 0, name: 'Crafting Table', air: false, solid: true, liquid: false, replaceable: false, hardness: 2.5, tileEntity: false, inventory: false }
    }
    const liquid = this.liquids.get(`${x},${y},${z}`)
    if (liquid) return { x, y, z, id: liquid.id, meta: liquid.meta, name: liquid.name, air: false, solid: false, liquid: true, replaceable: true, hardness: 100, tileEntity: false, inventory: false }
    const changed = this.changedBlocks.get(`${x},${y},${z}`)
    if (changed) {
      return { x, y, z, id: changed.id, meta: changed.meta, name: changed.name, air: false, solid: true, liquid: false, replaceable: false, hardness: 2, tileEntity: false, inventory: false }
    }
    if (y > 64 || changed === null) return { x, y, z, id: 'minecraft:air', meta: 0, name: 'Air', air: true, solid: false, liquid: false, replaceable: true, hardness: 0, tileEntity: false, inventory: false }
    const grass = y === 64
    return {
      x,
      y,
      z,
      id: grass ? 'minecraft:grass' : 'minecraft:stone',
      meta: 0,
      name: grass ? 'Grass Block' : 'Stone',
      air: false,
      solid: true,
      liquid: false,
      replaceable: false,
      hardness: grass ? 0.6 : 1.5,
      tileEntity: false,
      inventory: false,
    }
  }

  private handle(method: string, p: Json, after: (() => void)[]): unknown {
    switch (method) {
      case 'server.info':
        return {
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
            ...[...this.bots.values()]
              .filter((b) => b.online)
              .map((b) => ({ name: b.name, uuid: `uuid-${b.name}`, dim: b.dim, pos: b.pos, isBot: true })),
          ],
          bots: [...this.bots.keys()],
        }
      case 'world.block': {
        const path = typeof p.path === 'string' ? p.path.trim() : undefined
        const block = this.blockAt(this.num(p, 'x'), this.num(p, 'y'), this.num(p, 'z'), p.detail === true || (path !== undefined && path.length > 0), path)
        // A block without data of its own: only the usual fields plus a sentence saying so
        if ((p.detail === true || path) && block.loaded !== false && block.saved === undefined) return { ...block, detail: 'this block keeps no data of its own: its id and meta are all there is' }
        return block
      }
      case 'world.stacks': {
        const slots = Array.isArray(p.slots) && p.slots.length > 0 ? (p.slots as number[]) : undefined
        if (slots && slots.length > 16) throw new RpcError('too_large', 'at most 16 slots at a time')
        const one = (s: (typeof this.stacks)[number] | undefined, slot: number): Json => (s ? { ...s.item, slot, ...(s.data !== undefined ? { data: s.data } : {}) } : { slot, empty: true })
        if (typeof p.player === 'string') {
          const name = p.player
          if (!this.players.some((pl) => pl.name.toLowerCase() === name.toLowerCase())) throw new RpcError('not_found', `no player named ${name} is online`)
          const held = this.stacks.find((s) => typeof s.where === 'object' && 'player' in s.where && s.where.player.toLowerCase() === name.toLowerCase())
          return { where: 'held', stacks: [one(held, held?.slot ?? 0)] }
        }
        const at = typeof p.x === 'number' ? { x: this.num(p, 'x'), y: this.num(p, 'y'), z: this.num(p, 'z') } : undefined
        const box = at ? this.containers.find((c) => c.x === at.x && c.y === at.y && c.z === at.z) : undefined
        if (at && !box) throw new RpcError('not_found', `no inventory at ${at.x},${at.y},${at.z}`)
        const here = this.stacks.filter((s) => (at ? typeof s.where === 'object' && 'x' in s.where && s.where.x === at.x && s.where.y === at.y && s.where.z === at.z : s.where === 'inventory'))
        const size = box ? box.slots : 36
        if (!slots) return { where: at ? 'container' : 'inventory', slots: size, stacks: here.filter((s) => s.data !== undefined).map((s) => ({ ...s.item, slot: s.slot, dataChars: JSON.stringify(s.data).length })) }
        for (const slot of slots) if (slot < 0 || slot >= size) throw new RpcError('bad_request', `no slot ${slot}: the slots are 0..${size - 1}`)
        return { where: at ? 'container' : 'inventory', slots: size, stacks: slots.map((slot) => one(here.find((s) => s.slot === slot), slot)) }
      }
      case 'world.scan': {
        const x1 = Math.min(this.num(p, 'x1'), this.num(p, 'x2'))
        const x2 = Math.max(this.num(p, 'x1'), this.num(p, 'x2'))
        const z1 = Math.min(this.num(p, 'z1'), this.num(p, 'z2'))
        const z2 = Math.max(this.num(p, 'z1'), this.num(p, 'z2'))
        if (x2 - x1 + 1 > 64 || z2 - z1 + 1 > 64) throw new RpcError('too_large', 'at most 64x64 columns')
        const heights: number[][] = []
        const tops: number[][] = []
        for (let z = z1; z <= z2; z++) {
          const hr: number[] = []
          const tr: number[] = []
          for (let x = x1; x <= x2; x++) {
            // A small fixed terrain: mostly grass at y=64, a small mound, a cell of water in the corner
            const hill = Math.max(0, 3 - Math.floor(Math.hypot(x - (x1 + 4), z - (z1 + 4))))
            const pond = x === x2 && z === z2
            hr.push(pond ? 63 : 64 + hill)
            tr.push(pond ? 1 : 0)
          }
          heights.push(hr)
          tops.push(tr)
        }
        const flat = heights.flat()
        return {
          x1,
          z1,
          x2,
          z2,
          heights,
          tops,
          palette: ['minecraft:grass', 'minecraft:water'],
          liquidPalette: [1],
          stats: { minY: Math.min(...flat), maxY: Math.max(...flat), modeY: 64, meanY: flat.reduce((a, b) => a + b, 0) / flat.length, columns: flat.length, unloaded: 0 },
          liquidColumns: 1,
          tileEntities: this.containers.filter((c) => c.x >= x1 && c.x <= x2 && c.z >= z1 && c.z <= z2).map((c) => ({ x: c.x, y: c.y, z: c.z, id: c.id })),
        }
      }
      case 'world.blocks': {
        // All blocks in a box: the palette plus "index, run length", x fastest, then z, then y; cells that aren't
        // loaded are {id:"?"}
        const lo = (a: string, b: string): number => Math.min(this.num(p, a), this.num(p, b))
        const hi = (a: string, b: string): number => Math.max(this.num(p, a), this.num(p, b))
        const [x1, y1, z1, x2, y2, z2] = [lo('x1', 'x2'), lo('y1', 'y2'), lo('z1', 'z2'), hi('x1', 'x2'), hi('y1', 'y2'), hi('z1', 'z2')]
        const [sx, sy, sz] = [x2 - x1 + 1, y2 - y1 + 1, z2 - z1 + 1]
        if (sx > 64 || sy > 64 || sz > 64) throw new RpcError('too_large', 'at most 64 blocks along each side')
        const palette: { id: string; meta?: number }[] = [{ id: 'minecraft:air', meta: 0 }]
        const index = new Map<string, number>([['minecraft:air/0', 0]])
        const runs: number[] = []
        let unloaded = 0
        for (let y = y1; y <= y2; y++) {
          for (let z = z1; z <= z2; z++) {
            for (let x = x1; x <= x2; x++) {
              const block = this.blockAt(x, y, z) as { loaded?: boolean; id?: string; meta?: number }
              const entry = block.loaded === false ? { id: '?' } : { id: block.id ?? 'minecraft:air', meta: block.meta ?? 0 }
              if (block.loaded === false) unloaded++
              const key = `${entry.id}/${entry.meta ?? ''}`
              let at = index.get(key)
              if (at === undefined) {
                at = palette.push(entry) - 1
                index.set(key, at)
              }
              if (runs.length > 0 && runs[runs.length - 2] === at) runs[runs.length - 1]!++
              else runs.push(at, 1)
            }
          }
        }
        return { x: x1, y: y1, z: z1, sx, sy, sz, palette, runs, unloaded }
      }
      case 'world.find': {
        const c = this.center(p)
        const wanted = Array.isArray(p.blocks) ? (p.blocks as string[]) : []
        const matches = [
          ...this.containers.map((box) => ({ x: box.x, y: box.y, z: box.z, id: box.id, meta: 3 })),
          ...this.craftingTables.map((t) => ({ ...t, id: 'minecraft:crafting_table', meta: 0 })),
        ]
          .filter((b) => wanted.includes(b.id))
          .map((b) => ({ ...b, dist: Math.hypot(b.x - c.x, b.y - c.y, b.z - c.z) }))
          .sort((a, b) => a.dist - b.dist)
        return { matches, total: matches.length }
      }
      case 'world.containers': {
        const c = this.center(p)
        const offset = Math.max(0, typeof p.offset === 'number' ? p.offset : 0)
        const limit = Math.max(1, Math.min(100, typeof p.limit === 'number' ? p.limit : 40))
        const controller = this.containers.find((x) => x.kind === 'drawer_controller')
        const drawers = this.containers.filter((x) => x.kind === 'drawers')
        // From near to far; drawers have kind:"drawers", which ordinary chests don't; the drawer controller holds
        // nothing itself
        const containers = [...this.containers]
          .sort((a, b) => Math.hypot(a.x - c.x, a.y - c.y, a.z - c.z) - Math.hypot(b.x - c.x, b.y - c.y, b.z - c.z))
          .map((box) => ({
            x: box.x,
            y: box.y,
            z: box.z,
            id: box.id,
            name: box.name,
            slots: box.kind === 'drawer_controller' ? drawers.reduce((n, d) => n + d.slots, 0) : box.slots,
            usedSlots: box.kind === 'drawer_controller' ? drawers.reduce((n, d) => n + d.items.length, 0) : box.items.length,
            items: box.kind === 'drawer_controller' ? [] : box.items,
            ...(box.kind ? { kind: box.kind } : {}),
            ...(box.kind === 'drawer_controller' ? { drawers: drawers.length } : {}),
            ...(box.kind === 'drawers' && controller ? { controller: { x: controller.x, y: controller.y, z: controller.z } } : {}),
            ...(box.attached ? { attached: box.attached } : {}),
            ...attachments(box),
          }))
        // Machines with something in their input slots are containers too (input and output slots listed together);
        // so are machines with covers or tanks, which come along as usual
        const machines = this.machines.filter((m) => m.inputs !== undefined || m.covers !== undefined || m.tanks !== undefined).map((m) => ({ ...attachments(m), x: m.x, y: m.y, z: m.z, id: m.id ?? 'gregtech:gt.blockmachines', name: m.name, kind: 'machine', slots: m.inputSlots + 1, usedSlots: (m.inputs ?? []).length, items: m.inputs ?? [] }))
        const merge = (slots: MockDevice['slots']): { id: string; meta: number; count: number; name: string }[] => slots.filter((x) => x.item && x.kind !== 'ghost').map((x) => ({ ...x.item! }))
        const devices = this.devices.map((d) => ({ x: d.x, y: d.y, z: d.z, id: d.id, name: d.name, slots: d.slots.length, usedSlots: merge(d.slots).length, items: merge(d.slots) }))
        // Like the real body: only those in the cube of radius blocks in each direction around the center (radius 0
        // is the container on the center block itself)
        const radius = Math.max(0, typeof p.radius === 'number' ? p.radius : 12)
        if (radius > 32) throw new RpcError('too_large', 'radius is limited to 32')
        const all = [...containers, ...machines, ...devices].filter((box) => Math.max(Math.abs(box.x - c.x), Math.abs(box.y - c.y), Math.abs(box.z - c.z)) <= radius)
        // At most kinds kinds are listed per container (60 by default), with those not listed counted in moreKinds
        const kinds = Math.max(1, Math.min(2000, typeof p.kinds === 'number' ? p.kinds : 60))
        const listed = all.slice(offset, offset + limit).map((box) => (box.items.length > kinds ? { ...box, items: box.items.slice(0, kinds), moreKinds: box.items.length - kinds } : box))
        // total is the number in range, containers just the page from offset on
        return { containers: listed, total: all.length, offset }
      }
      case 'world.drawers': {
        // All drawers a drawer controller manages, compartment by compartment; when the given position is an ordinary
        // drawer, only that one
        const at = { x: this.num(p, 'x'), y: this.num(p, 'y'), z: this.num(p, 'z') }
        const here = this.containers.find((box) => box.x === at.x && box.y === at.y && box.z === at.z)
        if (!here || (here.kind !== 'drawers' && here.kind !== 'drawer_controller')) throw new RpcError('bad_request', 'there are no drawers at that position')
        const managed = here.kind === 'drawer_controller' ? this.containers.filter((box) => box.kind === 'drawers') : [here]
        const below = typeof p.below === 'number' ? p.below : undefined
        const slots: Json[] = []
        let slotsTotal = 0
        let slotsUsed = 0
        for (const box of managed) {
          slotsTotal += box.slots
          slotsUsed += box.items.length
          box.items.forEach((item, slot) => {
            // front / hit: the side and position a player clicks for this compartment (the drawers here all face
            // south, and a block's compartments are arranged from top to bottom)
            const hit = { x: 0.5, y: Math.round((1 - (slot + 0.5) / box.slots) * 100) / 100, z: 1 }
            if (below === undefined || item.count < below) slots.push({ x: box.x, y: box.y, z: box.z, slot, id: item.id, meta: item.meta, name: item.name, count: item.count, room: Math.max(0, 2048 - item.count), front: 'south', hit })
          })
          // Empty compartments without an item assigned (only listed when not filtering by count)
          if (below === undefined) for (let slot = box.items.length; slot < box.slots; slot++) slots.push({ x: box.x, y: box.y, z: box.z, slot, empty: true })
        }
        const offset = Math.max(0, typeof p.offset === 'number' ? p.offset : 0)
        const limit = Math.max(1, Math.min(500, typeof p.limit === 'number' ? p.limit : 200))
        return {
          ...(here.kind === 'drawer_controller' ? { controller: at } : {}),
          drawers: managed.length,
          slotsTotal,
          slotsUsed,
          slots: slots.slice(offset, offset + limit),
          total: slots.length,
          offset,
        }
      }
      case 'world.player': {
        const name = String(p.name ?? '')
        const view = this.playerView(name)
        if (!view) throw new RpcError('not_found', `player ${name} is not online`)
        return { name: this.players.find((pl) => pl.name.toLowerCase() === name.toLowerCase())!.name, isBot: false, ...view }
      }
      case 'item.search': {
        this.requireRecipes()
        const query = String(p.query ?? '').trim().toLowerCase()
        if (query.length < 2) throw new RpcError('bad_request', 'query needs at least two characters')
        const limit = Math.max(1, Math.min(40, typeof p.limit === 'number' ? p.limit : 12))
        const words = query.split(/\s+/)
        // The name or id contains every word of query; an exact name comes first, then names that begin with it, and
        // those that can be made come before those that can't
        const hits = this.recipeBook
          .filter((e) => words.every((w) => e.name.toLowerCase().includes(w) || e.id.toLowerCase().includes(w)))
          .map((e) => {
            const lower = e.name.toLowerCase()
            const made = (e.crafting?.length ?? 0) + (e.machines?.length ?? 0) + (e.smeltedFrom?.length ?? 0) > 0
            return { e, score: (lower === query ? 0 : (lower.startsWith(query) ? 1000 : 2000) + lower.length) + (made ? 0 : 500) }
          })
          .sort((a, b) => a.score - b.score)
          .slice(0, limit)
        return {
          items: hits.map(({ e }) => ({
            id: e.id,
            meta: e.meta,
            name: e.name,
            recipes: { crafting: e.crafting?.length ?? 0, machine: e.machines?.length ?? 0, smelting: e.smeltedFrom?.length ?? 0 },
            ...(e.ores && e.ores.length > 0 ? { ores: e.ores } : {}),
          })),
        }
      }
      case 'recipe.find': {
        this.requireRecipes()
        const meta = typeof p.meta === 'number' ? Math.max(0, p.meta) : 0
        const entry = this.recipeEntry(p.id, meta)
        if (!entry) throw new RpcError('not_found', `no such item is known: ${String(p.id)}/${meta}; item.search finds ids`)
        // A bot that is given has to be online, and the ingredients have how many of each it carries
        const bot = p.bot !== undefined ? this.onlineBot(p.bot) : undefined
        const craftingLimit = Math.max(0, Math.min(12, typeof p.crafting === 'number' ? p.crafting : 4))
        const machineLimit = Math.max(0, Math.min(24, typeof p.machines === 'number' ? p.machines : 8))
        const filter = typeof p.machine === 'string' && p.machine.trim().length > 0 ? p.machine.trim().toLowerCase() : undefined
        const crafting = (entry.crafting ?? []).slice(0, craftingLimit).map((r, index) =>
          r.unreadable
            ? { index, gives: r.gives, unreadable: true }
            : { index, gives: r.gives, grid: r.grid, ingredients: r.ingredients.map((ing) => this.ingredientJson(ing, ing.count, bot)) },
        )
        // Two of each kind of machine are listed first; with machine only those of that kind
        const all = [...(entry.machines ?? [])].sort((a, b) => Number(a.eut) - Number(b.eut) || Number(a.seconds) - Number(b.seconds))
        const perMachine: Record<string, number> = {}
        for (const m of all) perMachine[String(m.machine)] = (perMachine[String(m.machine)] ?? 0) + 1
        const shown: Record<string, number> = {}
        const machines: Json[] = []
        for (const m of all) {
          const name = String(m.machine)
          if (machines.length >= machineLimit) break
          if (filter !== undefined && !name.toLowerCase().includes(filter)) continue
          if (filter === undefined && (shown[name] = (shown[name] ?? 0) + 1) > 2) continue
          machines.push(m)
        }
        return {
          item: { id: entry.id, meta: entry.meta, name: entry.name },
          crafting,
          machines,
          ...(all.length > 0 ? { machineRecipeCounts: perMachine } : {}),
          ...(entry.smeltedFrom && entry.smeltedFrom.length > 0 ? { smeltedFrom: entry.smeltedFrom.slice(0, 6) } : {}),
          total: { crafting: entry.crafting?.length ?? 0, machines: all.length, smelting: entry.smeltedFrom?.length ?? 0 },
        }
      }
      case 'world.machines': {
        const c = this.center(p)
        const radius = Math.max(1, typeof p.radius === 'number' ? p.radius : 32)
        if (radius > 64) throw new RpcError('too_large', 'radius is limited to 64')
        const want = typeof p.name === 'string' && p.name.trim().length > 0 ? p.name.trim().toLowerCase() : undefined
        const limit = Math.max(1, Math.min(60, typeof p.limit === 'number' ? p.limit : 30))
        // From near to far; with name only those whose name or kind of recipe contains it
        const found = this.machines
          .filter((m) => Math.max(Math.abs(m.x - c.x), Math.abs(m.y - c.y), Math.abs(m.z - c.z)) <= radius)
          .filter((m) => want === undefined || `${m.name} ${m.recipes}`.toLowerCase().includes(want))
          .map((m) => ({ ...describeMachine(m), dist: Math.round(Math.hypot(m.x - c.x, m.y - c.y, m.z - c.z) * 10) / 10 }))
          .sort((a, b) => a.dist - b.dist)
        return { machines: found.slice(0, limit), total: found.length }
      }
      case 'world.stock': {
        const c = this.center(p)
        const wanted = Array.isArray(p.items) ? (p.items as Json[]) : []
        if (wanted.length === 0 || wanted.length > 24) throw new RpcError('bad_request', 'items must list 1 to 24 items')
        const radius = Math.max(1, typeof p.radius === 'number' ? p.radius : 32)
        if (radius > 64) throw new RpcError('too_large', 'radius is limited to 64')
        const near = this.containers.filter((box) => Math.max(Math.abs(box.x - c.x), Math.abs(box.y - c.y), Math.abs(box.z - c.z)) <= radius)
        const items = wanted.map((want) => {
          const ore = typeof want.ore === 'string' ? want.ore : undefined
          const id = String(want.id ?? '')
          const meta = typeof want.meta === 'number' ? want.meta : undefined
          const matches = (i: { id: string; meta: number }) => (ore !== undefined ? this.hasOre(i, ore) : i.id === id && (meta === undefined || i.meta === meta))
          const places: (Json & { count: number })[] = near
            .map((box) => ({ box, found: box.items.filter((i) => matches(i) && i.count > 0) }))
            .filter((x) => x.found.length > 0)
            .map(({ box, found }) => ({
              x: box.x,
              y: box.y,
              z: box.z,
              container: box.name,
              ...(box.kind ? { kind: box.kind } : {}),
              count: found.reduce((n, i) => n + i.count, 0),
              // For a search by ore dictionary name or without meta, say which kinds this place has
              ...(ore !== undefined || meta === undefined ? { items: found.slice(0, 4).map((i) => ({ id: i.id, meta: i.meta, count: i.count, name: i.name })) } : {}),
            }))
            .sort((a, b) => b.count - a.count)
          // Covers on a machine's sides that hold items: what is in them counts as stock too, and that place has
          // kind:"cover", the cover's name and the side
          for (const m of this.machines) {
            if (Math.max(Math.abs(m.x - c.x), Math.abs(m.y - c.y), Math.abs(m.z - c.z)) > radius) continue
            for (const cover of m.covers ?? []) {
              const found = (cover.items ?? []).filter((i) => matches(i) && i.count > 0)
              if (found.length === 0) continue
              places.push({
                x: m.x,
                y: m.y,
                z: m.z,
                container: m.name,
                kind: 'cover',
                cover: cover.name,
                side: cover.side,
                count: found.reduce((n, i) => n + i.count, 0),
                ...(ore !== undefined || meta === undefined ? { items: found.slice(0, 4).map((i) => ({ id: i.id, meta: i.meta, count: i.count, name: i.name })) } : {}),
              })
            }
          }
          places.sort((a, b) => b.count - a.count)
          return {
            ...(ore !== undefined ? { ore } : meta === undefined ? { id } : { id, meta }),
            total: places.reduce((n, pl) => n + pl.count, 0),
            places: places.slice(0, 6),
            ...(places.length > 6 ? { morePlaces: places.length - 6 } : {}),
          }
        })
        return { items, containersLookedInto: near.length }
      }
      case 'quest.progress': {
        // Who completed which quests. The brain has the quests' content itself (local packdata), so there are only
        // ids here.
        this.quests()
        if (typeof p.player !== 'string' || p.player.length === 0) throw new RpcError('bad_request', 'missing or non-text field: player')
        const key = p.player.toLowerCase()
        const known = this.questProgress.get(key)
        const online = this.players.some((pl) => pl.name.toLowerCase() === key) || [...this.bots.values()].some((b) => b.online && b.name.toLowerCase() === key)
        // A player who was never online isn't an error: no completed quests, with known:false
        if (!known && !online) return { player: p.player, completed: [], known: false }
        const completed = [...(known?.complete ?? [])]
        // Complete, with a reward that hasn't been claimed yet
        const withReward = new Set(this.quests().filter((q) => q.rewards.length > 0).map((q) => q.id))
        return { player: p.player, completed, unclaimed: completed.filter((id) => withReward.has(id) && !known?.claimed.has(id)) }
      }
      case 'quest.lines': {
        const book = this.quests()
        const who = this.questPlayer(p.player)
        const lines: Json[] = []
        for (const name of new Set(book.map((q) => q.line))) {
          const inLine = book.filter((q) => q.line === name)
          const states = inLine.map((q) => this.questState(q, who))
          lines.push({
            name,
            quests: inLine.length,
            // complete / available only when player is given
            ...(who ? { complete: states.filter((st) => st?.startsWith('complete')).length, available: states.filter((st) => st === 'available').length } : {}),
          })
        }
        return { lines, quests: book.length }
      }
      case 'quest.search': {
        const book = this.quests()
        const state = typeof p.state === 'string' ? p.state : undefined
        if (state !== undefined && !['available', 'complete', 'locked'].includes(state)) throw new RpcError('bad_request', 'state must be available, complete or locked')
        const who = this.questPlayer(p.player)
        if (state !== undefined && !who) throw new RpcError('bad_request', 'state needs a player')
        const words = typeof p.query === 'string' && p.query.trim().length > 0 ? p.query.trim().toLowerCase().split(/\s+/) : []
        const line = typeof p.line === 'string' ? p.line.trim().toLowerCase() : undefined
        const limit = Math.max(1, Math.min(60, typeof p.limit === 'number' ? p.limit : 20))
        const hits: { q: MockQuest; st: string | undefined; score: number }[] = []
        for (const q of book) {
          if (line !== undefined && !q.line.toLowerCase().includes(line)) continue
          const st = this.questState(q, who)
          if (state !== undefined && !st?.startsWith(state)) continue
          const title = q.name.toLowerCase()
          const text = q.description.toLowerCase()
          if (!words.every((w) => title.includes(w) || text.includes(w))) continue
          // Words that only occur in the description rank lower than those in the title
          hits.push({ q, st, score: words.filter((w) => !title.includes(w)).length * 10 + (words.length > 0 ? Math.floor(title.length / 8) : 0) })
        }
        hits.sort((a, b) => a.score - b.score)
        return {
          quests: hits.slice(0, limit).map(({ q, st }) => ({ id: q.id, name: q.name, line: q.line, ...(st !== undefined ? { state: st } : {}) })),
          total: hits.length,
        }
      }
      case 'quest.get': {
        const book = this.quests()
        const id = String(p.id ?? '').trim().toLowerCase()
        if (!/^[0-9a-f]{1,12}$/.test(id) && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) throw new RpcError('bad_request', `not a quest id: ${String(p.id)}`)
        const q = book.find((x) => x.id === id)
        if (!q) throw new RpcError('not_found', `there is no quest with id ${String(p.id)}`)
        const who = this.questPlayer(p.player)
        const done = who ? who.complete.has(q.id) : undefined
        const st = this.questState(q, who)
        return {
          id: q.id,
          name: q.name,
          line: q.line,
          description: q.description,
          ...(st !== undefined ? { state: st } : {}),
          requires: q.requires
            .map((r) => book.find((x) => x.id === r))
            .filter((r): r is MockQuest => r !== undefined)
            .map((r) => ({ id: r.id, name: r.name, ...(who ? { complete: who.complete.has(r.id) } : {}) })),
          // Simplified here: when the quest is complete, each of its tasks counts as complete
          tasks: q.tasks.map((t) => ({ type: t.type, ...(done !== undefined ? { complete: done } : {}), ...t })),
          rewards: q.rewards,
        }
      }
      case 'blueprint.list':
        return {
          blueprints: [...this.blueprints.values()]
            .sort((a, b) => a.name.localeCompare(b.name))
            .map((b) => ('error' in b ? { name: b.name, error: b.error } : { name: b.name, ...describeBlueprint(b) })),
          folder: BLUEPRINT_FOLDER,
        }
      case 'blueprint.read': {
        const name = blueprintName(p.name)
        const file = this.blueprints.get(name)
        if (!file) throw new RpcError('bad_request', `there is no blueprint named "${name}"; blueprint.list shows the ones there are`)
        if ('error' in file) throw new RpcError('bad_request', `blueprint "${name}": ${file.error}`)
        return readBlueprintAnswer(file, p)
      }
      case 'blueprint.check': {
        const plan = this.blueprintPlan(p)
        // A bot that is given has to be online, and materials has how many of each it carries
        const bot = p.bot !== undefined ? this.onlineBot(p.bot) : undefined
        return this.surveyBlueprint(plan, bot, p.layers !== false)
      }
      case 'blueprint.put': {
        const name = blueprintName(p.name)
        if (typeof p.data !== 'string') throw new RpcError('bad_request', 'missing or non-text field: data')
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(p.data)) throw new RpcError('bad_request', 'data must be the file in base64')
        const bytes = Buffer.from(p.data, 'base64')
        if (bytes.length > BLUEPRINT_MAX_BYTES) throw new RpcError('bad_request', `the file is larger than ${BLUEPRINT_MAX_BYTES / 1024} KiB`)
        const blueprint = readSchematic(name, bytes)
        this.blueprints.set(name, blueprint)
        return { name, ...describeBlueprint(blueprint) }
      }
      case 'blueprint.remove':
        return { removed: this.blueprints.delete(blueprintName(p.name)) }
      case 'world.entities': {
        const c = this.center(p)
        const entities = [
          ...[...this.bots.values()].filter((b) => b.online).map((b) => ({ type: 'player', name: b.name, pos: b.pos, dist: Math.hypot(b.pos.x - c.x, b.pos.z - c.z) })),
          ...this.players.map((pl) => ({ type: 'player', name: pl.name, pos: pl.pos, dist: Math.hypot(pl.pos.x - c.x, pl.pos.z - c.z) })),
          { type: 'mob', name: 'Dirt Creeper', pos: { x: 20.5, y: 64, z: 5.5 }, dist: 12 },
          { type: 'item', name: 'Dirt', pos: { x: 11, y: 64, z: -2 }, dist: 1.5, item: { id: 'minecraft:dirt', meta: 0, count: 3, name: 'Dirt' } },
        ]
        return { entities, total: entities.length }
      }
      case 'bot.list':
        return {
          bots: [...this.bots.values()].map((b) => (b.online ? { name: b.name, online: true, dim: b.dim, block: this.blockOf(b), task: b.task } : { name: b.name, online: false })),
        }
      case 'bot.spawn': {
        const name = String(p.name ?? '')
        if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) throw new RpcError('bad_request', 'invalid bot name')
        // The same name as a real person who has played on this server: in offline mode the name is the identity, and
        // it would take over that person's save
        if (this.players.some((pl) => pl.name.toLowerCase() === name.toLowerCase())) {
          throw new RpcError('denied', `${name} is the name of a real player on this server`)
        }
        const skin = p.skin as Json | undefined
        if (skin !== undefined && (typeof skin?.value !== 'string' || typeof skin?.signature !== 'string')) {
          throw new RpcError('bad_request', 'skin needs both value and signature')
        }
        const bot = this.bots.get(name) ?? this.addBot(name, false)
        // The real mod: a bot that is online can't be spawned again
        if (bot.online) throw new RpcError('bad_request', `bot is already online: ${name}`)
        if (skin !== undefined) bot.skin = { value: String(skin.value), signature: String(skin.signature) }
        if (typeof p.x === 'number' && typeof p.y === 'number' && typeof p.z === 'number') bot.pos = { x: p.x + 0.5, y: p.y, z: p.z + 0.5 }
        bot.online = true
        bot.health = 20
        // The welcome messages arrive before bot.spawned
        for (const text of JOIN_MESSAGES) this.emit('bot.message', { bot: name, text })
        this.emit('bot.spawned', { bot: name })
        return this.statusOf(bot)
      }
      // As with the real mod: the same player (uuid unchanged); when online it goes offline and online again, the
      // task is interrupted and the queue cancelled, with the events before the response
      case 'bot.profile': {
        const bot = this.bot(p.bot)
        const name = p.name === undefined ? undefined : String(p.name)
        if (name !== undefined && !/^[A-Za-z0-9_]{1,16}$/.test(name)) throw new RpcError('bad_request', 'invalid bot name')
        const skin = p.skin as Json | null | undefined
        if (skin !== undefined && skin !== null && (typeof skin.value !== 'string' || typeof skin.signature !== 'string')) {
          throw new RpcError('bad_request', 'skin needs both value and signature')
        }
        if (name === undefined && skin === undefined) throw new RpcError('bad_request', 'give name, skin or both')
        const renamed = name !== undefined && name !== bot.name
        if (renamed) {
          const other = this.bots.get(name)
          if (other && other !== bot) throw new RpcError('denied', `another bot is named ${other.name}`)
          if (this.players.some((pl) => pl.name.toLowerCase() === name.toLowerCase())) throw new RpcError('denied', `a player named ${name} is online`)
        }
        const reskinned = skin === null ? bot.skin !== undefined : skin !== undefined && (skin.value !== bot.skin?.value || skin.signature !== bot.skin?.signature)
        if (!renamed && !reskinned) return this.statusOf(bot)
        const was = bot.name
        const rejoin = bot.online
        if (rejoin) {
          const reason = renamed ? `rejoining as ${name}` : 'rejoining with another skin'
          this.interrupt(bot, `the bot went offline: ${reason}`)
          for (const t of bot.queue.splice(0)) this.finalize(bot, t, 'canceled', {})
          this.screens.delete(bot.name)
          this.emit('bot.despawned', { bot: was, reason, rejoin: true })
        }
        if (renamed) {
          this.bots.delete(was)
          bot.name = name
          this.bots.set(name, bot)
        }
        if (reskinned) {
          if (skin) bot.skin = { value: String(skin.value), signature: String(skin.signature) }
          else delete bot.skin
        }
        if (rejoin) {
          for (const text of JOIN_MESSAGES) this.emit('bot.message', { bot: bot.name, text })
          this.emit('bot.spawned', { bot: bot.name, ...(renamed ? { was } : {}) })
        }
        return this.statusOf(bot)
      }
      case 'bot.despawn': {
        const bot = this.onlineBot(p.bot)
        this.interrupt(bot, 'the bot went offline')
        bot.online = false
        this.emit('bot.despawned', { bot: bot.name, reason: 'despawned' })
        return {}
      }
      case 'bot.remove': {
        const bot = this.bot(p.bot)
        if (bot.online) throw new RpcError('bad_request', `bot is online: ${bot.name}`)
        this.bots.delete(bot.name)
        return {}
      }
      case 'screen.open':
        return this.screenOpen(this.onlineBot(p.bot), p)
      case 'screen.look':
        return this.screenLook(this.onlineBot(p.bot))
      case 'screen.click':
        return this.screenClick(this.onlineBot(p.bot), p)
      case 'screen.press':
        return this.screenPress(this.onlineBot(p.bot), p)
      case 'screen.set':
        return this.screenSet(this.onlineBot(p.bot), p)
      case 'screen.close': {
        const bot = this.onlineBot(p.bot)
        const open = this.screens.get(bot.name)
        // What is still held on the cursor goes back into the inventory
        if (open?.cursor) putInInventory(bot, open.cursor, open.cursor.count)
        this.screens.delete(bot.name)
        return {}
      }
      case 'bot.status':
        return this.statusOf(this.bot(p.bot))
      case 'bot.configure': {
        const bot = this.bot(p.bot)
        Object.assign(bot.settings, (p.settings ?? {}) as Json)
        return { settings: bot.settings }
      }
      case 'bot.chat': {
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
      }
      case 'waypoint.share': {
        const bot = this.onlineBot(p.bot)
        if (!this.waypointSharing) throw new RpcError('not_found', 'this server has no Share Where I am mod, so a waypoint cannot be shared; say the coordinates in chat')
        const note = String(p.note ?? '')
        const sent = { name: String(p.name), x: Number(p.x), y: Number(p.y), z: Number(p.z), dim: typeof p.dim === 'number' ? p.dim : bot.dim, ...(note.length > 0 ? { note } : {}) }
        // The mod passes it on to the clients; the body hears it on its way in, the bot's own included
        this.emit('waypoint', { kind: 'share', player: bot.name, uuid: `uuid-${bot.name}`, isBot: true, ...sent })
        return sent
      }
      case 'bot.command':
        return { output: this.command(this.onlineBot(p.bot), String(p.command ?? '')) }
      case 'bot.tell': {
        const bot = this.onlineBot(p.bot)
        const to = [...this.bots.values()].find((b) => b !== bot && b.name.toLowerCase() === String(p.to).toLowerCase())
        if (!to) throw new RpcError('not_found', `no other bot is named ${String(p.to)}`)
        if (!to.online) throw new RpcError('offline', `${to.name} is not in the game`)
        this.emit('whisper', { bot: to.name, from: bot.name, message: String(p.message), isBot: true })
        return { output: [`You whisper to ${to.name}: ${String(p.message)}`] }
      }
      case 'bot.look':
        this.onlineBot(p.bot)
        return {}
      case 'bot.drop':
        this.onlineBot(p.bot)
        return { dropped: 0 }
      case 'bot.keys':
        return { keys: MOCK_KEYS, clientOnly: [MOCK_CLIENT_ONLY] }
      case 'quest.submit':
        return this.questPress(this.onlineBot(p.bot), p, 'submit')
      case 'quest.check':
        return this.questPress(this.onlineBot(p.bot), p, 'check')
      case 'quest.choose':
        return this.questPress(this.onlineBot(p.bot), p, 'choose')
      case 'quest.claim':
        return this.questPress(this.onlineBot(p.bot), p, 'claim')
      case 'bot.key':
        return this.pressKey(this.onlineBot(p.bot), p)
      case 'bot.probe': {
        const bot = this.onlineBot(p.bot)
        const block = this.blockAt(this.num(p, 'x'), this.num(p, 'y'), this.num(p, 'z'))
        if (block.loaded === false || block.air === true) return { ...block, canDig: false, digTicks: 0, toolSlot: -1, inReach: true, candidates: [] }
        // Stone needs a Tinkers' pickaxe; dirt and grass can be dug by hand and faster with a shovel; GregTech
        // machine casings need a wrench (the tool class they name themselves is wrench, level 2)
        const stone = block.id === 'minecraft:stone'
        const casing = typeof block.id === 'string' && block.id.startsWith('gregtech:gt.blockcasings')
        const needs = casing ? { tool: 'wrench', level: 2, toolRequired: true } : stone ? { tool: 'pickaxe', level: 0, toolRequired: true } : { tool: 'shovel', level: 0, toolRequired: false }
        const levelOf = (id: string): number => (id === 'TConstruct:pickaxe' ? (needs.tool === 'pickaxe' ? 3 : -1) : id === 'TConstruct:shovel' ? (needs.tool === 'shovel' ? 3 : -1) : id === MOCK_WRENCH ? 3 : -1)
        const candidates = [
          { slot: -1, item: 'hand', harvest: !stone && !casing, strength: 0.05, ticks: stone || casing ? 0 : 18 },
          ...bot.inventory
            .filter((i) => i.id.startsWith('TConstruct:') || i.id === MOCK_WRENCH)
            .map((i) => {
              const right = casing ? i.id === MOCK_WRENCH : stone ? i.id === 'TConstruct:pickaxe' : i.id === 'TConstruct:shovel'
              const harvest = casing ? right : stone ? i.id === 'TConstruct:pickaxe' : true
              return { slot: i.slot, item: `${i.id}:${i.meta}`, harvest, strength: right ? 0.4 : harvest ? 0.05 : 0, ticks: right ? (stone ? 8 : 3) : harvest ? 18 : 0, level: levelOf(i.id) }
            }),
        ]
        const usable = candidates.filter((c) => c.harvest && c.ticks > 0).sort((a, b) => a.ticks - b.ticks)
        const best = usable[0]
        return { ...block, canDig: best !== undefined, digTicks: best?.ticks ?? 0, toolSlot: best?.slot ?? -1, inReach: true, needs, candidates }
      }
      case 'task.start':
        return this.taskStart(p, after)
      case 'task.cancel': {
        const bot = this.bot(p.bot)
        let ids: string[] = []
        if (typeof p.id === 'string') {
          const queued = bot.queue.find((t) => t.id === p.id)
          if (queued) {
            bot.queue = bot.queue.filter((t) => t !== queued)
            this.finalize(bot, queued, 'canceled', {})
            ids = [queued.id]
          } else if (bot.task?.id === p.id) {
            ids = [bot.task.id]
            this.endTask(bot, bot.task, 'canceled', {})
          }
        } else {
          ids = this.cancelAll(bot)
        }
        // The "task cancelled" events were already sent above, and the response comes after them
        return { canceled: ids.length, ids }
      }
      case 'task.list': {
        const bot = this.bot(p.bot)
        return { active: bot.task, queue: bot.queue, recent: bot.recent.slice(0, 10) }
      }
      case 'squad.list':
      case 'squad.start':
      case 'squad.stop': {
        if (!this.managesBrains) throw new RpcError('unknown_method', `unknown method: ${method}`)
        return this.squad.handle(method, p, typeof this.helloExtra.role === 'string' ? this.helloExtra.role : undefined)
      }
      case 'brain.ready': {
        if (!this.managesBrains) throw new RpcError('unknown_method', `unknown method: ${method}`)
        const panel = p.panel as Json | undefined
        if (typeof p.name !== 'string' || typeof panel?.host !== 'string' || typeof panel.port !== 'number') throw new RpcError('bad_request', 'name and panel {host, port} are required')
        return {}
      }
      default:
        throw new RpcError('unknown_method', `unknown method: ${method}`)
    }
  }

  /** Runs a command as the bot. The echo is both in output and sent as a bot.message event (before the response). */
  /** Too much speaking and too many commands in a short time: refused (a real server would kick it for spamming). */
  private throttle(bot: MockBot): void {
    const now = Date.now()
    const recent = (this.chatTimes.get(bot.name) ?? []).filter((t) => now - t < CHAT_BURST_WINDOW_MS)
    if (recent.length >= CHAT_BURST) {
      this.chatTimes.set(bot.name, recent)
      throw new RpcError('denied', 'too many chat lines and commands in a short time; try again in a few seconds')
    }
    recent.push(now)
    this.chatTimes.set(bot.name, recent)
  }

  private command(bot: MockBot, command: string): string[] {
    const words = command.trim().split(/\s+/)
    const [verb = '', ...args] = words
    if (command.length > COMMAND_MAX_CHARS) throw new RpcError('bad_request', 'the command is too long for a chat line')
    // A command has to begin with all words of an entry on the allow list
    const allowed = ALLOWED_COMMANDS.some((entry) => {
      const parts = entry.split(' ')
      return parts.every((w, i) => words[i] === w)
    })
    if (!allowed) throw new RpcError('denied', `command is not on the bot allow list: ${words.slice(0, 2).join(' ')}`)
    this.throttle(bot)
    this.commandLog.push({ bot: bot.name, command })
    const output: string[] = []
    if (verb === 'team' && args[0] === 'join' && args[1]) {
      if (this.teamInvites.get(args[1]) === bot.name) output.push(`Joined team '${args[1]}'`)
      else output.push(`Team '${args[1]}' not found!`)
    }
    if (verb === 'sethome' && args[0]) {
      if (!bot.homes.includes(args[0])) bot.homes.push(args[0])
      output.push(`Home '${args[0]}' set!`)
    } else if (verb === 'home' && args[0] === 'list') {
      output.push(`${bot.name}: ${bot.homes.length} / 99: ${bot.homes.join(', ')}`)
    } else if (verb === 'delhome' && args[0]) {
      const had = bot.homes.includes(args[0])
      bot.homes = bot.homes.filter((h) => h !== args[0])
      output.push(had ? `Home '${args[0]}' deleted!` : `Unknown Home: '${args[0]}'!`)
    } else if ((verb === 'tell' || verb === 'msg' || verb === 'w') && args[0]) {
      const target = args[0]
      const text = args.slice(1).join(' ')
      const otherBot = [...this.bots.values()].find((b) => b.online && b.name === target)
      if (otherBot || this.players.some((pl) => pl.name === target)) {
        if (otherBot) this.emit('whisper', { bot: otherBot.name, from: bot.name, message: text })
        output.push(`You whisper to ${target}: ${text}`)
      } else {
        output.push('That player cannot be found')
      }
    } else if (verb === 'homes') {
      output.push('Unknown command at position 0: <--[HERE]')
    }
    for (const text of output) this.emit('bot.message', { bot: bot.name, text })
    return output
  }

  // ── Tasks ──

  private taskStart(p: Json, after: (() => void)[]): unknown {
    const bot = this.bot(p.bot)
    if (!bot.online) throw new RpcError('offline', `bot is offline: ${bot.name}`)
    const spec = (p.task ?? {}) as Json
    const type = String(spec.type ?? '')
    if (!TASK_TYPES.has(type)) throw new RpcError('bad_request', `unknown task type: ${type}`)
    if (type === 'goto') {
      this.num(spec, 'x')
      this.num(spec, 'z')
    }
    if (type === 'process') {
      if (positions(spec.machine).length === 0) throw new RpcError('bad_request', 'missing or non-numeric field: machine')
      const inputs = Array.isArray(spec.inputs) ? (spec.inputs as Json[]) : []
      if (inputs.length === 0 || inputs.length > 9) throw new RpcError('bad_request', 'inputs must list 1 to 9 items')
      if (inputs.some((i) => typeof i.count !== 'number' || i.count <= 0)) throw new RpcError('bad_request', 'each input needs a count')
    }
    if (type === 'use') {
      // Holds item (without it an empty hand, and then on is required); which side to click, where on it and how many
      // times can be given
      const item = spec.item as Json | undefined
      if (item !== undefined && (item === null || typeof item !== 'object' || typeof item.id !== 'string')) throw new RpcError('bad_request', 'item must be {id, meta?}')
      if (item === undefined && positions(spec.on).length === 0) throw new RpcError('bad_request', 'an empty hand needs a block to click: give on')
      if (spec.side !== undefined && !['down', 'up', 'north', 'south', 'west', 'east'].includes(String(spec.side))) throw new RpcError('bad_request', 'side must be one of down, up, north, south, west, east')
      if (spec.times !== undefined && (typeof spec.times !== 'number' || spec.times < 1 || spec.times > 64)) throw new RpcError('bad_request', 'times must be 1 to 64')
    }
    if (type === 'hold' && (typeof spec.ticks !== 'number' || spec.ticks < 1 || spec.ticks > 1200)) {
      throw new RpcError('bad_request', 'ticks is how long to hold the keys: 1 to 1200 (20 make a second)')
    }
    if ((type === 'deposit' || type === 'withdraw') && (spec.container as Json | undefined)?.item !== undefined) {
      // A carried bag as the container: {item:{id, meta?}}; storing in it requires a list of what to store
      const item = (spec.container as Json).item as Json | null
      if (item === null || typeof item !== 'object' || typeof item.id !== 'string') throw new RpcError('bad_request', 'container.item must be {id, meta?}')
      if (type === 'deposit' && !(Array.isArray(spec.items) && spec.items.length > 0)) throw new RpcError('bad_request', 'items must list what goes into the bag')
    }
    if (type === 'craft' && spec.grid !== undefined) {
      // The form in which the caller gives the layout: the 9 cells of the 3×3, row by row
      if (!Array.isArray(spec.grid) || spec.grid.length !== 9) throw new RpcError('bad_request', 'grid must list the 9 cells of a 3x3 grid, row by row')
      if (spec.grid.every((cell) => cell === null)) throw new RpcError('bad_request', 'the grid is empty')
    } else if (type === 'craft' && !this.recipeBook.some((e) => e.id === spec.id)) {
      throw new RpcError('bad_request', `unknown item id: ${String(spec.id)}`)
    }
    if (type === 'blueprint') {
      // As with the real mod: wrong arguments, no such blueprint and an area beyond 64×64 columns are all refused
      // with bad_request at the start
      const plan = this.blueprintPlan(spec)
      const wide = plan.x2 - plan.x1 + 1
      const deep = plan.z2 - plan.z1 + 1
      if (wide > BLUEPRINT_MAX_SIDE || deep > BLUEPRINT_MAX_SIDE) {
        throw new RpcError(
          'bad_request',
          `one task works on at most ${BLUEPRINT_MAX_SIDE}x${BLUEPRINT_MAX_SIDE} columns and this covers ${wide}x${deep}; give x1, x2, z1, z2 to take it a part at a time`,
        )
      }
    }
    if (p.mode === 'append' && bot.task && bot.queue.length >= MAX_QUEUE) {
      throw new RpcError('too_large', `at most ${MAX_QUEUE} tasks may wait in the queue`)
    }
    const task: MockTask = {
      id: `t${this.nextTask++}`,
      type,
      params: { ...spec },
      // The response always says queued; a task.update with running is sent when it really starts
      state: 'queued',
      progress: { done: 0, total: 100, phase: '', note: '' },
      createdAt: Date.now(),
    }
    let replaced: string[] = []
    if (p.mode === 'append') {
      if (bot.task) {
        bot.queue.push(task)
      } else {
        bot.task = task
        after.push(() => this.run(bot, task))
      }
    } else {
      // The canceled events of tasks that are replaced are sent before the response
      replaced = this.cancelAll(bot)
      bot.task = task
      after.push(() => this.run(bot, task))
    }
    return { task: { ...task }, replaced }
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
    bot.task = task
    const p = task.params

    // A task bound to fail from the start. The real mod then sends two task.updates with failed in a row, the first
    // without finishedAt.
    const doomed = this.failsAtOnce(bot, task)
    if (doomed) {
      task.state = 'failed'
      task.startedAt = Date.now()
      task.error = doomed.error
      task.result = doomed.result
      this.emit('task.update', { bot: bot.name, task: { ...task } })
      this.endTask(bot, task, 'failed', doomed)
      return
    }
    this.markRunning(bot, task)

    if (task.type === 'home') {
      const name = String(p.name ?? '')
      if (!bot.homes.includes(name)) {
        const message = `Unknown Home: '${name}'!`
        this.emit('bot.message', { bot: bot.name, text: message })
        this.endTask(bot, task, 'failed', { error: { code: 'invalid', message }, result: { dim: bot.dim, block: this.blockOf(bot) } })
        return
      }
    }
    if (task.type === 'withdraw' || task.type === 'deposit') {
      const at = (p.container ?? {}) as Json
      // The container is a position or "the GUI that opens when right-clicking with this carried item" (a carried
      // bag)
      const opener = at.item as { id: string; meta?: number } | undefined
      let box: { items: { id: string; meta: number; count: number; name: string }[]; kind?: string; slots?: number } | undefined
      if (opener) {
        if (!bot.inventory.some((i) => i.id === opener.id && (typeof opener.meta !== 'number' || i.meta === opener.meta))) {
          this.endTask(bot, task, 'failed', { error: { code: 'no_material', message: 'the bot carries no such item to open' } })
          return
        }
        const inside = this.bags.get(opener.id)
        if (!inside) {
          this.endTask(bot, task, 'failed', { error: { code: 'invalid', message: 'using that item opened no screen; it may be something to place or to wear instead' } })
          return
        }
        box = { items: inside }
      } else if (typeof at.side === 'string') {
        // Clicking that side (while sneaking) opens the GUI of the cover on it, for storing and retrieving there.
        // When not sneaking, or when the side has no cover that holds items, there is no GUI to use
        const owner = this.machines.find((m) => m.x === at.x && m.y === at.y && m.z === at.z)
        const cover = at.sneak === true ? owner?.covers?.find((cv) => cv.side === at.side && cv.slots !== undefined) : undefined
        if (!cover) {
          this.endTask(bot, task, 'failed', { error: { code: 'invalid', message: `clicking the ${String(at.side)} face${at.sneak === true ? ' while sneaking' : ''} opened no screen that holds items` } })
          return
        }
        box = { items: (cover.items ??= []), kind: 'machine', slots: cover.slots! }
      } else {
        box = this.containers.find((c) => c.x === at.x && c.y === at.y && c.z === at.z)
        // GregTech machine: storing puts things into the input slots; retrieving takes only from the output slots by
        // default (process without leave empties them when done, with leave the products stay there), and from the
        // input slots only with fromInputs
        const machine = box ? undefined : this.machines.find((m) => m.x === at.x && m.y === at.y && m.z === at.z)
        if (machine) box = task.type === 'deposit' || p.fromInputs === true ? { items: (machine.inputs ??= []), kind: 'machine', slots: machine.inputSlots } : { items: (machine.outputs ??= []) }
        // A machine the body doesn't know: a GUI with "slots that accept nothing" is a machine's; retrieving takes
        // only from these output slots by default and from the others with fromInputs, and storing puts things into
        // the slots that accept them
        const device = box ? undefined : this.devices.find((d) => d.x === at.x && d.y === at.y && d.z === at.z)
        if (device) {
          this.endTask(bot, task, 'done', { result: task.type === 'deposit' ? this.deviceDeposit(bot, device, (Array.isArray(p.items) ? p.items : []) as Json[]) : this.deviceWithdraw(bot, device, (Array.isArray(p.items) ? p.items : []) as Json[], p.fromInputs === true) })
          return
        }
      }
      if (!box) {
        this.endTask(bot, task, 'failed', { error: { code: 'invalid', message: 'there is no container at that position' } })
        return
      }
      if (task.type === 'deposit') {
        // Things really move from the inventory into the container. Without items: everything but tools (with
        // durability), food and keep; the bag itself isn't put into itself
        const keep = new Set((Array.isArray(p.keep) ? p.keep : []) as string[])
        const isBag = (i: MockItem): boolean => opener !== undefined && i.id === opener.id
        const wanted: Json[] = Array.isArray(p.items)
          ? (p.items as Json[])
          : bot.inventory.filter((i) => i.durability === undefined && this.usable.get(i.id)?.food === undefined && !keep.has(i.id)).map((i) => ({ id: i.id, meta: i.meta }))
        let moved = 0
        let full = false
        for (const want of wanted) {
          const fits = (i: MockItem): boolean => i.id === want.id && (typeof want.meta !== 'number' || i.meta === want.meta) && !isBag(i)
          const have = bot.inventory.filter(fits).reduce((n, i) => n + i.count, 0)
          for (const got of takeItems(bot.inventory, fits, typeof want.count === 'number' ? want.count : have)) {
            const stack = box.items.find((i) => i.id === got.id && i.meta === got.meta)
            // Drawers accept only the kinds they already hold, or take the item into a compartment without one
            // assigned
            if (!stack && (box.kind === 'drawers' || box.kind === 'machine') && box.items.length >= (box.slots ?? 0)) {
              putInInventory(bot, got, got.count)
              full = true
              continue
            }
            if (stack) stack.count += got.count
            else box.items.push(got)
            moved += got.count
          }
        }
        bot.inventory = bot.inventory.filter((i) => i.count > 0)
        const result = { moved, freeSlots: 36 - bot.inventory.length }
        if (full && moved === 0) this.endTask(bot, task, 'failed', { error: { code: 'container_full', message: 'the container has no room for these items' }, result })
        else this.endTask(bot, task, 'done', { result })
        return
      }
      if (task.type === 'withdraw') {
        // Things really move from the chest (or drawers) into the inventory. What the chest is short of is noted in
        // missing, and the task is done all the same
        const missing: Json[] = []
        let moved = 0
        for (const want of (Array.isArray(p.items) ? p.items : []) as Json[]) {
          const fits = (i: { id: string; meta: number }) => i.id === want.id && (typeof want.meta !== 'number' || i.meta === want.meta)
          const have = box.items.filter(fits).reduce((n, i) => n + i.count, 0)
          const count = typeof want.count === 'number' ? want.count : have
          for (const got of takeItems(box.items, fits, count)) {
            putInInventory(bot, got, got.count)
            moved += got.count
          }
          if (have < count) missing.push({ id: want.id, ...(typeof want.meta === 'number' ? { meta: want.meta } : {}), count: count - have })
        }
        // Clear emptied entries in place (what is in a bag and what bags has are the same array)
        for (let n = box.items.length - 1; n >= 0; n--) if (box.items[n]!.count <= 0) box.items.splice(n, 1)
        this.endTask(bot, task, 'done', { result: missing.length > 0 ? { moved, missing } : { moved } })
        return
      }
    }
    if (task.type === 'use') {
      // Takes a carried item into the hand (or an empty hand) and right-clicks: the result reports only visible
      // changes, plus how many clicks and on which side
      const want = p.item as { id: string; meta?: number } | undefined
      const on = positions(p.on)[0]
      const clicks = typeof p.times === 'number' ? p.times : 1
      const clicked = on ? { clicks, side: typeof p.side === 'string' ? p.side : 'north' } : { clicks }
      if (!want) {
        this.clickLog.push({ bot: bot.name, on: on!, ...clicked, ...(p.hit !== undefined ? { hit: p.hit as Json } : {}) })
        this.endTask(bot, task, 'done', { result: { used: 'an empty hand', gained: [], lost: [], ...clicked, health: bot.health, food: bot.food, freeSlots: 36 - bot.inventory.length } })
        return
      }
      const held = bot.inventory.find((i) => i.id === want.id && (typeof want.meta !== 'number' || i.meta === want.meta))
      if (!held) {
        this.endTask(bot, task, 'failed', { error: { code: 'no_material', message: 'the bot carries no such item' } })
        return
      }
      // Right-clicking drawers: the first click stores the stack in hand, and a second right after is a "double
      // click" that stores all of that kind being carried
      const drawer = on ? this.containers.find((box) => box.kind === 'drawers' && box.x === on.x && box.y === on.y && box.z === on.z) : undefined
      if (drawer) {
        const moved = clicks >= 2 ? held.count : Math.min(64, held.count)
        const slot = drawer.items.find((i) => i.id === held.id && i.meta === held.meta)
        if (slot) slot.count += moved
        else drawer.items.push({ id: held.id, meta: held.meta, name: held.name, count: moved })
        held.count -= moved
        bot.inventory = bot.inventory.filter((i) => i.count > 0)
        this.endTask(bot, task, 'done', { result: { used: held.name, gained: [], lost: [{ id: held.id, meta: held.meta, name: held.name, count: moved }], ...clicked, health: bot.health, food: bot.food, freeSlots: 36 - bot.inventory.length } })
        return
      }
      if (on) this.clickLog.push({ bot: bot.name, on, item: held.id, ...clicked, ...(p.hit !== undefined ? { hit: p.hit as Json } : {}) })
      const liquid = on ? this.liquids.get(`${on.x},${on.y},${on.z}`) : undefined
      if (on && liquid) {
        // At a liquid: like the real body, look at its upper surface and right-click, and when the crosshair falls on
        // the block below and nothing happens, use it once more along the line of sight; empty buckets and cells are
        // filled at a source block
        const filledIs = held.id === 'minecraft:bucket' ? { id: `minecraft:${liquid.fluid}_bucket`, meta: 0, name: `${liquid.name} Bucket` } : held.id === 'IC2:itemCellEmpty' && held.meta === 0 ? { id: 'IC2:itemCellEmpty', meta: 1, name: `${liquid.name} Cell` } : undefined
        const before = `${liquid.id}/${liquid.meta}`
        const gained: Json[] = []
        const lost: Json[] = []
        if (filledIs && liquid.meta === 0) {
          held.count -= 1
          lost.push({ id: held.id, meta: held.meta, name: held.name, count: 1 })
          gained.push({ ...filledIs, count: 1 })
          const have = bot.inventory.find((i) => i.id === filledIs.id && i.meta === filledIs.meta)
          if (have) have.count += 1
          else bot.inventory.push({ slot: 35, id: filledIs.id, meta: filledIs.meta, count: 1, name: filledIs.name })
          bot.inventory = bot.inventory.filter((i) => i.count > 0)
          this.liquids.delete(`${on.x},${on.y},${on.z}`)
        }
        const now = this.blockAt(on.x, on.y, on.z)
        const below = this.blockAt(on.x, on.y - 1, on.z)
        this.endTask(bot, task, 'done', {
          result: {
            used: held.name, clicks: 1, lookedAt: 'up',
            liquid: { fluid: liquid.fluid, name: liquid.name, source: liquid.meta === 0 },
            crosshair: { x: on.x, y: on.y - 1, z: on.z, side: 'up', block: `${String(below.id)}/${Number(below.meta ?? 0)}` },
            fluidContainer: filledIs ? { filledIs } : { none: true },
            blockBefore: before, blockNow: `${String(now.id)}/${Number(now.meta ?? 0)}`,
            alsoInAir: 1, looking: { ...on, side: 'up', block: before },
            gained, lost, health: bot.health, food: bot.food, freeSlots: 36 - bot.inventory.length,
          },
        })
        return
      }
      if (on && MOCK_BLOCK_ITEM.test(held.id)) {
        // A block in hand: placed into the cell outside the clicked side (reporting what that cell was before and is
        // now like the real body, with the reason when it wasn't placed)
        const side = typeof p.side === 'string' ? p.side : 'north'
        const d = ({ down: [0, -1, 0], up: [0, 1, 0], north: [0, 0, -1], south: [0, 0, 1], west: [-1, 0, 0], east: [1, 0, 0] } as Record<string, number[]>)[side] ?? [0, 1, 0]
        const cell = { x: on.x + d[0]!, y: on.y + d[1]!, z: on.z + d[2]! }
        const there = this.blockAt(cell.x, cell.y, cell.z)
        const before = `${String(there.id)}/${Number(there.meta ?? 0)}`
        const blockBefore = (() => {
          const b = this.blockAt(on.x, on.y, on.z)
          return `${String(b.id)}/${Number(b.meta ?? 0)}`
        })()
        let notPlaced: string | undefined
        if (there.air !== true) notPlaced = `the cell the block would go into, (${cell.x},${cell.y},${cell.z}), is taken by ${before} "${String(there.name ?? '')}"`
        else if (held.id === 'minecraft:ladder' && side === 'up') notPlaced = `the block's own rule says it cannot stand in (${cell.x},${cell.y},${cell.z}) placed against that face (some blocks need a solid block behind them, or a certain ground)`
        const lost: Json[] = []
        if (notPlaced === undefined) {
          this.changedBlocks.set(`${cell.x},${cell.y},${cell.z}`, { id: held.id, meta: 0, name: held.name })
          held.count -= 1
          lost.push({ id: held.id, meta: held.meta, name: held.name, count: 1 })
          bot.inventory = bot.inventory.filter((i) => i.count > 0)
        }
        const after = this.blockAt(cell.x, cell.y, cell.z)
        const placeCell = { ...cell, before, now: `${String(after.id)}/${Number(after.meta ?? 0)}` }
        this.endTask(bot, task, 'done', {
          result: { used: held.name, ...clicked, blockBefore, blockNow: blockBefore, placeCell, ...(notPlaced ? { notPlaced } : {}), gained: [], lost, health: bot.health, food: bot.food, freeSlots: 36 - bot.inventory.length },
        })
        return
      }
      const effect = this.usable.get(held.id) ?? {}
      const lost: Json[] = []
      if (effect.food !== undefined || effect.wear === true) {
        held.count -= 1
        lost.push({ id: held.id, meta: held.meta, name: held.name, count: 1 })
        if (effect.food !== undefined) bot.food = Math.min(20, bot.food + effect.food)
        bot.inventory = bot.inventory.filter((i) => i.count > 0)
      }
      this.endTask(bot, task, 'done', {
        result: { used: held.name, gained: [], lost, ...(this.bags.has(held.id) ? { openedScreen: true } : {}), ...clicked, health: bot.health, food: bot.food, freeSlots: 36 - bot.inventory.length },
      })
      return
    }
    if (task.type === 'craft') {
      // A recipe that can't be read, missing materials, or no crafting table nearby when one is needed: the real mod
      // fails in the first moment. The grid form (the caller gives the layout) has checks of its own
      const plan = Array.isArray(p.grid) ? this.craftGrid(bot, task, false) : this.craftPlan(bot, task)
      if ('error' in plan && plan.error) {
        this.endTask(bot, task, 'failed', { error: plan.error, result: plan.result })
        return
      }
    }
    if (task.type === 'process' && this.deviceAt(p.machine)) {
      // A machine the body doesn't know: tried as a player would; one that doesn't start (nothing changed inside for
      // 10 seconds) fails on the spot with the ingredients still carried
      const tried = this.processOnDevice(bot, task, this.deviceAt(p.machine)!, false)
      if (tried.error) {
        this.endTask(bot, task, 'failed', tried)
        return
      }
    } else if (task.type === 'process') {
      // Not a machine, ingredients not carried, or the machine didn't start (the real mod waits 3 seconds to see,
      // here it is known at once)
      const plan = this.processPlan(bot, task)
      if ('error' in plan) {
        this.endTask(bot, task, 'failed', plan)
        return
      }
    }
    // Like the real body: with meta, only that kind counts
    const meta = typeof p.meta === 'number' ? p.meta : undefined
    if (task.type === 'fill' && typeof p.item === 'string' && !bot.inventory.some((i) => i.id === p.item && (meta === undefined || i.meta === meta))) {
      this.endTask(bot, task, 'failed', {
        error: { code: 'no_material', message: `out of ${p.item}${meta === undefined ? '' : `:${meta}`}; 1 more needed`, detail: { item: { id: p.item, ...(meta === undefined ? {} : { meta }) }, missing: 1 } },
        result: { removed: 0, placed: 0, freeSlots: 36 - bot.inventory.length },
      })
      return
    }

    if (this.autoFinishMs !== undefined && task.type !== 'follow') {
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        if (bot.task === task) this.completeTask(bot.name)
      }, this.autoFinishMs)
      this.timers.add(timer)
    }
  }

  private failsAtOnce(bot: MockBot, task: MockTask): { error: NonNullable<MockTask['error']>; result: Json } | undefined {
    const p = task.params
    const here = this.blockOf(bot)
    if (task.type === 'goto') {
      const far = Math.round(Math.hypot(Number(p.x) - here.x, Number(p.z) - here.z))
      if (far > MAX_TRAVEL) {
        return { error: { code: 'unreachable', message: `that is ${far} blocks away and the bot walks at most ${MAX_TRAVEL}; teleport closer first` }, result: { block: here } }
      }
    }
    if (task.type === 'give') {
      const target = String(p.player ?? '')
      const present = this.players.some((pl) => pl.name === target) || [...this.bots.values()].some((b) => b.online && b.name === target && b !== bot)
      if (!present) return { error: { code: 'unreachable', message: `${target} is not here` }, result: { dropped: 0 } }
      const wanted = (Array.isArray(p.items) ? p.items : []) as Json[]
      if (!wanted.some((w) => bot.inventory.some((i) => i.id === w.id))) {
        return { error: { code: 'no_material', message: 'the bot carries none of those items' }, result: { dropped: 0 } }
      }
    }
    return undefined
  }

  private finalize(bot: MockBot, task: MockTask, state: 'done' | 'failed' | 'canceled', outcome: { result?: Json; error?: MockTask['error'] }): void {
    task.state = state
    task.finishedAt = Date.now()
    if (outcome.result) task.result = outcome.result
    if (outcome.error) task.error = outcome.error
    if (state === 'done') task.progress = { ...task.progress, done: task.progress.total }
    bot.recent.unshift(task)
    if (bot.recent.length > 10) bot.recent.pop()
    this.emit('task.update', { bot: bot.name, task: { ...task } })
  }

  private endTask(bot: MockBot, task: MockTask, state: 'done' | 'failed' | 'canceled', outcome: { result?: Json; error?: MockTask['error'] }): void {
    if (bot.task === task) bot.task = null
    this.finalize(bot, task, state, outcome)
    const next = bot.queue.shift()
    if (next && bot.online) {
      bot.task = next
      this.run(bot, next)
    }
  }

  /** Cancels the current task and the whole queue and returns the ids cancelled. */
  private cancelAll(bot: MockBot): string[] {
    const ids: string[] = []
    const queued = bot.queue
    bot.queue = []
    if (bot.task) {
      const t = bot.task
      bot.task = null
      this.finalize(bot, t, 'canceled', {})
      ids.push(t.id)
    }
    for (const t of queued) {
      this.finalize(bot, t, 'canceled', {})
      ids.push(t.id)
    }
    return ids
  }

  // ── Quest book ──

  private quests(): MockQuest[] {
    if (!this.questBook) throw new RpcError('not_found', 'this server has no quest book (BetterQuesting)')
    return this.questBook
  }

  /** Whose progress to look at: someone online or known to the quest book. Without a name, no progress. */
  private questPlayer(name: unknown): { complete: Set<string>; claimed: Set<string> } | undefined {
    if (typeof name !== 'string' || name.length === 0) return undefined
    const key = name.toLowerCase()
    const known = this.questProgress.get(key)
    if (known) return known
    const online = this.players.some((pl) => pl.name.toLowerCase() === key) || [...this.bots.values()].some((b) => b.online && b.name.toLowerCase() === key)
    if (!online) throw new RpcError('not_found', `the quest book knows no player named ${name}`)
    return { complete: new Set(), claimed: new Set() }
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
    const book = this.quests()
    const q = book.find((x) => x.id === String(p.id ?? '').trim().toLowerCase())
    if (!q) throw new RpcError('not_found', `there is no quest with id ${String(p.id)}`)
    const key = bot.name.toLowerCase()
    let who = this.questProgress.get(key)
    if (!who) this.questProgress.set(key, (who = { complete: new Set(), claimed: new Set() }))
    const slot = `${key}|${q.id}`
    let tasks = this.questTasks.get(slot)
    if (!tasks) this.questTasks.set(slot, (tasks = { done: q.tasks.map(() => who!.complete.has(q.id)), counted: q.tasks.map((t) => ((t.items as Json[] | undefined) ?? []).map(() => 0)) }))
    const before = this.questState(q, who)!
    const quest = (state: string): Json => ({ id: q.id, name: q.name, state, ...(state !== before ? { was: before } : {}) })
    const notPressed = (name: string, why: string): Json => ({ pressed: false, button: name, why, quest: quest(before) })
    const lost: Json[] = []
    const gained: Json[] = []
    const wasDone = [...tasks.done]
    const wasCounted = tasks.counted.map((c) => [...c])
    const finish = (): void => {
      if (before === 'locked' || who!.complete.has(q.id)) return
      if (tasks!.done.every((d) => d)) who!.complete.add(q.id)
    }
    if (button === 'submit') {
      if (before.startsWith('complete')) return notPressed('Detect/Submit', before === 'complete' ? 'the quest is complete and its reward has been claimed' : 'the quest is complete; its reward is waiting to be claimed')
      if (before !== 'locked') {
        q.tasks.forEach((t, n) => {
          const items = (t.items as Json[] | undefined) ?? []
          if (tasks!.done[n] || !/retrieval/.test(String(t.type)) || items.length === 0) return
          items.forEach((want, k) => {
            const need = Number(want.count) - tasks!.counted[n]![k]!
            const have = bot.inventory.filter((i) => i.id === want.id).reduce((m, i) => m + i.count, 0)
            const take = Math.min(need, have)
            if (take <= 0) return
            tasks!.counted[n]![k]! += take
            if (t.consumed === true) {
              let left = take
              for (const i of [...bot.inventory]) {
                if (left === 0 || i.id !== want.id) continue
                const used = Math.min(left, i.count)
                i.count -= used
                left -= used
                if (i.count === 0) bot.inventory.splice(bot.inventory.indexOf(i), 1)
              }
              lost.push({ id: want.id, meta: want.meta ?? 0, name: want.name, count: take })
            }
          })
          tasks!.done[n] = items.every((want, k) => tasks!.counted[n]![k]! >= Number(want.count))
        })
        finish()
      }
    } else if (button === 'check') {
      const n = this.num(p, 'task')
      if (n < 0 || n >= q.tasks.length) throw new RpcError('bad_request', `the quest has ${q.tasks.length} task(s), numbered from 0; there is no task ${n}`)
      if (q.tasks[n]!.type !== 'checkbox') throw new RpcError('bad_request', `task ${n} is a ${String(q.tasks[n]!.type)} task, not a checkbox`)
      if (tasks.done[n]) return notPressed('checkbox', 'that checkbox is already ticked')
      tasks.done[n] = true
      finish()
    } else if (button === 'choose') {
      const r = this.num(p, 'reward')
      const c = this.num(p, 'choice')
      const reward = q.rewards[r]
      if (!reward || reward.type !== 'choice') throw new RpcError('bad_request', `reward ${r} is not a choice`)
      const items = (reward.items as Json[] | undefined) ?? []
      if (c < 0 || c >= items.length) throw new RpcError('bad_request', `reward ${r} has ${items.length} item(s) to choose from, numbered from 0; there is no ${c}`)
      this.questChoices.set(`${slot}|${r}`, c)
      return { pressed: true, quest: quest(before), chosen: { reward: r, choice: c, item: items[c] }, note: 'the server keeps a choice in memory only, not in the save: if it restarts before the reward is claimed, the choice has to be made again', freeSlots: 36 - bot.inventory.length }
    } else {
      if (q.rewards.length === 0) return notPressed('Claim', 'the quest has no rewards')
      if (!who.complete.has(q.id)) return { ...notPressed('Claim', `the quest is not complete (${before})`) }
      if (who.claimed.has(q.id)) return notPressed('Claim', 'the reward has already been claimed')
      const unpicked = q.rewards.flatMap((r, n) => (r.type === 'choice' && !this.questChoices.has(`${slot}|${n}`) ? [{ reward: n, items: r.items }] : []))
      if (unpicked.length > 0) return { ...notPressed('Claim', 'a reward is one to pick from and nothing is picked yet (choices lists it): pick one first'), choices: unpicked }
      q.rewards.forEach((r, n) => {
        const items = (r.items as Json[] | undefined) ?? []
        const given = r.type === 'choice' ? [items[this.questChoices.get(`${slot}|${n}`)!]!] : r.type === 'item' ? items : []
        for (const it of given) {
          const used = new Set(bot.inventory.map((i) => i.slot))
          let free = 0
          while (used.has(free)) free++
          bot.inventory.push({ slot: free, id: String(it.id), meta: Number(it.meta ?? 0), count: Number(it.count), name: String(it.name ?? it.id) })
          gained.push({ id: it.id, meta: it.meta ?? 0, name: it.name, count: it.count })
        }
      })
      who.claimed.add(q.id)
    }
    // All tasks are met: the quest still has its old state in the result and is marked complete at the quest book's
    // next check
    const now = button === 'claim' ? this.questState(q, who)! : before
    const out: Json = { pressed: true, quest: quest(now) }
    if (button === 'submit' || button === 'check') {
      out.tasks = q.tasks.map((t, n) => {
        const items = (t.items as Json[] | undefined) ?? []
        const changed = wasCounted[n]!.some((c, k) => c !== tasks!.counted[n]![k])
        return {
          task: n,
          type: t.type,
          complete: tasks!.done[n],
          ...(wasDone[n] !== tasks!.done[n] ? { was: wasDone[n] } : {}),
          ...(items.length > 0 ? { progress: tasks!.counted[n], ...(changed ? { progressWas: wasCounted[n] } : {}) } : {}),
        }
      })
      if (before !== 'locked' && who.complete.has(q.id)) out.tasksDone = true
      if (before === 'locked') {
        const missing = q.requires.filter((r) => !who!.complete.has(r)).join(', ')
        out.note =
          button === 'check'
            ? `the quest is locked: the tick is kept and counts once the quest unlocks; it needs ${missing} (requirement logic AND)`
            : `the quest is locked: the quest book takes a submission only for an unlocked quest, so nothing was looked at; it needs ${missing} (requirement logic AND)`
      }
    }
    if (lost.length > 0) out.lost = lost
    if (gained.length > 0) out.gained = gained
    out.freeSlots = 36 - bot.inventory.length
    return out
  }

  private questState(q: MockQuest, who: { complete: Set<string>; claimed: Set<string> } | undefined): string | undefined {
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
  private hasOre(item: { id: string; meta: number }, ore: string): boolean {
    return this.recipeEntry(item.id, item.meta)?.ores?.includes(ore) === true
  }

  /** Whether an item meets an ingredient's requirement. */
  private fitsIngredient(item: { id: string; meta: number }, ing: MockCrafting['ingredients'][number]): boolean {
    if (ing.ore !== undefined) return this.hasOre(item, ing.ore)
    return item.id === ing.id && (ing.meta === undefined || item.meta === ing.meta)
  }

  /** An ingredient of a recipe in the shape of the real mod's ingredients / missing; with a bot it has have. */
  private ingredientJson(ing: MockCrafting['ingredients'][number], count: number, bot?: MockBot): Json {
    const out: Json = { count }
    if (ing.ore !== undefined) {
      const fits = this.recipeBook.filter((e) => e.ores?.includes(ing.ore!))
      out.name = `${fits[0]?.name ?? '?'} (any ${ing.ore})`
      out.ore = ing.ore
      if (fits[0]) out.example = { id: fits[0].id, meta: fits[0].meta }
      if (fits.length > 1) out.alternatives = fits.length
    } else {
      // No meta means that any variant will do
      const known = this.recipeBook.find((e) => e.id === ing.id && (ing.meta === undefined || e.meta === ing.meta))
      out.name = ing.meta === undefined ? `${known?.name ?? ing.id} (any variant)` : (known?.name ?? ing.id)
      out.id = ing.id
      if (ing.meta !== undefined) out.meta = ing.meta
    }
    if (ing.tool) out.tool = true
    if (bot) out.have = bot.inventory.filter((i) => this.fitsIngredient(i, ing)).reduce((n, i) => n + i.count, 0)
    return out
  }

  /**
   * What the craft task does in the first moment: find the recipe, count the materials, find a crafting table.
   * Whichever step fails is the reason the task fails (in the real mod's words).
   */
  private craftPlan(
    bot: MockBot,
    task: MockTask,
  ): { entry: MockRecipeItem; recipe: MockCrafting; rounds: number } | { error: NonNullable<MockTask['error']>; result: Json } {
    const p = task.params
    const meta = typeof p.meta === 'number' ? Math.max(0, p.meta) : 0
    const index = typeof p.recipe === 'number' ? Math.max(0, p.recipe) : 0
    const wanted = Math.max(1, Math.min(2304, typeof p.count === 'number' ? p.count : 1))
    const freeSlots = 36 - bot.inventory.length
    const entry = this.recipeEntry(p.id, meta)
    const invalid = (message: string, result: Json) => ({ error: { code: 'invalid', message }, result })
    if (!entry || !entry.crafting || entry.crafting.length === 0) {
      return invalid(`no crafting-table recipe is known for ${String(p.id)}/${meta}`, { crafted: 0, freeSlots })
    }
    const result = { crafted: 0, item: { id: entry.id, meta: entry.meta, name: entry.name }, freeSlots }
    const recipe = entry.crafting[index]
    if (!recipe) return invalid(`it has ${entry.crafting.length} crafting recipes; there is no number ${index}`, { crafted: 0, freeSlots })
    if (recipe.unreadable) return invalid('this recipe is of a kind the bot cannot lay out by itself', { crafted: 0, freeSlots })
    const rounds = Math.ceil(wanted / recipe.gives)
    // A tool is put into its cell each round, so one is enough; the other ingredients are used up once per round
    const missing: Json[] = []
    for (const ing of recipe.ingredients) {
      const need = ing.tool ? ing.count : ing.count * rounds
      const have = bot.inventory.filter((i) => this.fitsIngredient(i, ing)).reduce((n, i) => n + i.count, 0)
      if (have < need) missing.push(this.ingredientJson(ing, need - have))
    }
    if (missing.length > 0) {
      return { error: { code: 'no_material', message: `the inventory lacks ingredients for ${rounds} round(s) of this recipe`, detail: { missing } }, result }
    }
    if (recipe.grid === '3x3') {
      const here = this.blockOf(bot)
      const given = positions(p.table)[0]
      const table = given ?? this.craftingTables.find((t) => Math.max(Math.abs(t.x - here.x), Math.abs(t.y - here.y), Math.abs(t.z - here.z)) <= CRAFT_TABLE_SEARCH)
      if (!table) return invalid(`this recipe needs a crafting table and none is within ${CRAFT_TABLE_SEARCH} blocks; give the position of one`, result)
      if (this.blockAt(table.x, table.y, table.z).air === true) {
        return { error: { code: 'invalid', message: 'there is no crafting table at that position', detail: { x: table.x, y: table.y, z: table.z } }, result }
      }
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
  private craftGrid(bot: MockBot, task: MockTask, apply = true): { result: Json; error?: NonNullable<MockTask['error']> } {
    const p = task.params
    const cells = (p.grid as (Json | null)[]).map((cell, g) => ({ cell, g })).filter((c): c is { cell: Json; g: number } => c.cell !== null)
    const rounds = Math.max(1, Math.min(64, typeof p.rounds === 'number' ? p.rounds : 1))
    const freeSlots = 36 - bot.inventory.length
    const fits = (item: { id: string; meta: number }, cell: Json): boolean =>
      typeof cell.ore === 'string' ? this.hasOre(item, cell.ore) : item.id === cell.id && (cell.meta === undefined || item.meta === cell.meta)
    const isTool = (cell: Json): boolean => typeof cell.ore === 'string' && cell.ore.startsWith('craftingTool')
    // An ingredient takes as many as the cells it occupies; of a tool one is enough, and it isn't consumed
    const groups = new Map<string, { cell: Json; cells: number }>()
    for (const { cell } of cells) {
      const key = JSON.stringify(cell)
      const group = groups.get(key)
      if (group) group.cells++
      else groups.set(key, { cell, cells: 1 })
    }
    const missing: Json[] = []
    for (const { cell, cells: n } of groups.values()) {
      const need = isTool(cell) ? 1 : n * rounds
      const have = bot.inventory.filter((i) => fits(i, cell)).reduce((sum, i) => sum + i.count, 0)
      if (have < need) missing.push({ count: need - have, ...(typeof cell.ore === 'string' ? { ore: cell.ore } : { id: cell.id, ...(cell.meta !== undefined ? { meta: cell.meta } : {}) }) })
    }
    if (missing.length > 0) return { error: { code: 'no_material', message: `the inventory lacks ingredients for ${rounds} round(s) of this recipe`, detail: { missing } }, result: { crafted: 0, freeSlots } }
    // Whether it fits into 2×2: no more than two rows and two columns are occupied
    const rows = cells.map((c) => Math.floor(c.g / 3))
    const columns = cells.map((c) => c.g % 3)
    const pocket = Math.max(...rows) - Math.min(...rows) <= 1 && Math.max(...columns) - Math.min(...columns) <= 1
    if (!pocket) {
      const here = this.blockOf(bot)
      const table = positions(p.table)[0] ?? this.craftingTables.find((t) => Math.max(Math.abs(t.x - here.x), Math.abs(t.y - here.y), Math.abs(t.z - here.z)) <= CRAFT_TABLE_SEARCH)
      if (!table) return { error: { code: 'invalid', message: `this recipe needs a crafting table and none is within ${CRAFT_TABLE_SEARCH} blocks; give the position of one` }, result: { crafted: 0, freeSlots } }
    }
    // What "the game" gives: the crafting recipes of the item in gives, which only count when the amounts of the
    // ingredients match
    const gives = p.gives as Json | undefined
    const entry = gives ? this.recipeEntry(gives.id, typeof gives.meta === 'number' ? gives.meta : 0) : undefined
    const recipe = entry?.crafting?.find(
      (r) => !r.unreadable && r.ingredients.length === groups.size && r.ingredients.every((ing) => [...groups.values()].some((group) => (ing.tool ? 1 : ing.count) === (isTool(group.cell) ? 1 : group.cells) && (ing.ore !== undefined ? group.cell.ore === ing.ore : group.cell.id === ing.id && (ing.meta === undefined || group.cell.meta === ing.meta)))),
    )
    if (!entry || !recipe) return { error: { code: 'invalid', message: `laid out like this the crafting grid gives ${gives ? 'something else than' : 'nothing; expected'} ${gives ? `${String(gives.id)}/${String(gives.meta ?? 0)}` : 'a product'}` }, result: { crafted: 0, freeSlots } }
    if (!apply) return { result: { crafted: 0, item: { id: entry.id, meta: entry.meta, name: entry.name }, freeSlots } }
    for (const { cell, cells: n } of groups.values()) if (!isTool(cell)) takeItems(bot.inventory, (i) => fits(i, cell), n * rounds)
    bot.inventory = bot.inventory.filter((i) => i.count > 0)
    const crafted = recipe.gives * rounds
    putInInventory(bot, entry, crafted)
    return { result: { crafted, item: { id: entry.id, meta: entry.meta, name: entry.name }, freeSlots: 36 - bot.inventory.length } }
  }

  /**
   * When the craft task is done: the ingredients are used up from the inventory (tools stay) and the product goes
   * into it.
   */
  private craft(bot: MockBot, task: MockTask): { result: Json; error?: NonNullable<MockTask['error']> } {
    if (Array.isArray(task.params.grid)) return this.craftGrid(bot, task)
    const plan = this.craftPlan(bot, task)
    if ('error' in plan) return plan
    for (const ing of plan.recipe.ingredients) {
      if (!ing.tool) takeItems(bot.inventory, (i) => this.fitsIngredient(i, ing), ing.count * plan.rounds)
    }
    bot.inventory = bot.inventory.filter((i) => i.count > 0)
    const crafted = plan.recipe.gives * plan.rounds
    putInInventory(bot, plan.entry, crafted)
    return { result: { crafted, item: { id: plan.entry.id, meta: plan.entry.meta, name: plan.entry.name }, freeSlots: 36 - bot.inventory.length } }
  }

  // ── Machines the body doesn't know, and GUIs in general ──

  private deviceAt(at: unknown): MockDevice | undefined {
    const pos = (at ?? {}) as Json
    return this.devices.find((d) => d.x === pos.x && d.y === pos.y && d.z === pos.z)
  }

  /**
   * The machine works by itself: whenever the slots that accept things have a recipe's ingredients (and fuel for
   * those that need it), it goes on until it can't. Returns the number of rounds.
   */
  private runDevice(d: MockDevice): number {
    const ins = d.slots.filter((x) => x.kind === 'in')
    const have = (want: { id: string; meta: number }): number => ins.reduce((n, x) => (x.item && x.item.id === want.id && x.item.meta === want.meta ? n + x.item.count : n), 0)
    const take = (want: { id: string; meta: number }, count: number): void => {
      for (const x of ins) {
        if (count <= 0) break
        if (!x.item || x.item.id !== want.id || x.item.meta !== want.meta) continue
        const n = Math.min(count, x.item.count)
        x.item.count -= n
        count -= n
        if (x.item.count <= 0) delete x.item
      }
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
        const out = d.slots.find((x) => x.kind === 'out' && (!x.item || (x.item.id === o.id && x.item.meta === o.meta)))
        if (!out) return rounds
        if (out.item) out.item.count += o.count
        else out.item = { ...o }
      }
      rounds++
    }
  }

  /**
   * Puts a stack into the slots of a machine that accept things: onto the same kind, otherwise into an empty slot;
   * without room it isn't put in. Returns how many were.
   */
  private putIntoDevice(d: MockDevice, item: { id: string; meta: number; name: string }, count: number): number {
    const same = d.slots.find((x) => x.kind === 'in' && x.item && x.item.id === item.id && x.item.meta === item.meta)
    const free = same ?? d.slots.find((x) => x.kind === 'in' && !x.item)
    if (!free || count <= 0) return 0
    if (free.item) free.item.count += count
    else free.item = { id: item.id, meta: item.meta, name: item.name, count }
    return count
  }

  private deviceDeposit(bot: MockBot, d: MockDevice, wanted: Json[]): Json {
    let moved = 0
    for (const want of wanted) {
      const fits = (i: MockItem): boolean => i.id === want.id && (typeof want.meta !== 'number' || i.meta === want.meta)
      const have = bot.inventory.filter(fits).reduce((n, i) => n + i.count, 0)
      for (const got of takeItems(bot.inventory, fits, typeof want.count === 'number' ? want.count : have)) {
        const put = this.putIntoDevice(d, got, got.count)
        moved += put
        if (put < got.count) putInInventory(bot, got, got.count - put)
      }
    }
    bot.inventory = bot.inventory.filter((i) => i.count > 0)
    this.runDevice(d)
    return { moved, freeSlots: 36 - bot.inventory.length }
  }

  private deviceWithdraw(bot: MockBot, d: MockDevice, wanted: Json[], fromInputs: boolean): Json {
    const from = d.slots.filter((x) => (fromInputs ? x.kind === 'in' : x.kind === 'out'))
    const missing: Json[] = []
    let moved = 0
    for (const want of wanted) {
      let left = typeof want.count === 'number' ? want.count : Infinity
      for (const x of from) {
        if (left <= 0 || !x.item || x.item.id !== want.id || (typeof want.meta === 'number' && x.item.meta !== want.meta)) continue
        const n = Math.min(left, x.item.count)
        putInInventory(bot, x.item, n)
        x.item.count -= n
        moved += n
        left -= n
        if (x.item.count <= 0) delete x.item
      }
      if (Number.isFinite(left) && left > 0) missing.push({ id: want.id, ...(typeof want.meta === 'number' ? { meta: want.meta } : {}), count: left })
    }
    return missing.length > 0 ? { moved, missing } : { moved }
  }

  /**
   * process on a machine the body doesn't know: click the ingredients in → wait until nothing changes inside any more
   * → fetch what is in the output slots.
   * With apply false it only looks at whether it starts (without touching anything). Nothing changing for 10 seconds
   * means that it didn't start: the ingredients are taken back and it fails with invalid.
   */
  private processOnDevice(bot: MockBot, task: MockTask, d: MockDevice, apply: boolean): { result: Json; error?: NonNullable<MockTask['error']> } {
    const wanted = (Array.isArray(task.params.inputs) ? task.params.inputs : []) as Json[]
    // tried on a copy
    const trial: MockDevice = apply ? d : { ...d, slots: d.slots.map((x) => ({ kind: x.kind, ...(x.item ? { item: { ...x.item } } : {}) })) }
    const pack: MockBot = apply ? bot : { ...bot, inventory: bot.inventory.map((i) => ({ ...i })) }
    let put = 0
    for (const want of wanted) {
      const fits = (i: MockItem): boolean => i.id === want.id && (typeof want.meta !== 'number' || i.meta === want.meta)
      for (const got of takeItems(pack.inventory, fits, Number(want.count))) {
        const n = this.putIntoDevice(trial, got, got.count)
        put += n
        if (n < got.count) putInInventory(pack, got, got.count - n)
      }
    }
    pack.inventory = pack.inventory.filter((i) => i.count > 0)
    const rounds = put > 0 ? this.runDevice(trial) : 0
    // Leaving after loading: the body can't tell whether such a machine has started, so putting things in is enough;
    // the products stay in its output slot
    if (task.params.leave === true && put > 0) {
      if (apply) bot.inventory = pack.inventory
      return { result: { put, left: true, note: 'the things are in and the task ended without waiting; whether this machine started cannot be read. What it makes stays in it until it is taken out', freeSlots: 36 - pack.inventory.length } }
    }
    if (rounds === 0) {
      // What was put in is taken back as it was
      if (apply) for (const want of wanted) this.deviceWithdraw(bot, d, [want], true)
      return {
        error: { code: 'invalid', message: put > 0 ? 'the machine did not start: nothing inside it changed in 10 seconds. It may need fuel, power, or something these inputs do not include. The inputs are back in the inventory.' : 'the machine took none of the inputs', detail: { x: d.x, y: d.y, z: d.z, name: d.name } },
        result: { put, outputs: [], freeSlots: 36 - bot.inventory.length },
      }
    }
    const outputs: Json[] = []
    for (const x of trial.slots) {
      if (x.kind !== 'out' || !x.item) continue
      outputs.push({ ...x.item })
      putInInventory(pack, x.item, x.item.count)
      delete x.item
    }
    if (apply) bot.inventory = pack.inventory
    return { result: { put, outputs, freeSlots: 36 - pack.inventory.length } }
  }

  private screenOpen(bot: MockBot, p: Json): Json {
    if (bot.task) throw new RpcError('busy', 'a task is running; screens can only be used while the bot has no task')
    const opener = p.item as { id: string; meta?: number } | undefined
    if (opener) {
      if (!bot.inventory.some((i) => i.id === opener.id && (typeof opener.meta !== 'number' || i.meta === opener.meta))) throw new RpcError('no_material', 'the bot carries no such item')
      // Quest book: its GUI is drawn only in the client, and the real body says so truthfully
      if (opener.id === MOCK_CLIENT_ONLY.item.id) {
        return { open: false, clientOnly: { screen: MOCK_CLIENT_ONLY.screen, instead: MOCK_CLIENT_ONLY.instead, text: `${MOCK_CLIENT_ONLY.screen} is a screen drawn only by a game client` } }
      }
      const inside = this.bags.get(opener.id)
      // An item whose right-click opens no GUI: open is false
      if (!inside) return { open: false }
      this.screens.set(bot.name, { title: opener.id, slots: Array.from({ length: 27 }, (_, n) => (inside[n] ? { kind: 'in' as const, item: inside[n]! } : { kind: 'in' as const })) })
      return this.screenLook(bot)
    }
    const at = { x: Number(p.x), y: Number(p.y), z: Number(p.z) }
    const me = this.blockOf(bot)
    if (Math.max(Math.abs(at.x - me.x), Math.abs(at.y - me.y), Math.abs(at.z - me.z)) > 5) throw new RpcError('out_of_reach', `the block at ${at.x},${at.y},${at.z} is too far to reach`)
    // Clicking the side of a machine with a cover while sneaking: the cover's own GUI opens (its few slots)
    if (typeof p.side === 'string' && p.sneak === true) {
      const cover = this.machines.find((m) => m.x === at.x && m.y === at.y && m.z === at.z)?.covers?.find((cv) => cv.side === p.side && cv.slots !== undefined)
      if (!cover) return { open: false }
      const items = (cover.items ??= [])
      this.screens.set(bot.name, { title: cover.name, slots: Array.from({ length: cover.slots! }, (_, n) => (items[n] ? { kind: 'in' as const, item: items[n]! } : { kind: 'in' as const })) })
      return this.screenLook(bot)
    }
    // A GregTech machine with controls: its own GUI, with the input slots, an output slot and what there is besides
    // slots
    const machine = this.machines.find((m) => m.x === at.x && m.y === at.y && m.z === at.z)
    if (machine?.controls) {
      const inputs = machine.inputs ?? []
      const slots: MockDevice['slots'] = [...Array.from({ length: machine.inputSlots }, (_, n) => (inputs[n] ? { kind: 'in' as const, item: inputs[n]! } : { kind: 'in' as const })), { kind: 'out' as const }]
      this.screens.set(bot.name, { title: machine.name, slots, machine, panels: new Map() })
      return this.screenLook(bot)
    }
    const device = this.deviceAt(at)
    if (!device) return { open: false }
    this.screens.set(bot.name, { title: device.name, slots: device.slots, device })
    return this.screenLook(bot)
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
        ...own.map((i) => ({ slot: open.slots.length + i.slot, own: true, item: { id: i.id, meta: i.meta, count: i.count, name: i.name } })),
      ],
      ...(open.cursor ? { cursor: { ...open.cursor } } : {}),
      ...(open.machine ? { controls: this.controlsOf(open.machine, open.panels ?? new Map()) } : {}),
    }
  }

  /**
   * What a machine's GUI has besides slots: its own controls, a fluid slot per tank, a tab per cover that holds
   * items.
   */
  private controlsOf(machine: MockMachine, panels: Map<string, number>): Json[] {
    const main = machine.controls?.[0]?.panel ?? machine.name
    return [
      ...(machine.controls ?? []).map((c) => ({ panel: c.panel, key: c.key, kind: c.kind, ...(c.value !== undefined ? { value: c.value } : {}), ...(c.options ? { options: c.options } : {}), ...(c.readOnly ? { readOnly: true } : {}) })),
      ...(machine.covers ?? []).filter((cv) => cv.slots !== undefined).map((cv) => ({ panel: main, key: `cover_panel_${cv.side}`, kind: 'panel', open: panels.has(`cover_panel_${cv.side}`) })),
      ...(machine.tanks ?? []).map((t, n) => ({ panel: main, key: `auto_sync:tank:${n}`, kind: 'fluid', ...((t.amount ?? 0) > 0 ? { fluid: t.fluid, name: t.name, amount: t.amount } : { amount: 0 }), capacity: t.capacity, fills: false, drains: true })),
    ]
  }

  /**
   * Finds a control by name: in full (fluidAutoOutput:0) or only the part before the colon (when it is unique); panel
   * is needed only when the name isn't unique.
   */
  private findControl(machine: MockMachine | undefined, panels: Map<string, number>, p: Json): Json {
    if (!machine) throw new RpcError('bad_request', 'this screen has no controls of that kind (only its slots can be clicked)')
    const key = String(p.key ?? '')
    const panel = typeof p.panel === 'string' ? p.panel : undefined
    const found = this.controlsOf(machine, panels).filter((c) => (panel === undefined || c.panel === panel) && (c.key === key || (String(c.key).includes(':') && String(c.key).slice(0, String(c.key).lastIndexOf(':')) === key)))
    if (found.length === 0) throw new RpcError('bad_request', `the screen has no control "${key}"${panel !== undefined ? ` in panel "${panel}"` : ''}; screen.look lists them`)
    if (found.length > 1) throw new RpcError('bad_request', `more than one control is called "${key}": give its full key and its panel`)
    return found[0]!
  }

  /**
   * Presses it once: a switch flips, a tab opens or closes, a button does its thing. Refuses in the real body's
   * words.
   */
  private screenPress(bot: MockBot, p: Json): Json {
    const open = this.screens.get(bot.name)
    if (!open) throw new RpcError('bad_request', 'no screen is open; open one first')
    const panels = (open.panels ??= new Map())
    const control = this.findControl(open.machine, panels, p)
    const machine = open.machine!
    const own = machine.controls?.find((c) => c.key === control.key && c.panel === control.panel)
    if (control.kind === 'panel') {
      // A cover's tab: once open, its slots come after the machine's own; pressing it again closes it
      const cover = machine.covers!.find((cv) => `cover_panel_${cv.side}` === control.key)!
      const at = panels.get(String(control.key))
      if (at !== undefined) {
        open.slots = open.slots.filter((_, n) => n < at || n >= at + cover.slots!)
        panels.delete(String(control.key))
      } else {
        panels.set(String(control.key), open.slots.length)
        const items = (cover.items ??= [])
        open.slots = [...open.slots, ...Array.from({ length: cover.slots! }, (_, n) => (items[n] ? { kind: 'in' as const, item: items[n]! } : { kind: 'in' as const }))]
      }
    } else if (control.kind === 'fluid') {
      throw new RpcError('invalid', 'the screen did not take that: nothing on the cursor holds or takes a fluid')
    } else if (control.kind === 'button') {
      ;(machine.pressed ??= []).push(String(control.key))
    } else if (control.kind === 'switch' && own) {
      if (own.readOnly) throw new RpcError('denied', `the screen only shows "${String(p.key)}"; it does not take a change of it from a player`)
      own.value = own.value !== true
      this.afterSwitch(machine, own)
    } else {
      throw new RpcError('bad_request', `"${String(p.key)}" is not something a click works; set its value instead`)
    }
    return this.screenLook(bot)
  }

  /** Sets a value: a switch, a number, a text, an option. */
  private screenSet(bot: MockBot, p: Json): Json {
    const open = this.screens.get(bot.name)
    if (!open) throw new RpcError('bad_request', 'no screen is open; open one first')
    const control = this.findControl(open.machine, (open.panels ??= new Map()), p)
    const machine = open.machine!
    const own = machine.controls?.find((c) => c.key === control.key && c.panel === control.panel)
    const value = p.value
    if (typeof value !== 'boolean' && typeof value !== 'number' && typeof value !== 'string') throw new RpcError('bad_request', 'value must be true/false, a number or a text')
    if (!own || own.kind === 'button' || own.kind === 'value') throw new RpcError('bad_request', `"${String(p.key)}" is not a value that can be set; press it, or look at what kind it is`)
    if (own.readOnly) throw new RpcError('denied', `the screen only shows "${String(p.key)}"; it does not take a change of it from a player`)
    if (own.kind === 'choice') {
      const pick = (own.options ?? []).find((o) => o.toLowerCase() === String(value).toLowerCase())
      if (pick === undefined) throw new RpcError('bad_request', `"${String(p.key)}" is one of: [${(own.options ?? []).join(', ')}]`)
      own.value = pick
    } else if (own.kind === 'switch') {
      own.value = typeof value === 'boolean' ? value : typeof value === 'number' ? value !== 0 : value === 'true'
      this.afterSwitch(machine, own)
    } else if (own.kind === 'number') {
      own.value = Number(value)
    } else {
      own.value = String(value)
    }
    return this.screenLook(bot)
  }

  /**
   * What the machine does after a switch changes: with fluid auto output on, the fluid in the tank goes into the tank
   * of the machine next to it.
   */
  private afterSwitch(machine: MockMachine, control: MockControl): void {
    if (!control.key.startsWith('fluidAutoOutput') || control.value !== true || !machine.autoOutputTo) return
    const to = machine.autoOutputTo
    const target = this.machines.find((m) => m.x === to.x && m.y === to.y && m.z === to.z)
    if (!target) return
    for (const tank of machine.tanks ?? []) {
      if (!tank.fluid || !((tank.amount ?? 0) > 0)) continue
      const into = (target.tanks ??= [{ capacity: 16000 }]).find((t) => t.fluid === tank.fluid || !((t.amount ?? 0) > 0))
      if (!into) continue
      into.fluid = tank.fluid
      if (tank.name !== undefined) into.name = tank.name
      into.amount = (into.amount ?? 0) + tank.amount!
      tank.amount = 0
      delete tank.fluid
      delete tank.name
    }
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
    if (p.shift === true) {
      if (theirs?.item && theirs.kind !== 'ghost') {
        putInInventory(bot, theirs.item, theirs.item.count)
        delete theirs.item
      } else if (mine) {
        // Going into the GUI, "where it belongs": the slots that accept things
        const target = open.slots.find((x) => x.kind === 'in' && x.item && x.item.id === mine.id && x.item.meta === mine.meta) ?? open.slots.find((x) => x.kind === 'in' && !x.item)
        if (target) {
          if (target.item) target.item.count += mine.count
          else target.item = { id: mine.id, meta: mine.meta, count: mine.count, name: mine.name }
          mine.count = 0
        }
      }
    } else if (theirs && theirs.kind !== 'ghost') {
      if (!open.cursor && theirs.item) {
        const n = right ? Math.ceil(theirs.item.count / 2) : theirs.item.count
        open.cursor = { ...theirs.item, count: n }
        theirs.item.count -= n
        if (theirs.item.count <= 0) delete theirs.item
      } else if (open.cursor && theirs.kind === 'in' && (!theirs.item || (theirs.item.id === open.cursor.id && theirs.item.meta === open.cursor.meta))) {
        const n = right ? 1 : open.cursor.count
        if (theirs.item) theirs.item.count += n
        else theirs.item = { ...open.cursor, count: n }
        open.cursor.count -= n
        if (open.cursor.count <= 0) delete open.cursor
      }
    } else if (mine || !theirs) {
      if (!open.cursor && mine) {
        const n = right ? Math.ceil(mine.count / 2) : mine.count
        open.cursor = { id: mine.id, meta: mine.meta, name: mine.name, count: n }
        mine.count -= n
      } else if (open.cursor) {
        const n = right ? 1 : open.cursor.count
        putInInventory(bot, open.cursor, n)
        open.cursor.count -= n
        if (open.cursor.count <= 0) delete open.cursor
      }
    }
    bot.inventory = bot.inventory.filter((i) => i.count > 0)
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
  private processPlan(
    bot: MockBot,
    task: MockTask,
  ): { machine: MockMachine; recipe: Json; rounds: number; given: { id: string; meta: number | undefined; count: number }[] } | { error: NonNullable<MockTask['error']>; result: Json } {
    const p = task.params
    const at = positions(p.machine)[0]!
    const freeSlots = 36 - bot.inventory.length
    const machine = this.machines.find((m) => m.x === at.x && m.y === at.y && m.z === at.z)
    if (!machine) {
      return { error: { code: 'invalid', message: 'that is not a processing machine', detail: { x: at.x, y: at.y, z: at.z } }, result: { put: 0, outputs: [], freeSlots } }
    }
    // How many of each ingredient can really be put in: limited to what is carried
    const given = ((Array.isArray(p.inputs) ? p.inputs : []) as Json[]).map((want) => {
      const meta = typeof want.meta === 'number' ? want.meta : undefined
      const have = bot.inventory.filter((i) => i.id === want.id && (meta === undefined || i.meta === meta)).reduce((n, i) => n + i.count, 0)
      return { id: String(want.id), meta, count: Math.min(Number(want.count), have) }
    })
    // The input slots are occupied by something else (molds the owner left there) and what is to be put in doesn't
    // fit: nothing can be put in
    const inside = machine.inputs ?? []
    const fresh = given.filter((g) => g.count > 0 && !inside.some((i) => i.id === g.id && (g.meta === undefined || i.meta === g.meta))).length
    const put = inside.length + fresh > machine.inputSlots ? 0 : given.reduce((n, g) => n + g.count, 0)
    if (put <= 0) {
      return {
        error: { code: 'invalid', message: 'the machine took none of the inputs: they are not in the inventory, or its input slots are occupied', detail: describeMachine(machine) },
        result: { put: 0, outputs: [], freeSlots },
      }
    }
    // Processing whose product is a fluid (a fluid extractor melting steel plates into molten steel): no item comes
    // out, and what is in the tank changes
    const melted = (machine.melts ?? []).find((m) => given.some((g) => g.count > 0 && g.id === m.id && (g.meta === undefined || g.meta === m.meta)))
    if (melted && machine.storedEU > 0 && machine.switchedOff !== true && machine.active !== true) {
      const rounds = given.filter((g) => g.id === melted.id && (g.meta === undefined || g.meta === melted.meta)).reduce((n, g) => n + g.count, 0)
      return { machine, recipe: { inputs: [{ id: melted.id, meta: melted.meta, count: 1 }], outputs: [], melts: melted }, rounds, given }
    }
    // A programmed circuit needn't be carried: the circuit parameter sets it directly, like a player clicking the
    // circuit slot in the machine's GUI (and it is changed back when done)
    const circuit = typeof p.circuit === 'number' ? p.circuit : undefined
    const has = (need: Json): number =>
      need.id === 'gregtech:gt.integrated_circuit' && circuit !== undefined && need.meta === circuit
        ? 1
        : given.filter((g) => g.id === need.id && (g.meta === undefined || g.meta === need.meta)).reduce((n, g) => n + g.count, 0) +
          // A mold that is already in the machine needn't be put in again
          (need.notConsumed === true ? inside.filter((i) => i.id === need.id && i.meta === need.meta).reduce((n, i) => n + i.count, 0) : 0)
    const recipe = this.recipeBook
      .flatMap((e) => e.machines ?? [])
      .find(
        (r) =>
          r.machine === machine.recipes &&
          TIERS.indexOf(String(r.tier)) <= TIERS.indexOf(machine.tier) &&
          !(Array.isArray(r.fluidInputs) && r.fluidInputs.length > 0) &&
          ((r.inputs ?? []) as Json[]).every((need) => has(need) >= Math.max(1, Number(need.count))),
      )
    if (machine.storedEU <= 0 || machine.switchedOff === true || machine.active === true || !recipe) {
      return {
        error: {
          code: 'invalid',
          message:
            'the machine did not start: it may lack power, a programmed circuit or a fluid, or these inputs are not a recipe it runs. The inputs are back in the inventory.',
          detail: describeMachine(machine),
        },
        result: { put, outputs: [], freeSlots },
      }
    }
    const consumed = ((recipe.inputs ?? []) as Json[]).filter((need) => need.notConsumed !== true)
    const rounds = Math.min(...consumed.map((need) => Math.floor(has(need) / Number(need.count))))
    return { machine, recipe, rounds, given }
  }

  /**
   * When the process task is done: the ingredients are used up and the products go into the inventory; circuits and
   * molds that weren't consumed and leftover ingredients are "taken back" too and count in outputs.
   */
  private process(bot: MockBot, task: MockTask): { result: Json; error?: NonNullable<MockTask['error']> } {
    const plan = this.processPlan(bot, task)
    if ('error' in plan) return plan
    const put = plan.given.reduce((n, g) => n + g.count, 0)
    if (task.params.leave === true) return { result: this.processAndLeave(bot, task, plan, put) }
    const outputs: Json[] = []
    // What the machine recorded itself: how many rounds it finished and what it made in all (which the real body
    // reads by watching the machine run)
    const made: Json[] = []
    // Item auto output is on: the products went into the container at the output side, and none stay in the output
    // slots
    const away = plan.machine.itemAutoOutput
    const into = away ? this.containers.find((c) => c.x === away.to.x && c.y === away.to.y && c.z === away.to.z) : undefined
    for (const out of (plan.recipe.outputs ?? []) as Json[]) {
      const item = { id: String(out.id), meta: Number(out.meta ?? 0), name: String(out.name ?? out.id), count: Number(out.count) * plan.rounds }
      made.push(item)
      if (away) {
        const stack = into?.items.find((i) => i.id === item.id && i.meta === item.meta)
        if (stack) stack.count += item.count
        else into?.items.push({ ...item })
        continue
      }
      putInInventory(bot, item, item.count)
      outputs.push(item)
    }
    const watched = plan.rounds > 0 && made.length > 0 ? { rounds: plan.rounds, made } : {}
    for (const need of (plan.recipe.inputs ?? []) as Json[]) {
      const fits = (i: { id: string; meta: number }) => i.id === need.id && i.meta === Number(need.meta ?? 0)
      const g = plan.given.find((x) => x.id === need.id && (x.meta === undefined || x.meta === need.meta))
      const used = need.notConsumed === true ? 0 : Number(need.count) * plan.rounds
      takeItems(bot.inventory, fits, used)
      // What was put in and not used is taken back unchanged when done
      const back = (g?.count ?? 0) - used
      if (back > 0) outputs.push({ id: String(need.id), meta: Number(need.meta ?? 0), name: String(need.name ?? need.id), count: back })
    }
    bot.inventory = bot.inventory.filter((i) => i.count > 0)
    const melts = plan.recipe.melts as { fluid: string; name: string; mb: number } | undefined
    if (melts && outputs.length === 0) {
      // There is no item to take and what is in the tank changed: that counts as done, and the result has note and
      // fluids (what is in the tank now), like the real body
      const tanks = (plan.machine.tanks ??= [{ capacity: 16000 }])
      const tank = tanks.find((t) => t.fluid === melts.fluid) ?? tanks.find((t) => !((t.amount ?? 0) > 0)) ?? tanks[0]!
      tank.fluid = melts.fluid
      tank.name = melts.name
      tank.amount = (tank.amount ?? 0) + melts.mb * plan.rounds
      return {
        result: {
          put,
          outputs,
          freeSlots: 36 - bot.inventory.length,
          note: 'the machine ran and gave no item: what it made is a fluid, which stays in its tank (fluids shows what is there now)',
          fluids: tanks.map((t) => ((t.amount ?? 0) > 0 ? { ...t } : { amount: 0, capacity: t.capacity })),
        },
      }
    }
    if (away) {
      return {
        result: {
          put,
          outputs,
          ...watched,
          ...(into ? { elsewhere: [{ ...away.to, side: away.side, items: made }] } : {}),
          autoOutput: { items: true, fluids: false, side: away.side, to: away.to },
          note: 'the machine ran and made things, but none were left in it to take out: something moved them on while it worked (its auto-output, a cover or a pipe). elsewhere lists the containers around it that gained them; what is not there went further than can be seen from the machine',
          freeSlots: 36 - bot.inventory.length,
        },
      }
    }
    return { result: { put, outputs, ...watched, freeSlots: 36 - bot.inventory.length } }
  }

  /**
   * process with leave: once the ingredients are in, the circuit is set and the machine has started, the task ends.
   * The products and what isn't consumed (molds, leftover ingredients) stay in the machine, and the circuit isn't
   * changed back.
   * machine in the result is the state at the moment it started (1 second into the first round); no time passes for
   * the machines here, so it is done whenever someone comes to fetch it.
   */
  private processAndLeave(bot: MockBot, task: MockTask, plan: { machine: MockMachine; recipe: Json; rounds: number; given: { id: string; meta: number | undefined; count: number }[] }, put: number): Json {
    const m = plan.machine
    const into = (box: { id: string; meta: number; count: number; name: string }[], item: { id: string; meta: number; name: string }, count: number): void => {
      const stack = box.find((i) => i.id === item.id && i.meta === item.meta)
      if (stack) stack.count += count
      else box.push({ id: item.id, meta: item.meta, name: item.name, count })
    }
    for (const out of (plan.recipe.outputs ?? []) as Json[]) into((m.outputs ??= []), { id: String(out.id), meta: Number(out.meta ?? 0), name: String(out.name ?? out.id) }, Number(out.count) * plan.rounds)
    for (const need of (plan.recipe.inputs ?? []) as Json[]) {
      const fits = (i: { id: string; meta: number }) => i.id === need.id && i.meta === Number(need.meta ?? 0)
      const g = plan.given.find((x) => x.id === need.id && (x.meta === undefined || x.meta === need.meta))
      const used = need.notConsumed === true ? 0 : Number(need.count) * plan.rounds
      // Everything put in has left the inventory; what wasn't used stays in the input slots
      takeItems(bot.inventory, fits, g?.count ?? 0)
      const stays = (g?.count ?? 0) - used
      if (stays > 0) into((m.inputs ??= []), { id: String(need.id), meta: Number(need.meta ?? 0), name: String(need.name ?? need.id) }, stays)
    }
    bot.inventory = bot.inventory.filter((i) => i.count > 0)
    const was = m.circuit ?? 0
    const circuit = typeof task.params.circuit === 'number' ? task.params.circuit : undefined
    if (circuit !== undefined) m.circuit = circuit
    const ticks = Math.round(Number(plan.recipe.seconds ?? 0) * 20)
    return {
      put,
      left: true,
      note: 'the machine has started and the task ended without waiting for it. What it makes stays in it until it is taken out (withdraw with the machine as the container); what was put in and is not used up, such as a mould, stays in it too',
      machine: { ...describeMachine(m), active: true, ...(ticks > 0 ? { progress: Math.min(20, ticks), maxProgress: ticks } : {}) },
      ...(circuit !== undefined ? { circuit: { now: circuit, was } } : {}),
      freeSlots: 36 - bot.inventory.length,
    }
  }

  // ── Blueprints ──

  /**
   * The parameters shared by blueprint.check and the blueprint task: which blueprint, where it goes, which part to
   * handle, which blocks matter, what may be dug.
   */
  private blueprintPlan(p: Json): BlueprintPlan {
    const name = blueprintName(p.name)
    const file = this.blueprints.get(name)
    if (!file) throw new RpcError('bad_request', `there is no blueprint named "${name}"; blueprint.list shows the ones there are`)
    if ('error' in file) throw new RpcError('bad_request', `blueprint "${name}": ${file.error}`)
    const ox = this.num(p, 'x')
    const oy = this.num(p, 'y')
    const oz = this.num(p, 'z')
    const range = (a: string, b: string, lo: number, hi: number): [number, number] => {
      if (p[a] === undefined && p[b] === undefined) return [lo, hi]
      if (p[a] === undefined || p[b] === undefined) throw new RpcError('bad_request', `${a} and ${b} go together`)
      const u = this.num(p, a)
      const v = this.num(p, b)
      return [Math.max(lo, Math.min(u, v)), Math.min(hi, Math.max(u, v))]
    }
    const [x1, x2] = range('x1', 'x2', ox, ox + file.size.x - 1)
    const [y1, y2] = range('y1', 'y2', Math.max(0, oy), Math.min(255, oy + file.size.y - 1))
    const [z1, z2] = range('z1', 'z2', oz, oz + file.size.z - 1)
    if (x1 > x2 || y1 > y2 || z1 > z2) {
      throw new RpcError(
        'bad_request',
        `the given range does not touch the blueprint, which set down there spans x ${ox}..${ox + file.size.x - 1}, y ${oy}..${oy + file.size.y - 1}, z ${oz}..${oz + file.size.z - 1}`,
      )
    }
    const ids = (key: string): string[] | undefined => {
      if (p[key] === undefined) return undefined
      if (!Array.isArray(p[key])) throw new RpcError('bad_request', `${key} must be a list of block ids`)
      return (p[key] as unknown[]).map(String)
    }
    const only = ids('only')
    const clear = ids('clear') ?? []
    return {
      blueprint: file,
      ox,
      oy,
      oz,
      x1,
      y1,
      z1,
      x2,
      y2,
      z2,
      ...(only ? { only: new Set(only) } : {}),
      skip: new Set(ids('skip') ?? []),
      clear: new Set(clear.filter((id) => id !== 'natural' && id !== 'plants')),
      clearNatural: clear.includes('natural'),
      clearPlants: clear.includes('plants'),
    }
  }

  /**
   * What the blueprint wants in this cell of the world: an index into kinds (0 is "should be empty"); undefined means
   * that the blueprint doesn't care about it.
   */
  private blueprintWant(plan: BlueprintPlan, x: number, y: number, z: number): number | undefined {
    const b = plan.blueprint
    const index = b.cells[x - plan.ox + ((y - plan.oy) * b.size.z + (z - plan.oz)) * b.size.x]!
    if (index === 0) return plan.only ? undefined : 0
    const id = b.kinds[index]!.id
    if ((plan.only && !plan.only.has(id)) || plan.skip.has(id)) return undefined
    return index
  }

  /** Whether clear allows digging this kind of block when it is in the way. */
  private blueprintMayRemove(plan: BlueprintPlan, id: string): boolean {
    return plan.clear.has(id) || (plan.clearNatural && NATURAL_BLOCKS.has(id)) || (plan.clearPlants && PLANT_BLOCKS.has(id))
  }

  /**
   * Compares the fake world with the blueprint cell by cell, with a result in the shape of the real mod's
   * blueprint.check.
   */
  private surveyBlueprint(plan: BlueprintPlan, bot: MockBot | undefined, layers: boolean): Json {
    const kinds = plan.blueprint.kinds
    let cells = 0
    let done = 0
    let toPlace = 0
    let byHand = 0
    let blocked = 0
    let extra = 0
    let unloaded = 0
    let willRemove = 0
    const need = new Array<number>(kinds.length).fill(0)
    const hand = new Array<number>(kinds.length).fill(0)
    type Tally = { id: string; name: string; count: number; removable: number; holdsData: number }
    const blockedBy = new Map<string, Tally>()
    const extras = new Map<string, Tally>()
    const tally = (into: Map<string, Tally>, block: Json, removable: boolean): boolean => {
      const id = String(block.id)
      const t = into.get(id) ?? { id, name: String(block.name), count: 0, removable: 0, holdsData: 0 }
      into.set(id, t)
      t.count++
      // Nobody touches blocks with data, even when clear names them
      if (block.tileEntity === true) t.holdsData++
      else if (removable) t.removable++
      return removable && block.tileEntity !== true
    }
    const perLayer: number[][] = []
    for (let y = plan.y1; y <= plan.y2; y++) {
      const row = [y, 0, 0, 0, 0, 0] // [y, blocks of the blueprint, done, toPlace, blocked, extra]
      for (let x = plan.x1; x <= plan.x2; x++) {
        for (let z = plan.z1; z <= plan.z2; z++) {
          const want = this.blueprintWant(plan, x, y, z)
          if (want === undefined) continue
          if (want !== 0) row[1]!++
          const block = this.blockAt(x, y, z)
          if (block.loaded === false) {
            unloaded++
          } else if (want === 0) {
            if (block.air === true) continue
            row[5]!++
            if (tally(extras, block, this.blueprintMayRemove(plan, String(block.id)))) willRemove++
          } else if (block.id === kinds[want]!.id && block.meta === kinds[want]!.meta) {
            row[2]!++
          } else if (block.air === true) {
            if (kinds[want]!.byHand === undefined) {
              row[3]!++
              need[want]!++
            } else {
              byHand++
              hand[want]!++
            }
          } else {
            row[4]!++
            if (tally(blockedBy, block, this.blueprintMayRemove(plan, String(block.id)))) {
              willRemove++
              // Once dug, this cell has to be placed too
              if (kinds[want]!.byHand === undefined) need[want]!++
            }
          }
        }
      }
      cells += row[1]!
      done += row[2]!
      toPlace += row[3]!
      blocked += row[4]!
      extra += row[5]!
      if (row[1]! > 0 || row[5]! > 0) perLayer.push(row)
    }

    const byCount = (counts: number[]) =>
      kinds
        .map((k, i) => ({ k, n: counts[i]! }))
        .filter((e) => e.n > 0)
        .sort((a, b) => b.n - a.n)
        .slice(0, BLUEPRINT_LIST_LIMIT)
    const tallies = (map: Map<string, Tally>) =>
      [...map.values()]
        .sort((a, b) => b.count - a.count)
        .slice(0, BLUEPRINT_LIST_LIMIT)
        .map((t) => ({
          id: t.id,
          name: t.name,
          count: t.count,
          removable: t.removable,
          ...(t.holdsData > 0 ? { holdsData: t.holdsData } : {}),
          ...(NATURAL_BLOCKS.has(t.id) ? { natural: true } : {}),
        }))
    const byHandBlocks = byCount(hand).map(({ k, n }) => ({ id: k.id, meta: k.meta, name: k.name, count: n, why: k.byHand }))
    return {
      name: plan.blueprint.name,
      origin: { x: plan.ox, y: plan.oy, z: plan.oz },
      box: { x1: plan.x1, y1: plan.y1, z1: plan.z1, x2: plan.x2, y2: plan.y2, z2: plan.z2 },
      cells,
      done,
      toPlace,
      byHand,
      blocked,
      extra,
      willRemove,
      // left out when 0
      ...(unloaded > 0 ? { unloaded } : {}),
      // have only when a bot is given
      materials: byCount(need).map(({ k, n }) => ({ id: k.id, meta: k.meta, name: k.name, need: n, ...(bot ? { have: carried(bot, k) } : {}) })),
      ...(byHandBlocks.length > 0 ? { byHandBlocks } : {}),
      ...(blockedBy.size > 0 ? { blockedBy: tallies(blockedBy) } : {}),
      ...(extras.size > 0 ? { extraBlocks: tallies(extras) } : {}),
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
  private buildBlueprint(bot: MockBot, task: MockTask): { result: Json; error?: NonNullable<MockTask['error']> } {
    const plan = this.blueprintPlan(task.params)
    const kinds = plan.blueprint.kinds
    const supply = positions(task.params.supply)
      .map((at) => this.containers.find((c) => c.x === at.x && c.y === at.y && c.z === at.z))
      .filter((c): c is MockContainer => c !== undefined)
    let removed = 0
    let placed = 0
    const starved = new Array<number>(kinds.length).fill(0)
    for (let y = plan.y2; y >= plan.y1; y--) {
      for (let x = plan.x1; x <= plan.x2; x++) {
        for (let z = plan.z1; z <= plan.z2; z++) {
          const want = this.blueprintWant(plan, x, y, z)
          const block = this.blockAt(x, y, z)
          if (want === undefined || block.loaded === false || block.air === true || block.tileEntity === true) continue
          if (want !== 0 && block.id === kinds[want]!.id && block.meta === kinds[want]!.meta) continue
          if (!this.blueprintMayRemove(plan, String(block.id))) continue
          this.changedBlocks.set(`${x},${y},${z}`, null)
          removed++
        }
      }
    }
    for (let y = plan.y1; y <= plan.y2; y++) {
      for (let x = plan.x1; x <= plan.x2; x++) {
        for (let z = plan.z1; z <= plan.z2; z++) {
          const want = this.blueprintWant(plan, x, y, z)
          if (!want || kinds[want]!.byHand !== undefined || this.blockAt(x, y, z).air !== true) continue
          const kind = kinds[want]!
          if (takeOne(bot.inventory, kind) || supply.some((box) => takeOne(box.items, kind))) {
            this.changedBlocks.set(`${x},${y},${z}`, { id: kind.id, meta: kind.meta, name: kind.name })
            placed++
          } else {
            starved[want]!++
          }
        }
      }
    }
    bot.inventory = bot.inventory.filter((i) => i.count > 0)
    for (const box of supply) box.items = box.items.filter((i) => i.count > 0)

    const now = this.surveyBlueprint(plan, bot, false)
    const result: Json = { removed, placed, freeSlots: 36 - bot.inventory.length, now: {} }
    for (const key of ['cells', 'done', 'toPlace', 'byHand', 'blocked', 'extra', 'unloaded']) {
      if (now[key] !== undefined) (result.now as Json)[key] = now[key]
    }
    for (const key of ['materials', 'byHandBlocks', 'blockedBy', 'extraBlocks']) {
      if (Array.isArray(now[key])) result[key] = (now[key] as unknown[]).slice(0, BLUEPRINT_SUMMARY_LIMIT)
    }
    const missing = starved.map((count, i) => ({ id: kinds[i]!.id, meta: kinds[i]!.meta, name: kinds[i]!.name, count })).filter((m) => m.count > 0)
    if (missing.length === 0) return { result }
    const total = missing.reduce((n, m) => n + m.count, 0)
    return {
      result,
      error: {
        code: 'no_material',
        message: `${total} blocks were left unplaced for want of material${supply.length === 0 ? '; no supply container was given' : ''}`,
        detail: { missing },
      },
    }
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
    this.finalize(bot, task, 'failed', { error: { code: 'interrupted', message } })
  }
}

/** A task result in the real mod's shape, for automatic completion and a manual done. */
export function sampleResult(task: MockTask): Json {
  const p = task.params
  switch (task.type) {
    case 'flatten':
      return {
        removed: 37,
        placed: 4,
        skipped: { 'hole deeper than maxFillDepth (columns)': 1 },
        skippedExamples: [{ x: Number(p.x1 ?? 0) + 1, y: Number(p.y ?? 64) - 4, z: Number(p.z1 ?? 0) + 1, reason: 'hole deeper than maxFillDepth (columns)' }],
        freeSlots: 20,
        level: Number(p.y ?? 64),
      }
    case 'clear':
      return { removed: 120, placed: 0, freeSlots: 12, clearedDownTo: Math.min(Number(p.y1 ?? 0), Number(p.y2 ?? 0)) }
    case 'fill':
      // From which item the blocks were placed (the real body goes by the stack in hand while placing)
      return { removed: 0, placed: 64, ...(typeof p.item === 'string' ? { placedItems: [{ id: p.item, meta: typeof p.meta === 'number' ? p.meta : 0, count: 64 }] } : {}), freeSlots: 30 }
    case 'place': {
      const kinds = new Map<string, { id: string; meta: number; count: number }>()
      for (const b of (Array.isArray(p.blocks) ? p.blocks : []) as Json[]) {
        const key = `${String(b.item)}/${typeof b.meta === 'number' ? b.meta : 0}`
        const kind = kinds.get(key) ?? { id: String(b.item), meta: typeof b.meta === 'number' ? b.meta : 0, count: 0 }
        kind.count++
        kinds.set(key, kind)
      }
      const placed = [...kinds.values()].reduce((n, k) => n + k.count, 0)
      return { removed: 0, placed, ...(placed > 0 ? { placedItems: [...kinds.values()] } : {}), freeSlots: 30 }
    }
    case 'dig':
      return { removed: Array.isArray(p.blocks) ? p.blocks.length : 0, placed: 0, freeSlots: 28 }
    case 'deposit':
      return { moved: 64, freeSlots: 30 }
    case 'haul':
      return { moved: 64, trips: 1 }
    case 'collect':
      return { pickedUpStacks: 2 }
    case 'give':
      return { dropped: (Array.isArray(p.items) ? (p.items as Json[]) : []).reduce((n, i) => n + (typeof i.count === 'number' ? i.count : 1), 0) }
    case 'goto':
      return { block: { x: Number(p.x ?? 0), y: Number(p.y ?? 64), z: Number(p.z ?? 0) } }
    case 'home':
      return { dim: 0, block: { x: 0, y: 64, z: 0 } }
    case 'hold': {
      // In the fake world pressing keys doesn't move it: it stands in place for the full time (the real body moves by
      // the world and what it wears here)
      const here = { x: 10.5, y: 64, z: -3.5 }
      return { held: Number(p.ticks ?? 0), stopped: 'ticks', from: here, pos: here, block: { x: 10, y: 64, z: -4 }, onGround: true, aboveGround: 0, motion: { x: 0, y: 0, z: 0 }, lowest: 64, highest: 64, track: [{ ...here, t: 0, above: 0 }] }
    }
    default:
      return {}
  }
}

/** Returned in a handler of on(), it means that this request gets no answer (for testing timeouts). */
export const NO_REPLY = Symbol('no-reply')

// ── Machines ──

/** What a machine looks like in world.machines, which is also the detail when a process task fails. */
function describeMachine(m: MockMachine): Json {
  return {
    x: m.x,
    y: m.y,
    z: m.z,
    name: m.name,
    recipes: m.recipes,
    tier: m.tier,
    inputSlots: m.inputSlots,
    active: m.active === true,
    storedEU: m.storedEU,
    inputVoltage: m.inputVoltage,
    ...(m.switchedOff ? { switchedOff: true } : {}),
    ...(m.itemAutoOutput ? { autoOutput: { items: true, fluids: false, side: m.itemAutoOutput.side, to: m.itemAutoOutput.to } } : {}),
    ...(m.id !== undefined ? { id: m.id, meta: m.meta ?? 0 } : {}),
    ...(m.recipeKey !== undefined ? { recipeKey: m.recipeKey } : {}),
    ...(m.more ?? {}),
    ...attachments(m),
  }
}

// ── Quest book ──

/**
 * The quest book that comes with the mock bridge: two chapters with six quests, with each type of task occurring
 * once.
 * In the progress that comes with it Steve has completed the first two (and hasn't claimed the reward of the second),
 * so what he can do now is 43, 4a and the UUID quest, while 47 is still locked.
 */
export function defaultQuestBook(): MockQuest[] {
  const GT = 'gregtech:gt.metaitem.01'
  return [
    {
      id: '1',
      name: 'The Beginning',
      line: 'Tier 0 - Stone Age',
      description: 'Welcome to GregTech: New Horizons! Punch a tree to get some wood.',
      requires: [],
      tasks: [{ type: 'retrieval', consumed: false, items: [{ id: 'minecraft:log', count: 4, name: 'Oak Wood', ore: 'logWood' }] }],
      rewards: [{ type: 'item', items: [{ id: 'minecraft:apple', meta: 0, count: 4, name: 'Apple' }] }],
    },
    {
      id: '2',
      name: 'Tools of the Trade',
      line: 'Tier 0 - Stone Age',
      description: 'Vanilla tools do not work here. Build a Tinkers Construct pickaxe.',
      requires: ['1'],
      tasks: [{ type: 'crafting', items: [{ id: 'TConstruct:pickaxe', count: 1, name: 'Pickaxe' }] }],
      rewards: [{ type: 'choice', items: [{ id: 'minecraft:bread', meta: 0, count: 8, name: 'Bread' }, { id: 'minecraft:torch', meta: 0, count: 16, name: 'Torch' }] }],
    },
    {
      id: '43',
      name: 'Wired, Weird?!',
      line: 'Tier 0.5 - Steam',
      description: 'Cables carry electricity. Make some tin cables to get started with LV.',
      requires: ['2'],
      tasks: [{ type: 'retrieval', consumed: true, items: [{ id: 'gregtech:gt.blockmachines', meta: 1246, count: 4, name: '1x Tin Cable' }] }],
      rewards: [{ type: 'item', items: [{ id: GT, meta: 32000, count: 5, name: 'Copper Coin' }] }],
    },
    {
      id: '47',
      name: 'Basic Crafting: Motors',
      line: 'Tier 0.5 - Steam',
      description: 'Motors are little devices that turn electricity into motion. You will need a lot of them.',
      requires: ['43'],
      tasks: [
        { type: 'crafting', items: [{ id: GT, meta: 32600, count: 2, name: 'Electric Motor (LV)' }] },
        { type: 'optional_retrieval', consumed: false, items: [{ id: GT, meta: 23032, count: 2, name: 'Magnetic Iron Rod' }] },
      ],
      rewards: [{ type: 'item', items: [{ id: GT, meta: 32000, count: 15, name: 'Copper Coin' }] }],
    },
    {
      id: '4a',
      name: 'Take to the Skies',
      line: 'Tier 0.5 - Steam',
      description: 'A Copter Pack lets you hover around your base. Build one and show it to me.',
      requires: [],
      tasks: [{ type: 'retrieval', consumed: false, items: [{ id: 'adventurebackpack:copterPack', meta: 0, count: 1, name: 'Copter Pack' }] }],
      rewards: [{ type: 'item', items: [{ id: GT, meta: 32000, count: 10, name: 'Copper Coin' }] }],
    },
    {
      id: 'a81f1f2c-3d7e-4a4c-9a55-1f2e3d4c5b6a',
      name: 'Night Watch',
      line: 'Tier 0 - Stone Age',
      description: 'The nights are dangerous. Thin out the zombies, then visit the old watchtower and bring a bucket of water.',
      requires: [],
      tasks: [
        { type: 'hunt', target: 'Zombie', count: 10 },
        { type: 'location', location: { x: 120, y: 70, z: -340, dim: 0 } },
        { type: 'fluid', fluids: [{ fluid: 'water', mb: 1000 }] },
      ],
      rewards: [],
    },
  ]
}

// ── Items, recipes, crafting ──

/** Takes up to n matching ones from a group of items and returns what was taken (by kind). */
function takeItems<T extends { id: string; meta: number; name: string; count: number }>(
  items: T[],
  fits: (item: T) => boolean,
  n: number,
): { id: string; meta: number; name: string; count: number }[] {
  const taken: { id: string; meta: number; name: string; count: number }[] = []
  for (const stack of items) {
    if (n <= 0) break
    if (!fits(stack) || stack.count <= 0) continue
    const take = Math.min(stack.count, n)
    stack.count -= take
    n -= take
    taken.push({ id: stack.id, meta: stack.meta, name: stack.name, count: take })
  }
  return taken
}

/**
 * Puts something into the inventory: stacked onto the slot that has the same kind (the limit of 64 per stack is
 * ignored here), otherwise into an empty slot.
 */
function putInInventory(bot: MockBot, item: { id: string; meta: number; name: string }, count: number): void {
  if (count <= 0) return
  const stack = bot.inventory.find((i) => i.id === item.id && i.meta === item.meta)
  if (stack) {
    stack.count += count
    return
  }
  let slot = 0
  while (bot.inventory.some((i) => i.slot === slot)) slot++
  bot.inventory.push({ slot, id: item.id, meta: item.meta, count, name: item.name })
}

/**
 * The recipe book that comes with the mock bridge: enough to go through "give it a goal and it does the rest":
 * Copter Pack needs Copter Blades (3x3 by hand, with screws and a screwdriver that only wears and isn't consumed) and
 * a Copter Engine (only a machine recipe);
 * screws only have a machine recipe; planks and sticks are 2x2; iron ingots are smelted in a furnace.
 */
export function defaultRecipeBook(): MockRecipeItem[] {
  const GT = 'gregtech:gt.metaitem.01'
  return [
    {
      id: 'adventurebackpack:copterPack',
      meta: 0,
      name: 'Copter Pack',
      crafting: [
        {
          gives: 1,
          grid: '3x3',
          ingredients: [
            { count: 1, id: 'adventurebackpack:backpackComponent', meta: 6 },
            { count: 1, id: 'adventurebackpack:backpackComponent', meta: 5 },
            { count: 4, ore: 'plateSteel' },
          ],
        },
      ],
    },
    {
      id: 'adventurebackpack:backpackComponent',
      meta: 6,
      name: 'Copter Blades',
      crafting: [
        {
          gives: 1,
          grid: '3x3',
          ingredients: [
            { count: 4, id: 'IC2:itemRecipePart', meta: 12 },
            { count: 3, ore: 'screwSteel' },
            { count: 1, ore: 'craftingToolScrewdriver', tool: true },
          ],
        },
      ],
    },
    {
      id: 'adventurebackpack:backpackComponent',
      meta: 5,
      name: 'Copter Engine',
      machines: [
        {
          machine: 'Assembler',
          tier: 'LV',
          eut: 30,
          seconds: 10,
          inputs: [
            { id: GT, meta: 32600, name: 'Electric Motor (LV)', count: 2 },
            { id: GT, meta: 17305, name: 'Steel Plate', count: 4 },
            { id: 'gregtech:gt.integrated_circuit', meta: 2, name: 'Programmed Circuit', count: 0, notConsumed: true },
          ],
          outputs: [{ id: 'adventurebackpack:backpackComponent', meta: 5, name: 'Copter Engine', count: 1 }],
        },
      ],
    },
    { id: 'IC2:itemRecipePart', meta: 12, name: 'Shaft (Refined Iron)' },
    {
      id: GT,
      meta: 27305,
      name: 'Steel Screw',
      ores: ['screwSteel'],
      machines: [
        { machine: 'Lathe', tier: 'LV', eut: 16, seconds: 2.5, inputs: [{ id: GT, meta: 26305, name: 'Steel Bolt', count: 1 }], outputs: [{ id: GT, meta: 27305, name: 'Steel Screw', count: 1 }] },
        ...[8, 24, 30].map((eut) => ({
          machine: 'Fluid Solidifier',
          tier: eut <= 8 ? 'ULV' : 'LV',
          eut,
          seconds: 1.6,
          inputs: [{ id: GT, meta: 32307, name: 'Mold (Screw)', count: 0, notConsumed: true }],
          fluidInputs: [{ name: 'Molten Steel', mb: 18 }],
          outputs: [{ id: GT, meta: 27305, name: 'Steel Screw', count: 1 }],
        })),
      ],
    },
    { id: GT, meta: 17305, name: 'Steel Plate', ores: ['plateSteel'] },
    { id: GT, meta: 11305, name: 'Steel Ingot', ores: ['ingotSteel'] },
    {
      // The one verified in the real base: a lathe turns steel ingots into steel rods and gives two small piles of
      // steel dust along with them
      id: GT,
      meta: 23305,
      name: 'Steel Rod',
      ores: ['stickSteel'],
      machines: [
        {
          machine: 'Lathe',
          tier: 'LV',
          eut: 16,
          seconds: 8,
          inputs: [{ id: GT, meta: 11305, name: 'Steel Ingot', count: 1 }],
          outputs: [
            { id: GT, meta: 23305, name: 'Steel Rod', count: 1 },
            { id: GT, meta: 1305, name: 'Small Pile of Steel Dust', count: 2 },
          ],
        },
      ],
    },
    { id: 'gregtech:gt.metatool.01', meta: 22, name: 'Screwdriver', ores: ['craftingToolScrewdriver'] },
    { id: 'minecraft:log', meta: 0, name: 'Oak Wood', ores: ['logWood'] },
    { id: 'minecraft:planks', meta: 0, name: 'Oak Wood Planks', ores: ['plankWood'], crafting: [{ gives: 4, grid: '2x2', ingredients: [{ count: 1, ore: 'logWood' }] }] },
    { id: 'minecraft:stick', meta: 0, name: 'Stick', ores: ['stickWood'], crafting: [{ gives: 4, grid: '2x2', ingredients: [{ count: 2, ore: 'plankWood' }] }] },
    { id: 'minecraft:iron_ingot', meta: 0, name: 'Iron Ingot', ores: ['ingotIron'], smeltedFrom: [{ id: 'minecraft:iron_ore', meta: 0, name: 'Iron Ore', count: 1 }] },
    { id: 'minecraft:cobblestone', meta: 0, name: 'Cobblestone', ores: ['cobblestone'] },
  ]
}

// ── Blueprints ──

interface BlueprintPlan {
  blueprint: MockBlueprint
  /** Where the blueprint's lowest corner is in the world. */
  ox: number
  oy: number
  oz: number
  /** The area really handled (world coordinates). */
  x1: number
  y1: number
  z1: number
  x2: number
  y2: number
  z2: number
  only?: Set<string>
  skip: Set<string>
  clear: Set<string>
  clearNatural: boolean
  clearPlants: boolean
}

/** A blueprint's name is its file name without the extension: no directories and no hidden files. */
function blueprintName(raw: unknown): string {
  if (typeof raw !== 'string') throw new RpcError('bad_request', 'missing or non-text field: name')
  const name = raw.endsWith('.schematic') ? raw.slice(0, -'.schematic'.length) : raw
  if (name.length === 0 || name.length > 80 || name.startsWith('.') || name.includes('..') || /[/\\:*?"<>|\u0000-\u001f]/.test(name)) {
    throw new RpcError('bad_request', `not a usable blueprint name: ${name}`)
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

/** How many blocks of this kind the inventory has. */
function carried(bot: MockBot, kind: { id: string; meta: number }): number {
  return bot.inventory.filter((i) => i.id === kind.id && i.meta === kind.meta).reduce((n, i) => n + i.count, 0)
}

/** Takes one block of this kind from a group of items; returns false when there is none. */
function takeOne(items: { id: string; meta: number; count: number }[], kind: { id: string; meta: number }): boolean {
  const stack = items.find((i) => i.id === kind.id && i.meta === kind.meta && i.count > 0)
  if (!stack) return false
  stack.count--
  return true
}

/** supply / dropoff: a position or an array of positions. */
function positions(v: unknown): { x: number; y: number; z: number }[] {
  const list = Array.isArray(v) ? v : v === undefined || v === null ? [] : [v]
  return list.filter((p): p is { x: number; y: number; z: number } => p !== null && typeof p === 'object' && typeof (p as Json).x === 'number')
}

/**
 * A blueprint that comes with the mock bridge: a 5×4×5 cobblestone hut (floor, four walls, roof) with a chest inside
 * and a doorway two blocks high in the south wall.
 * The bot can place cobblestone; the chest has to be placed by a person.
 */
export function hutBlueprint(name: string): MockBlueprint {
  const size = { x: 5, y: 4, z: 5 }
  const cells = new Uint16Array(size.x * size.y * size.z)
  for (let y = 0; y < size.y; y++) {
    for (let z = 0; z < size.z; z++) {
      for (let x = 0; x < size.x; x++) {
        const shell = y === 0 || y === size.y - 1 || x === 0 || x === size.x - 1 || z === 0 || z === size.z - 1
        const doorway = x === 2 && z === size.z - 1 && (y === 1 || y === 2)
        if (shell && !doorway) cells[x + (y * size.z + z) * size.x] = 1
      }
    }
  }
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
    switch (type) {
      case 1:
        return buf.readInt8(at++)
      case 2:
        at += 2
        return buf.readInt16BE(at - 2)
      case 3:
        at += 4
        return buf.readInt32BE(at - 4)
      case 4:
        at += 8
        return buf.readBigInt64BE(at - 8)
      case 5:
        at += 4
        return buf.readFloatBE(at - 4)
      case 6:
        at += 8
        return buf.readDoubleBE(at - 8)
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
        const out: unknown[] = []
        for (let i = 0; i < n; i++) out.push(payload(itemType))
        return out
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
      case 11: {
        const n = buf.readInt32BE(at)
        at += 4 + n * 4
        return undefined
      }
      default:
        throw new Error(`unknown NBT tag ${type}`)
    }
  }
  if (buf.readUInt8(at++) !== 10) throw new Error('the root is not a compound tag')
  text()
  return payload(10) as Json
}

/**
 * Reads a Schematica .schematic file into a fake blueprint. As with the real mod, blocks are matched by the registry
 * names in the file (SchematicaMapping),
 * and anything that isn't a usable blueprint gives bad_request with the reason (in the real mod's words).
 */
/**
 * The answer of blueprint.read, like the real body: the material list of the whole blueprint (largest first, with
 * byHand for what a person has to place), plus the cells in the box from..to
 * (palette + "index, run length", written as in world.blocks). At most 262144 cells at a time; cells:false gives only
 * the material list.
 */
export function readBlueprintAnswer(b: MockBlueprint, p: Record<string, unknown>): Record<string, unknown> {
  const counts = new Array<number>(b.kinds.length).fill(0)
  for (const index of b.cells) counts[index]!++
  const kind = (k: MockBlueprint['kinds'][number]): Record<string, unknown> => ({ id: k.id, meta: k.meta, name: k.name, ...(k.byHand !== undefined ? { byHand: k.byHand } : {}) })
  const materials = b.kinds
    .map((k, index) => ({ k, n: counts[index]! }))
    .filter(({ n }, index) => index > 0 && n > 0)
    .sort((x, y) => y.n - x.n)
    .map(({ k, n }) => ({ ...kind(k), count: n }))
  const out: Record<string, unknown> = { name: b.name, size: b.size, blocks: materials.reduce((n, m) => n + (m.count as number), 0), materials }
  if (p.cells === false) return out
  const corner = (v: unknown, fallback: { x: number; y: number; z: number }) => {
    const o = v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : undefined
    return o ? { x: Number(o.x ?? fallback.x), y: Number(o.y ?? fallback.y), z: Number(o.z ?? fallback.z) } : fallback
  }
  const from = corner(p.from, { x: 0, y: 0, z: 0 })
  const far = corner(p.to, { x: b.size.x - 1, y: b.size.y - 1, z: b.size.z - 1 })
  const to = { x: Math.min(far.x, b.size.x - 1), y: Math.min(far.y, b.size.y - 1), z: Math.min(far.z, b.size.z - 1) }
  if (from.x < 0 || from.y < 0 || from.z < 0 || to.x < from.x || to.y < from.y || to.z < from.z) {
    throw new RpcError('bad_request', `from and to are positions inside the plan, counted from 0 at its lowest corner; it is ${b.size.x} x ${b.size.y} x ${b.size.z}`)
  }
  const [sx, sy, sz] = [to.x - from.x + 1, to.y - from.y + 1, to.z - from.z + 1]
  if (sx * sy * sz > 262144) {
    throw new RpcError('too_large', `that is ${sx * sy * sz} cells; one read gives at most 262144: give from and to and read the plan a part at a time (cells:false gives the materials alone)`)
  }
  const palette: Record<string, unknown>[] = [{ id: 'minecraft:air', meta: 0 }]
  const index = new Map<number, number>([[0, 0]])
  const runs: number[] = []
  for (let y = from.y; y <= to.y; y++) {
    for (let z = from.z; z <= to.z; z++) {
      for (let x = from.x; x <= to.x; x++) {
        const k = b.cells[x + (y * b.size.z + z) * b.size.x]!
        if (!index.has(k)) index.set(k, palette.push(kind(b.kinds[k]!)) - 1)
        const i = index.get(k)!
        if (runs.length > 0 && runs[runs.length - 2] === i) runs[runs.length - 1]!++
        else runs.push(i, 1)
      }
    }
  }
  return { ...out, x: from.x, y: from.y, z: from.z, sx, sy, sz, palette, runs }
}

export function readSchematic(name: string, bytes: Buffer): MockBlueprint {
  const bad = (message: string) => new RpcError('bad_request', message)
  let tag: Json
  try {
    tag = readNbt(zlib.gunzipSync(bytes))
  } catch {
    throw bad('not a .schematic file (it is not gzip-compressed NBT)')
  }
  const size = { x: Number(tag.Width ?? 0), y: Number(tag.Height ?? 0), z: Number(tag.Length ?? 0) }
  if (!(size.x > 0 && size.y > 0 && size.z > 0)) throw bad('the file gives no size')
  if (size.y > 256) throw bad(`the plan is ${size.y} high; the world is 256`)
  const volume = size.x * size.y * size.z
  const ids = tag.Blocks
  const data = tag.Data
  if (!Buffer.isBuffer(ids) || !Buffer.isBuffer(data) || ids.length !== volume || data.length !== volume) {
    throw bad('the block data does not match the size the file gives')
  }
  const names = new Map<number, string>()
  const mapping = tag.SchematicaMapping
  if (mapping !== null && typeof mapping === 'object') {
    for (const [blockId, n] of Object.entries(mapping as Json)) if (typeof n === 'number') names.set(n & 0xffff, blockId)
  }
  if (names.size === 0) throw bad('the file does not say which blocks its numbers stand for; save it with Schematica')
  // Ids above 255 have their high bits in the nibbles of AddBlocks. There are two habits of which nibble belongs to
  // which cell, and the right one is where every id has a name.
  const nibbles = Buffer.isBuffer(tag.AddBlocks) && tag.AddBlocks.length >= Math.floor((volume + 1) / 2) ? tag.AddBlocks : undefined
  const idAt = (i: number, schematicaOrder: boolean): number => {
    if (!nibbles) return ids[i]!
    const b = nibbles[i >> 1]!
    return ids[i]! | (((i & 1) === 0) === schematicaOrder ? b >> 4 : b & 0xf) << 8
  }
  const allKnown = (order: boolean): boolean => {
    for (let i = 0; i < volume; i++) if (!names.has(idAt(i, order))) return false
    return true
  }
  let schematicaOrder = true
  if (nibbles && !allKnown(true)) {
    if (!allKnown(false)) throw bad('the block ids do not match the block names in the file')
    schematicaOrder = false
  }

  const kinds: MockBlueprint['kinds'] = [{ id: 'minecraft:air', meta: 0, name: 'Air' }]
  const kindOf = new Map<string, number>()
  const cells = new Uint16Array(volume)
  for (let i = 0; i < volume; i++) {
    const blockId = names.get(idAt(i, schematicaOrder))
    if (blockId === undefined) throw bad('the file uses a block id it gives no name for')
    if (blockId === 'minecraft:air') continue
    const meta = data[i]! & 0xf
    const key = `${blockId}/${meta}`
    let index = kindOf.get(key)
    if (index === undefined) {
      index = kinds.length
      const why = byHandReason(blockId)
      kinds.push({ id: blockId, meta, name: blockLabel(blockId), ...(why ? { byHand: why } : {}) })
      kindOf.set(key, index)
    }
    cells[i] = index
  }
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

  const help = [
    'chat <player> <text>     say something in public chat',
    'whisper <player> <text>  whisper to the bot',
    'done                     the current task finishes (a blueprint task goes by the materials in the inventory and supply; too few is no_material)',
    'fail <code> [text]       the current task fails (e.g. fail no_tool there is no pickaxe)',
    'join <player> / leave <player>',
    'hurt <health>            the bot is hurt and has this much health left',
    'die                      the bot dies (and respawns by itself after a second or so)',
    'kick                     the bot is kicked',
    'drop                     breaks all connections (a short disconnect)',
    'restart                  the server restarts (a new epoch)',
    'status                   prints the state of the bot',
  ].join('\n')

  const rl = readline.createInterface({ input: process.stdin })
  rl.on('line', (line) => {
    const [cmd, a, ...rest] = line.trim().split(/\s+/)
    const text = rest.join(' ')
    try {
      switch (cmd) {
        case 'chat':
          bridge.chat(a ?? 'Steve', text)
          break
        case 'whisper':
          bridge.whisper(botName, a ?? 'Steve', text)
          break
        case 'done':
          bridge.completeTask(botName)
          break
        case 'fail':
          bridge.finishTask(botName, { error: { code: a ?? 'stuck', message: text || 'failed by hand' } })
          break
        case 'join':
          bridge.emit('player.join', { player: a ?? 'Alex', uuid: 'uuid-x' })
          break
        case 'leave':
          bridge.emit('player.leave', { player: a ?? 'Alex', uuid: 'uuid-x' })
          break
        case 'hurt':
          bridge.emit('bot.hurt', { bot: botName, source: 'zombie', amount: 4, health: Number(a ?? 5) })
          break
        case 'die':
          bridge.kill(botName)
          break
        case 'kick':
          bridge.kick(botName)
          break
        case 'drop':
          bridge.dropConnections()
          break
        case 'restart':
          bridge.restart()
          break
        case 'status':
          console.log(JSON.stringify(bridge.bots.get(botName), null, 2))
          break
        case 'help':
          console.log(help)
          break
        case undefined:
        case '':
          break
        default:
          console.log(`unknown command: ${cmd}\n${help}`)
      }
    } catch (e) {
      console.log(`failed: ${e instanceof Error ? e.message : String(e)}`)
    }
  })
  // Print what the bot says and the commands it runs to the terminal
  let printedChat = 0
  let printedCommands = 0
  setInterval(() => {
    while (printedChat < bridge.chatLog.length) {
      const c = bridge.chatLog[printedChat++]!
      console.log(`<${c.bot}> ${c.message}`)
    }
    while (printedCommands < bridge.commandLog.length) {
      const c = bridge.commandLog[printedCommands++]!
      console.log(`${c.bot} runs the command /${c.command}`)
    }
  }, 200)
}

if (import.meta.main) {
  standalone().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
