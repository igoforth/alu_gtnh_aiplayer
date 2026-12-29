// The data shapes in docs/PROTOCOL.md (version 1).
// The protocol asks both sides to ignore fields they don't know, and the body is still being developed, so most
// fields here are treated as possibly missing.

export const PROTOCOL_VERSION = 4
export const MAX_LINE_BYTES = 4 * 1024 * 1024

export interface BlockPos {
  x: number
  y: number
  z: number
}

export interface Vec3 {
  x: number
  y: number
  z: number
}

export interface Item {
  /** This particular stack's fluid contents, read from the item (not its name or recipe sample). */
  fluidContainer?: Tank
  /** Actual damage state, separate from normalized selector meta and rounded durability. */
  rawDamage?: number
  maxDamage?: number
  /** A GregTech tool's wear in its own points: used so far, and the most it takes. */
  wearUsed?: number
  wearMax?: number
  id: string
  meta?: number
  count: number
  /** Display name in the server's language, only for people and the model to read, not for matching. */
  name?: string
  /**
   * In a container listing, where stacks of a kind are merged: the slots whose stack carries data of its own (at most
   * 8 named; moreDataSlots counts the rest). world.stacks reads them.
   */
  dataSlots?: number[]
  moreDataSlots?: number
}

/** A stack someone holds or wears, as a bystander sees it. data: it carries data of its own (world.stacks reads it). */
export interface EquippedItem extends Item {
  durability?: number
  customName?: string
  attackDamage?: number
  enchantDamage?: number
  armorPoints?: number
  /** For armor: feet, legs, chest or head. */
  place?: string
  data?: boolean
  /** For a player's armor: worn but not drawn, so a bystander sees the skin there (the Cosmetic Armor mod). */
  hidden?: boolean
  /** For a player's armor: the cosmetic piece a bystander sees drawn in its place. */
  shownAs?: Item
}

/** One stack as world.stacks gives it: empty for an empty slot; data only for a slot that was asked for. */
export interface StackInfo extends Partial<Item> {
  slot: number
  empty?: boolean
  durability?: number
  /** The name someone gave this stack, when it has one. */
  customName?: string
  /** The item's own attack damage bonus, as its tooltip says ("+6 Attack Damage"), and what its enchantments add. */
  attackDamage?: number
  enchantDamage?: number
  /** How long this stack's data is, in characters (the listing without slots). */
  dataChars?: number
  /** What the stack carries: its saved data, the keys its mod's own. */
  data?: unknown
  pathNotFound?: boolean
}

export interface StacksResult {
  where?: 'container' | 'inventory' | 'held'
  /** How many slots the inventory has. */
  slots?: number
  stacks?: StackInfo[]
  dataCut?: boolean
}

export interface InventoryItem extends Item {
  slot: number
  /** Fraction of durability left; tools only. */
  durability?: number
}

export interface ItemFilter {
  id: string
  meta?: number
  count?: number
}

export type TaskState = 'queued' | 'running' | 'done' | 'failed' | 'canceled'

/**
 * Who uses a block with a screen and who waits for it (protocol 4). A block is used in turns: by the bot that is at
 * it (a screen it has open, a task working there), by the bot that left a batch in the machine until its products
 * are out, and by a player who has its screen open. ticks: for how long, in game ticks.
 */
export interface BlockTurns {
  /** how: "screen" or "task" for someone at the block, "batch" for a bot that left one in the machine. */
  holder?: { bot?: string; player?: string; how?: string; ticks?: number; batch?: boolean }
  /** Players who have the screen open besides the holder. */
  players?: string[]
  /** The bots waiting, the next first. */
  waiting?: { bot: string; ticks?: number }[]
  /** The bot whose claim lapsed with its products still in the machine. */
  lapsed?: { bot: string; ticks?: number }
}

/** The turn a bot waits for: the block the line is kept at (a multiblock's controller), and its place in it, from 1. */
export interface AwaitedTurn extends BlockTurns {
  x: number
  y: number
  z: number
  place?: number
  /** The same in the body's words. */
  text?: string
}

/** What feeds a block by itself: a piece joined to one of its faces, or (cover: true) a cover on one. */
export interface Feed {
  x?: number
  y?: number
  z?: number
  cover?: boolean
  id?: string
  meta?: number
  name?: string
  kind?: string
  face?: string
  setting?: string
  /** For a multiblock: the input bus or hatch it feeds. */
  into?: { x: number; y: number; z: number; kind?: string }
}

export interface TaskInfo {
  id: string
  type: string
  /** The arguments given at the start (the real mod puts type in here too). */
  params?: Record<string, unknown>
  /**
   * Always queued in the response to task.start, even if it begins right away; the actual start has its own running
   * task.update.
   */
  state: TaskState
  /** turn: the turn the task waits for at a block someone else holds; note then says the same in words. */
  progress?: { done?: number; total?: number; phase?: string; note?: string; turn?: AwaitedTurn }
  createdAt?: number
  startedAt?: number
  finishedAt?: number
  /** The task started again from its arguments (a server restart, the bot offline): its result counts from then. */
  resumed?: boolean
  /** The screen the bot had open, which the body closed to start this task. Absent when none was open. */
  closedScreen?: ClosedScreen
  /**
   * What has been accomplished so far; also present while running, on failure and on cancel. Known fields:
   * - area tasks (dig / place / clear / fill / flatten): removed, placed, skipped ({reason: count}), skippedExamples
   *   ([{x,y,z,reason}]), freeSlots; flatten also has level, clear also has clearedDownTo; climbingBlocksLeftStanding
   *   is how many blocks placed to reach high places couldn't be removed at the end
   * - deposit: moved, freeSlots; withdraw: moved, missing ([{id,meta?,count}], what the chest was short of. Note that
   *   the task is still done when there isn't enough); haul: moved, trips; collect: pickedUpStacks; give: dropped
   * - movement: block ({x,y,z}); home also has dim
   * - craft: crafted (how many were gained), item ({id,meta,name}), freeSlots
   * - process with input: put is how many items were put in. The compatibility field outputs (outputsBasis:
   *   positiveInventoryDeltaSinceLoad) is the net positive gain in the inventory since loading, by id/meta, and may
   *   include returned inputs, products or things picked up elsewhere. collected is what was actually received
   *   through the GUI while taking the output (including stock already there); returnedInputs is what was actually
   *   taken back from the input slots. The two are counted by operation, so one kind of item can be partly in each.
   *   All three are [{id,meta,name,count}].
   *   rounds / made / madeFluids are the rounds, items and fluids observed to be completed; elsewhere is the net gain
   *   of matching items in surrounding containers.
   *   fluids is a snapshot of tanks/output hatches at the end; fluidChanges is {fluid,before,after,delta} (mB) per
   *   fluid for the readable stock, not a record of transfers.
   *   Without new input (observedExisting), outputs is what was actually received, and observedMade /
   *   observedMadeFluids count only what was completed while observing.
   *   Without collect the task ends once the machine has started (left: true) and takes nothing out; with it,
   *   timedOut means the wait limit was reached, takenNearby ([{x,y,z,name,items,failure?}]) is what was taken back
   *   out of the containers the machine pushed products into, pickedUp / dropsLeft are products picked up off the
   *   ground around it and those still lying there, fluidsTaken ([{fluid,amount,x,y,z}], mB) is what went into
   *   carried containers at each tank, and fluidsLeft ([{fluid,amount,x,y,z,reason}]) is wanted fluid still in a
   *   tank and why.
   * - use: used (name of the thing used in hand), gained / lost ([{id,meta,name,count}], what the inventory gained or
   *   lost), left (the requested button, reported even when preparation failed), clicks (actual attempts; 0 means it
   *   never clicked), openedScreen (right-clicking opened a screen, which has been closed), health, food, freeSlots,
   *   signs ([{x,y,z,text}], the signs the clicks placed and what they say now), signWanted (text was given)
   * - blueprint: the fields of area tasks plus needsClimbingBlocks; at the end of the task (success or failure) also
   *   now ({cells,done,toPlace,byHand,blocked,extra,unloaded?}, the world compared with the blueprint) and up to 8
   *   entries each of materials (still missing), byHandBlocks, blockedBy and extraBlocks, shaped like the fields of
   *   the same names in BlueprintCheck
   */
  result?: Record<string, unknown>
  /**
   * Failure codes and detail: unreachable (can't walk there, or farther than the walking limit of 256 blocks; may
   * have x y z), stuck, no_tool (block, x y z), no_material (missing, item or items; for blueprint tasks missing is
   * [{id,meta,name,count}], how much is short of each, possibly with supplyProblem), inventory_full, container_full,
   * denied (refused by the server's spawn protection, a land claim or another mod: can't dig, place, or open the
   * chest; may have block and x y z, and protection when it is the server's own protection, see Protection), invalid
   * (bad arguments, or the server rejected the command, such as a home that doesn't exist), interrupted (went
   * offline, died, was taken to another dimension), internal, busy (the recipe index is still being built).
   * When a craft task fails with no_material, missing is [RecipeIngredient] (how much is short of each, without
   * have).
   * When a process task fails with invalid (the machine didn't take the ingredients or didn't start), detail is that
   * machine's state (MachineInfo).
   *
   * Observed in practice: when a task fails at the very moment it starts (for example because the target is too far
   * away), the body sends the failed task.update twice in a row, the first without finishedAt.
   */
  error?: { code: string; message?: string; detail?: Record<string, unknown> }
}

export interface BotThreat {
  state: 'fight' | 'evade' | 'cornered' | 'wary'
  threats?: { uuid?: string; kind: string; health?: number; maxHealth?: number; distance?: number }[]
  more?: number
  weighing?: { margin?: number; secondsToKillThem?: number; secondsToBeKilled?: number; health?: number; hit?: number; weapon?: string; allies?: number; theirHitsGuessed?: boolean }
  seconds?: number
  task?: string
}

export interface BotStatus {
  name: string
  uuid?: string
  online: boolean
  dim?: number
  pos?: Vec3
  block?: BlockPos
  yaw?: number
  pitch?: number
  onGround?: boolean
  /** The game lets it start flying by itself (creative mode, or something worn or carried grants it); absent when not. */
  canFly?: boolean
  /** It is in that flight; absent when not. */
  flying?: boolean
  sprinting?: boolean
  inWater?: boolean
  health?: number
  maxHealth?: number
  food?: number
  xpLevel?: number
  /** The effects on it now (potions and what mods put on a player); absent when there are none. */
  effects?: { name: string; level: number; seconds: number }[]
  /** How fast it walks against a player with nothing acting on them (0.5: half as fast; 1: as fast). An older body leaves it out when it is 1, or always. */
  walkSpeed?: number
  heldSlot?: number
  held?: Item | null
  inventory?: InventoryItem[]
  armor?: (Item | null)[]
  /** Things worn outside the armor slots (the back slot of the adventure backpack mod); absent when there are none. */
  worn?: WornItem[]
  /**
   * How far the feet are above the first block below that can hold a person (or a liquid surface); 0 when standing on
   * the ground; absent when there is nothing within 256 blocks below or it isn't loaded.
   */
  aboveGround?: number
  /** How far it actually moved in the last tick (blocks, 20 ticks a second): 0 when standing or hovering. */
  motion?: Vec3
  freeSlots?: number
  task?: TaskInfo | null
  queue?: TaskInfo[]
  settings?: Record<string, unknown>
  /**
   * Creatures are after it and its body is dealing with them by itself; absent when none is. state: fight, evade,
   * cornered, or wary (something is after it and the body has not been taken yet). threats: up to 8 of them, more:
   * how many further ones. weighing: the times it compares. seconds: how long it has gone on. task: the task set aside.
   */
  threat?: BotThreat
  /** It has a skin: online, the one others are shown; offline, the one it logs in with (old bodies never say). */
  skin?: boolean
  /** bot.profile only: it was online, changed, and could not log back in; it is offline now. */
  rejoinError?: string
}

/** A Minecraft account's signed `textures` property, which the game shows as the player's skin. */
export interface SkinProperty {
  value: string
  signature: string
}

/**
 * A thing worn outside the armor slots: where (slot, such as "back"), what it is, the tanks it shows players (fuel
 * and the like), and the data it stores itself (as is).
 */
export interface WornItem extends Item {
  slot: string
  tanks?: Tank[]
  /**
   * The data the thing stores itself (NBT): keys are named by its mod, values are as is; dataCut is set when overlong
   * parts were cut.
   */
  data?: unknown
  dataCut?: boolean
}

/**
 * One entry of bot.keys: a key added by a mod whose press is sent to the server. key is the name the game itself
 * gives it.
 */
export interface KeyInfo {
  key: string
  /** What the game's "Controls" settings call it (English). */
  name?: string
  /** Which group (which mod) it belongs to in the "Controls" settings. */
  category?: string
}

/**
 * A screen drawn only in a mod's client, which the body doesn't draw for it (the server has no such screen, so it
 * can't be opened): what it is, which item to right-click or which key opens it in the client, and which protocol
 * methods do what its buttons do. clientOnly in bot.keys lists those that have a key; screen.open includes it in its
 * result when holding that item.
 */
export interface ClientOnlyScreen {
  screen: string
  item?: { id: string }
  key?: string
  keyName?: string
  /** The protocol methods that do what its buttons do (quest.submit, …). */
  instead?: string[]
  /** From screen.open: the sentence the body says (English). */
  text?: string
}

/**
 * The result of bot.key: the changes visible after the press. screen: the screen open afterwards (or the one that was
 * open before and closed by the press); changed: values that changed in the data stored by worn things (key is the
 * path below slot; an empty key means the thing itself was replaced); said: what this press made the game tell it
 * (including what that mod prints in the client). With no change at all there is only key.
 */
export interface KeyPressResult {
  key: string
  screen?: ScreenState
  changed?: { slot: string; key: string; was?: string; now?: string }[]
  said?: string[]
}

export interface PlayerInfo {
  name: string
  uuid?: string
  dim?: number
  pos?: Vec3
  isBot?: boolean
}

export interface ServerInfo {
  tick?: number
  tps?: number
  tickMs?: number
  worldTime?: number
  dayTime?: number
  isDay?: boolean
  raining?: boolean
  difficulty?: string | number
  players?: PlayerInfo[]
  bots?: string[]
  /** The loaded world's id and the save's name, as in the hello result. */
  worldId?: string
  worldName?: string
}

/** One piece of one network in one block, and the sides it is joined on. */
export interface WiringPiece {
  /** The kind of network: pieces join only within one kind ("GregTech cable", "EnderIO item conduit"). */
  kind: string
  name: string
  joined: string[]
  /** Per side, something about that join ("mode input", "input disabled: …"). */
  notes?: Record<string, string>
  /** Per face, a device that sits on the piece inside the block itself (an ME terminal on a cable). */
  parts?: Record<string, string>
  /** Summary of this piece's own state or role ("subtract mode, facing north, out 7/15", "2x3 screen"). */
  detail?: string
  /** The network does not serve this piece now (no power, no channel, locked or disabled). */
  idle?: boolean
}

/** One network followed from one piece along its real joins. */
export interface WiringNetwork {
  kind: string
  pieces: number
  /** False when the walk stopped short: at its limit (beyond) or at chunks that are not loaded (unloaded). */
  whole: boolean
  names: { name: string; count: number }[]
  min: BlockPos
  max: BlockPos
  /** Pieces joined to three or more other pieces. */
  branches: number
  idle?: number
  /** Signal range (0..15) across the walked pieces, for redstone circuits. */
  signal?: { min: number; max: number }
  /** Active devices walked as pieces of this network (logic gates, comparators, timers, OC components, hoppers, pipeline endpoints). */
  devices?: (BlockPos & { name: string; note?: string })[]
  devicesNotListed?: number
  /** What the network is joined to that is not a piece of it: the block and the face entered, or a device on a piece's own face. */
  ends?: (BlockPos & { name: string; face?: string; onFace?: string; note?: string })[]
  endsNotListed?: number
  /**
   * Two pieces of this kind side by side that are not joined. reachedAnotherWay: the walk reached b all the same, along
   * other pieces; absent when b was not reached and the walk was not whole.
   */
  notJoined?: { a: BlockPos; b: BlockPos; side: string; reachedAnotherWay?: boolean; why?: string }[]
  notJoinedNotListed?: number
  /** A piece's side that is not joined to the block next to it though it could be. */
  open?: (BlockPos & { side: string; next: string })[]
  openNotListed?: number
  /** A piece's side that is set to join, with no block there that can take a join (air, or next: a plain block). */
  loose?: (BlockPos & { side: string; next?: string })[]
  looseNotListed?: number
  deadEnds?: BlockPos[]
  deadEndsNotListed?: number
  notes?: (BlockPos & { side: string; note: string })[]
  notesNotListed?: number
  beyond?: BlockPos[]
  beyondNotListed?: number
  unloaded?: BlockPos[]
  unloadedNotListed?: number
}

/** One thing in an order's quote, or made by a crafting CPU: an item (id), a fluid (fluid; count in millibuckets), or neither (essentia). */
export interface OrderThing {
  id?: string
  fluid?: string
  meta?: number
  name?: string
  count: number
  notAnItem?: boolean
}

/** Where what is ordered at a place arrives. */
export interface OrderArrival {
  where: 'network' | 'inventory' | 'table' | 'ground'
  x?: number
  y?: number
  z?: number
  /** where:"inventory": the inventories touching the request pipe. */
  into?: BlockPos[]
  note?: string
}

/** order.offers: what a network offers at the place it takes orders. */
export interface OrderOffers {
  kind: string
  /** How many kinds match. */
  total: number
  /** Items as items are written; a fluid as {fluid, name, count} with count in millibuckets. */
  offers: (OrderThing & { craftable: boolean })[]
  /** How many kinds come after this page. */
  more?: number
  arrives: OrderArrival
}

/** order.status: what a network is working on, as far as it shows. */
export interface OrderStatus {
  kind: string
  /** False for a kind of network that shows nothing of its orders; note says so. */
  tracked: boolean
  note?: string
  cpus?: { name: string; busy: boolean; storage: number; coProcessors: number; making?: OrderThing; remaining?: number; of?: number; suspended?: boolean; by?: string }[]
  arrives: OrderArrival
}

/** What a network said an order would use and lack (an order task's result.quote). */
export interface OrderQuote {
  uses?: OrderThing[]
  /** An ME network: what it makes on the way. */
  crafts?: OrderThing[]
  missing?: OrderThing[]
  bytes?: number
  error?: string
  cpus?: { name: string; busy: boolean; storage: number; coProcessors: number; canTake: boolean }[]
}

export interface WiringTrace extends BlockPos {
  /** False when the block is not a cable, pipe or conduit the body reads. Absent with loaded:false. */
  piece?: boolean
  /** Only loaded:false, when the block's chunk is not loaded. */
  loaded?: boolean
  networks?: WiringNetwork[]
  /** Kinds the block also holds that "kind" left out. */
  notTraced?: string[]
}

/** One sub-part inside a ForgeMultipart block cell (ProjectRed wire or logic gate, microblock cover, torch). */
export interface MultipartPart {
  type?: string
  id?: string
  meta?: number
  name: string
  /** Face ("down".."east") or "center" slot occupied by the part, when it sits in one. */
  side?: string
  /** Output/front compass direction, for directional parts such as ProjectRed logic gates. */
  facing?: string
  /** Redstone signal strength (0..15), for redstone wires. */
  signal?: number
}

export interface BlockInfo {
  /** Who uses the block and who waits for it; absent when nobody does. */
  turns?: BlockTurns
  /** What brings things into it by itself (a multiblock's controller: into its input buses and hatches). */
  feeds?: Feed[]
  /** A native orientation stored separately from block meta. */
  orientation?: { front: string; source: string; placement: string }
  /** When the chunk isn't loaded there is only loaded:false (and the coordinates); all other fields are absent. */
  loaded?: boolean
  id?: string
  meta?: number
  name?: string
  air?: boolean
  solid?: boolean
  liquid?: boolean
  replaceable?: boolean
  hardness?: number
  tileEntity?: boolean
  inventory?: boolean
  /** A sign's four lines, empty ones included. */
  sign?: string[]
  covers?: Cover[]
  tanks?: Tank[]
  /** Sub-parts inside a ForgeMultipart cell (wires, gates, microblock covers). */
  parts?: MultipartPart[]
  /** Present when the block is a piece of a network (cable, pipe, conduit): one entry per piece it holds. */
  wiring?: WiringPiece[]
  // ── Present only when world.block is called with detail:true (or path): everything the block knows about itself,
  // with no assumptions by kind ──
  /** A block without data of its own (an ordinary block): one sentence saying so. */
  detail?: string
  /** The class of its tile entity. */
  class?: string
  /** The lines it reports to a scanner (GregTech machines have them). */
  says?: string[]
  /**
   * All of its saved data: keys are its own internal names, values are as is; items are converted to {item, meta,
   * count, name, …}.
   */
  saved?: unknown
  /**
   * Parts of saved were left out (too deep, lists too long, too much in total); the places left out say how to get
   * them.
   */
  savedCut?: boolean
  /** The whole listing left out the data the stacks in it carry (each says so in place): world.stacks reads it by slot. */
  stackDataOmitted?: boolean
  /** Only this part of saved was looked at. */
  path?: string
  /** That path doesn't exist: saved shows the top level. */
  pathNotFound?: boolean
  savedError?: string
}

export interface ScanResult {
  x1: number
  z1: number
  x2: number
  z2: number
  /** heights[z-z1][x-x1]: y of the highest block in the column that is neither air nor a plant; -1 if there is none */
  heights: number[][]
  /** Same shape; the values are indices into palette */
  tops?: number[][]
  palette?: string[]
  /** Which indices in palette are liquids. */
  liquidPalette?: number[]
  stats?: { minY?: number; maxY?: number; modeY?: number; meanY?: number; columns?: number; unloaded?: number }
  liquidColumns?: number
  tileEntities?: { x: number; y: number; z: number; id: string }[]
}

/**
 * world.blocks: which block is at each position of a box (for rough maps). At most 64 blocks per side.
 * x runs fastest, then z, then y: the index of position (x, y, z) relative to the lowest corner is (y * sz + z) * sx
 * + x.
 */
export interface WorldBlocks {
  /** The lowest corner of the box. */
  x: number
  y: number
  z: number
  /** Number of blocks along each side. */
  sx: number
  sy: number
  sz: number
  /** Index 0 is always air. Positions in unloaded chunks are recorded as an entry with id "?". */
  palette: { id: string; meta?: number }[]
  /** Palette indices alternating with run lengths: [index, count, index, count, …]. */
  runs: number[]
  /** How many positions are in unloaded chunks. */
  unloaded?: number
}

/** Experimental bot.snapshot: camera and blocks sampled in one server-thread request. */
export interface FirstPersonSnapshot {
  /** Server-thread snapshot assembly, excluding network/tick wait and response serialization. */
  captureDurationMs?: number
  version: 1
  bot: string
  dim: number
  tick: number
  time: number
  capturedAt: number
  camera: {
    eye: { x: number; y: number; z: number }
    look: { x: number; y: number; z: number }
    yaw: number
    pitch: number
  }
  blocks: WorldBlocks
}

export interface FindMatch {
  x: number
  y: number
  z: number
  id: string
  meta?: number
  dist?: number
}

/** A block right next to a container that moves things in or out by itself (a hopper, a pipe). */
export interface AttachedBlock {
  x: number
  y: number
  z: number
  name?: string
  /** hopper, item pipe, fluid pipe, pipe (pipes of other mods). */
  kind?: string
}

/**
 * A cover on one face of a machine or pipe (GregTech). Those that hold items (slot expansions) have slots / items:
 * these things aren't in the machine's own slots, and getting them takes sneak-right-clicking that face to open the
 * cover's own screen.
 */
export interface Cover {
  /** Which face: down / up / north / south / west / east. */
  side: string
  id?: string
  meta?: number
  name?: string
  /** Sneak-right-clicking this face opens its own screen. */
  screen?: boolean
  slots?: number
  usedSlots?: number
  items?: Item[]
  moreKinds?: number
}

/**
 * What is in a fluid tank right now. An empty tank has only a capacity. Some tanks of some machines aren't reported
 * to the outside, and those aren't in the list.
 */
export interface Tank {
  /** Registry name of the fluid (molten.steel), written as in the recipe book. */
  fluid?: string
  name?: string
  amount?: number
  capacity?: number
}

export interface ContainerInfo {
  x: number
  y: number
  z: number
  id: string
  name?: string
  /** Who uses the block and who waits for it; absent when nobody does. */
  turns?: BlockTurns
  /**
   * The own slots of a GregTech single-block machine or a bus: how many input slots (inputs) and output slots
   * (outputs), and how many are used; a bus has only slots.
   * The programmed circuit is a setting and takes no slot (circuit is the current number, 0 means none). slots is the
   * size of its whole inventory, including slots players don't put things in.
   */
  machineSlots?: { inputs?: number; inputsUsed?: number; outputs?: number; outputsUsed?: number; slots?: number; slotsUsed?: number; circuit?: number }
  slots?: number
  usedSlots?: number
  /**
   * Merged by item, listing at most the kinds of world.containers (60 by default); with more than that there is
   * moreKinds.
   * ME terminal: items is what the network lists (what a player sees in the terminal). own is how many of an entry
   * are in the network's own storage (storage cells, plus whatever no block can be read for: in another world, or
   * unreadable for the body); without own, all of them are its own. The rest is in chests, drawers and barrels that
   * storage buses face, or in other networks: those have their own entries (in this answer, or in the answer whose
   * range includes them).
   * me_network: a network read through an interface whose terminal isn't in this answer; items is what is in its own
   * storage (all counts are its own, so there is no own).
   */
  items?: (Item & { own?: number })[]
  moreKinds?: number
  /**
   * Absent: an ordinary container. "drawers": a drawer (Storage Drawers); counts in items are the real amounts in the
   * drawer, and slots is the number of drawer slots.
   * "drawer_controller": a drawer controller, which holds nothing itself; drawers is how many drawer blocks it
   * manages. "machine": a GregTech machine.
   * "me_terminal": a terminal of an ME network (Applied Energistics); items is what is stored in its network (real
   * amounts), without slots. A terminal isn't a place of storage but a way to read one.
   * "me_network": a network read through an interface whose terminal isn't in this answer. x,y,z is a terminal of the
   * network that reads it (network is its name, through the name of the network that reads it); withdraw there.
   *   items is what is in its own storage, and its key is the same as that of its own terminal (me:<network>).
   * "deep_storage": bulk storage for a single kind of item (JABBA's better barrels, GregTech super chests / quantum
   * chests and so on); the count in items is the real stock, and capacity is how much it holds in total.
   */
  kind?: 'drawers' | 'drawer_controller' | 'machine' | 'me_terminal' | 'me_network' | 'deep_storage' | (string & {})
  /** me_network: name of the network that reads it (x,y,z is a terminal of that network). */
  through?: string
  /**
   * ME networks (names) with a storage bus (one that works and can read things) facing this block, determined by the
   * buses around it; every answer reports the same for it.
   * Its contents are also visible in the terminals of those networks, and can be taken out there.
   */
  readBy?: string[]
  /**
   * Not within the queried range: a storage bus of a network listed here faces it (and it isn't in areas either, so
   * no other answer lists it); it is listed so that it is counted on its own.
   * Skip these when only blocks in range matter (looking for machines); there are none with radius 0.
   */
  outOfRange?: boolean
  /**
   * In another world (dimension): read by a network that spans worlds (a quantum bridge). A shared inventory counts
   * once together with the one here by its shared key; other blocks are one place per dimension plus position (not
   * the same place as the block at the same position in this world).
   */
  dim?: number
  /**
   * me_terminal: this network reads too many networks through interfaces and they weren't all followed; what those
   * networks store is in the terminal's list but not listed separately.
   */
  moreNetworks?: boolean
  drawers?: number
  /**
   * Several blocks open the same inventory (ender chests with the same owner and colors, JABBA ender barrels linked
   * with a tuning fork): their shared is the same, and the contents count once.
   */
  shared?: string
  /** deep_storage: how many it holds in total. */
  capacity?: number
  /** ME terminal: which face of the block it is on (down/up/north/south/west/east). */
  side?: string
  /**
   * ME terminal: false means it is dark (no power, no channel); items is empty then, which doesn't mean the network
   * has nothing.
   */
  online?: boolean
  /** ME terminal: which network it belongs to. The same for every terminal of one network. */
  network?: string
  /**
   * ME terminal: the contents of the same network are already listed at the terminal at this position, so items here
   * is empty (to avoid counting twice).
   */
  sameNetworkAs?: BlockPos
  /** How many kinds of things it holds in total: always for an ME network, otherwise when kinds were matched or paged. */
  kinds?: number
  /** With a match: how many of its kinds the match found. moreKinds then counts among those. */
  matched?: number
  /** A container with this field is most likely part of automation: what is put in may be pulled out right away. */
  attached?: AttachedBlock[]
  /** Drawer: the drawer controller that manages it. */
  controller?: BlockPos
  /**
   * A slave of a drawer controller (kind is drawer_controller): the controller it is connected to; it opens the same
   * drawers.
   */
  slaveOf?: BlockPos
  /** The covers on its faces, and what is inside covers that hold items. */
  covers?: Cover[]
  /** What is in its fluid tanks right now. */
  tanks?: Tank[]
}

/** One slot in world.drawers. */
export interface DrawerSlot {
  x: number
  y: number
  z: number
  slot: number
  /** An empty slot with no item assigned. */
  empty?: boolean
  id?: string
  meta?: number
  name?: string
  count?: number
  /** How many more fit. */
  room?: number
  /**
   * Which way the front of this drawer faces (down/up/north/south/west/east): the face a player clicks for this slot,
   * which can be passed as is to the use task's side.
   */
  front?: string
  /** The point inside the block to click for this slot (0–1 each), which can be passed as is to the use task's hit. */
  hit?: { x: number; y: number; z: number }
}

export interface DrawersResult {
  controller?: BlockPos
  /** Number of drawer blocks. */
  drawers?: number
  slotsTotal?: number
  slotsUsed?: number
  slots?: DrawerSlot[]
  /** Number of matching slots; slots is one page of them starting at offset. */
  total?: number
  offset?: number
}

/**
 * Where a player stands, where they look and what they point at (the result of world.player, and also speaker in chat
 * / whisper events).
 */
export interface PlayerView {
  /** What the player holds (null: nothing) and the armor they wear; both absent from a body too old to say. */
  held?: EquippedItem | null
  armor?: EquippedItem[]
  /** Cosmetic pieces drawn where no armor is worn, each with its place; absent when there are none. */
  armorShown?: EquippedItem[]
  dim?: number
  pos?: Vec3
  block?: BlockPos
  yaw?: number
  pitch?: number
  /** north / south / east / west; up / down when looking more than 60 degrees up or down. */
  facing?: string
  /** The block at the crosshair, within 48 blocks. */
  lookingAt?: SeenBlock & { side?: string }
  /**
   * Containers within 12 blocks in front and in the middle of the view, the most directly ahead and nearest first, at
   * most 6.
   */
  ahead?: SeenBlock[]
}

export interface SeenBlock {
  x: number
  y: number
  z: number
  id?: string
  meta?: number
  name?: string
  /** container, drawers, drawer_controller, machine, me_terminal; absent when it is none of these. */
  kind?: string
  dist?: number
  attached?: AttachedBlock[]
}

// ── Items, recipes, stock ──

/**
 * One entry of item.search. recipes is the number of recipes of each kind for this item; ores lists the ore
 * dictionary names it is registered under.
 */
export interface ItemSearchHit {
  id: string
  meta?: number
  name?: string
  recipes?: { crafting?: number; machine?: number; smelting?: number }
  ores?: string[]
}

/**
 * One ingredient of a crafting recipe: either a definite item (id; without meta, any variant works), or an ore
 * dictionary name (ore; any item registered under it works, and example is one of them); a few recipes take a group
 * of interchangeable items without an ore dictionary name, in which case there is only example and alternatives.
 */
export interface RecipeIngredient {
  count: number
  /** English display name; ore dictionary entries are written like "Steel Screw (any screwSteel)". */
  name?: string
  id?: string
  meta?: number
  ore?: string
  example?: { id: string; meta?: number }
  /** How many kinds of items work (present only when more than one). */
  alternatives?: number
  /**
   * The ore dictionary registers it as a crafting tool; that doesn't guarantee it isn't consumed or has enough
   * durability for the whole batch.
   */
  tool?: boolean
  /**
   * A matching item it carries declares that crafting returns something; it may wear, turn into another item, or
   * break and vanish.
   */
  containerItem?: boolean
  /** How many it carries, when recipe.find was given a bot. */
  have?: number
}

export interface CraftingRecipe {
  /** The recipe argument of the craft task. */
  index: number
  /** How many one craft gives. */
  gives?: number
  /** "2x2" needs no crafting table. */
  grid?: '2x2' | '3x3' | (string & {})
  ingredients?: RecipeIngredient[]
  /** Some mods' own recipe types don't let the ingredients be read; craft can't do such recipes. */
  unreadable?: boolean
}

export interface MachineRecipeItem extends Item {
  /** Has to be in the machine but isn't consumed (programmed circuits, molds). */
  notConsumed?: boolean
}

export interface MachineRecipe {
  machine: string
  /** Lowest machine tier, worked out from eut. */
  tier?: string
  eut?: number
  seconds?: number
  inputs?: MachineRecipeItem[]
  fluidInputs?: { name: string; mb: number }[]
  outputs?: Item[]
  fluidOutputs?: { name: string; mb: number }[]
}

export interface RecipeFindResult {
  item?: { id: string; meta?: number; name?: string }
  crafting?: CraftingRecipe[]
  machines?: MachineRecipe[]
  /** How many recipes each machine has (only some of them are listed). */
  machineRecipeCounts?: Record<string, number>
  smeltedFrom?: Item[]
  total?: { crafting?: number; machines?: number; smelting?: number }
}

/** One bus or hatch of a multiblock machine. */
export interface MachineHatch {
  x: number
  y: number
  z: number
  name?: string
  kind?: string
  slots?: number
  usedSlots?: number
  /** The programmed circuit set on the input bus. */
  circuit?: number
  attached?: AttachedBlock[]
  /** When the output bus doesn't keep things, they go into these chests. */
  passesTo?: { x: number; y: number; z: number; name?: string }[]
  capacity?: number
  fluid?: string
  fluidName?: string
  amount?: number
}

/**
 * A GregTech processing machine in world.machines: a single block, or the controller of a multiblock (kind is
 * "multiblock").
 * When its state can't be read there are only the coordinates, the name and unreadable.
 * id + meta is the pair for this machine as an item and can be compared directly with machines on a recipe book page;
 * recipeKey is the recipe book page of the recipes it runs.
 */
/** One slot of the open screen (screen.look). */
export interface ScreenSlot {
  /** The number used for clicking. */
  slot: number
  /** A slot of the bot's own inventory (its own empty slots aren't listed). */
  own?: boolean
  item?: Item
  /**
   * Where the screen draws it (pixels from the screen's top left corner): players read a screen by position (mold
   * slot, material slot and output slot in a row). Screens that lay out their own slots (GregTech's) don't have it.
   */
  x?: number
  y?: number
  /**
   * Which kind of slot it is in the code (class name, such as SlotPattern or SlotOnlyTake); absent for ordinary
   * slots.
   */
  class?: string
  /** A slot nothing can be put into: where the machine gives its products. */
  takesNothing?: boolean
  /**
   * An empty slot that takes only certain things (fuel slot, fluid container slot, tool slot, mold slot): which of
   * the things the bot carries it accepts (possibly none).
   */
  takes?: { id: string; meta?: number; name?: string }[]
  /**
   * When takes is empty: a few things from the game's item table that it accepts (at most 4, meta 0 of each), showing
   * what sort of thing it takes.
   */
  accepts?: { id: string; meta?: number; name?: string }[]
  /** A slot that only displays something and holds no real item (the programmed circuit setting). */
  ghost?: boolean
  /** Screens of GregTech machines and buses: the index of this slot among the machine's own slots. */
  index?: number
  /**
   * What the slot is for: input, output, special (molds, data sticks), battery, circuit (programmed circuit); absent
   * for others.
   */
  role?: 'input' | 'output' | 'special' | 'battery' | 'circuit' | (string & {})
}

/**
 * Something on the screen other than a slot (controls in screen.look): a switch, number, text, choice, a panel (tab)
 * that can be opened, a fluid slot, a button.
 * The names (panel, key) are the screen's own; the body doesn't know what any of them does. readOnly ones only
 * display something and don't accept changes from the player.
 */
export interface ScreenControl {
  /** Native item fill simulation on copies: mB one cursor container can accept from this tank now. */
  cursorFillableMb?: number
  /** Which panel it is on (the screen's own name). Only needed to tell apart entries with the same key. */
  panel?: string
  /** Its name, such as fluidAutoOutput:0; the part before the colon can be used alone when it is unique. */
  key: string
  /**
   * switch / number / text / choice / panel / fluid / button / circuit (GregTech's programmed circuit setting, value
   * 0 means none) / value (display only) / other.
   */
  kind: 'switch' | 'number' | 'text' | 'choice' | 'panel' | 'fluid' | 'button' | 'circuit' | 'value' | 'other' | (string & {})
  /** The current value of a switch, number, text or choice. */
  value?: unknown
  /** For a choice: the options available. */
  options?: string[]
  /** For a choice: how many more options there are than are listed. */
  more?: number
  /** For a panel: whether it is open now. Once open, its slots appear in slots. */
  open?: boolean
  /** kind "item": a slot the screen keeps for itself, not one of the container's; what it shows, when anything. */
  item?: Item
  readOnly?: boolean
  /**
   * Fluid slot: what is in it, how much, and how much it holds; whether a player clicking it with a container can
   * pour in (fills) or take out (drains); phantom marks a fake slot used only as a setting.
   */
  fluid?: string
  name?: string
  amount?: number
  capacity?: number
  fills?: boolean
  drains?: boolean
  phantom?: boolean
  /** value / other: what kind of thing it is in the screen. */
  type?: string
  unreadable?: boolean
  /** A button drawn only in the mod's client: what it says on mouse-over (English). */
  label?: string
}

/**
 * The result of screen.open / look / click / press / set: how the screen looks afterwards. Some screens appear only a
 * moment after the click, and open is false then.
 */
/**
 * A screen the body closed by itself before doing something a player does with no screen open (a task, opening
 * another screen): which one, what closing wrote (a sign's lines, a book's pages), and where the item on the cursor
 * went: back into the inventory, with `dropped` of them at the bot's feet when they did not fit.
 */
export interface ClosedScreen {
  screen?: string
  /** On a task: closed as the task was asked for, so the answer to task.start carried it. Absent: closed when a queued task started. */
  atRequest?: boolean
  cursor?: Item & { dropped?: number }
  sign?: ScreenClosed['sign']
  book?: ScreenClosed['book']
}

export interface ScreenState {
  open?: boolean
  screen?: string
  slotCount?: number
  slots?: ScreenSlot[]
  /** What the cursor is holding. */
  cursor?: Item
  /** Things on the screen other than slots; absent when the screen has none (it isn't made with ModularUI 2). */
  controls?: ScreenControl[]
  /**
   * The screen of the thing screen.open is holding is drawn only in the client (the quest book): it will never
   * appear, so there is no point in waiting.
   */
  clientOnly?: ClientOnlyScreen
  /**
   * The open screen is one a player's client draws by itself (a sign's editor, a book being written): it has
   * controls and no slots, and what is set in it reaches the game as it closes.
   */
  drawn?: boolean
  /** From screen.open: the screen that was open before and was closed for this one. */
  closedScreen?: ClosedScreen
  /** From screen.open with waitMs: it is not the bot's turn at the block yet; asking again keeps its place. */
  waiting?: AwaitedTurn
  /** From screen.open with walkMs: the bot is still walking into reach of the block or entity; asking again continues the walk. */
  walking?: BlockPos
  /** From screen.open: products of this bot's lapsed claim are still in the block. */
  lapsed?: { bot: string; ticks?: number }
}

/** What closing a screen did. */
export interface ScreenClosed {
  open?: boolean
  /** The item that was on the cursor: back in the inventory, `dropped` of them on the ground when they did not fit. */
  cursor?: Item & { dropped?: number }
  /** A sign's editor closed: the sign and its four lines as they now read (absent when it could not be read). */
  sign?: { x: number; y: number; z: number; text?: string[] }
  /** A book and quill closed: whether its pages were written, how many, or that the book was no longer held. */
  book?: { written?: boolean; pages?: number; notHeld?: boolean }
}

export interface MachineInfo {
  x: number
  y: number
  z: number
  name?: string
  /** Who uses the machine and who waits for it; absent when nobody does. */
  turns?: BlockTurns
  /**
   * A machine that runs on steam instead of electricity. Set by the body on single-block steam machines; older bodies
   * omit it and the brain falls back to the machine's name.
   */
  steam?: boolean
  /** Steam stored inside a single-block steam machine, in mB. */
  storedSteam?: number
  id?: string
  meta?: number
  /** Which kind of recipe it runs (English, such as Lathe). */
  recipes?: string
  recipeKey?: string
  /** The programmed circuit set now. */
  circuit?: number
  kind?: 'multiblock' | (string & {})
  /** Multiblock: the structure is complete. It can't be used when false. */
  formed?: boolean
  /** Blast furnaces and the like: the heat given by the coils; a recipe's special can't exceed it. */
  heat?: number
  /** While a multiblock isn't working: the reason given on the machine's screen (English). */
  idleReason?: string
  inputBuses?: MachineHatch[]
  outputBuses?: MachineHatch[]
  inputHatches?: MachineHatch[]
  outputHatches?: MachineHatch[]
  /** The machine's tier; it has to be at least the recipe's tier. */
  tier?: string
  /**
   * How many input and output slots a single-block machine has (the programmed circuit is a setting and takes no
   * input slot).
   */
  inputSlots?: number
  outputSlots?: number
  /** Processing right now. */
  active?: boolean
  progress?: number
  maxProgress?: number
  /** Current running basic-machine EU/t; not a prediction from its tier. */
  currentEUt?: number
  /** 0 means no power. */
  storedEU?: number
  inputVoltage?: number
  /** Stalled due to insufficient power/steam mid-run (single-block stutter, or multiblock power_loss shutdown). */
  powerfail?: boolean
  /** Single-block steam machine finished a round and cannot vent steam because its exhaust face is blocked. */
  ventBlocked?: boolean
  /** The exhaust face of a single-block steam machine when ventBlocked is true. */
  ventSide?: string
  /** Switched off manually (soft mallet / powerSwitch / cover) or shut itself down (see shutdownReason). */
  switchedOff?: boolean
  /** Why the machine shut itself down (English text from its screen, e.g. "Shut down due to power loss."). */
  shutdownReason?: string
  /**
   * Present when auto-output is on in a single-block machine's screen: whether it is on for items and for fluids,
   * which face it pushes out of, and what is next to that face.
   */
  autoOutput?: AutoOutput
  unreadable?: boolean
  dist?: number
  /** The covers on its faces (molds are often in a "slot expansion" cover). */
  covers?: Cover[]
  /**
   * What is in its fluid tanks right now (input and output tanks of a single-block machine). Absent: this machine's
   * tanks can't be read.
   */
  tanks?: Tank[]
}

/**
 * A single-block machine's own auto-output (the two switches on its screen): whatever is on gets pushed from the
 * output face into the adjacent block as soon as it is made.
 * side is the output face; when outputFaceIsFront, the output face is its front, and nothing can be pushed out.
 */
export interface AutoOutput {
  items?: boolean
  fluids?: boolean
  side?: string
  outputFaceIsFront?: boolean
  to?: { x: number; y: number; z: number; name?: string }
}

/** One thing world.stock should look for: a kind of item (any meta if left out), or an ore dictionary name. */
export type StockQuery = { id: string; meta?: number } | { ore: string }

export interface StockPlace {
  x: number
  y: number
  z: number
  /** The container's display name. */
  container?: string
  /**
   * "cover": the things are in a cover on one face of this block (cover is the cover's name, side the face), not in
   * its own slots.
   * "me_terminal": the things are in an ME network and are taken from the terminal at this position (side is the
   * terminal's face, network which network).
   *   count is what is in the network's own storage: storage cells, plus whatever no block can be read for (in
   *   another world, or unreadable for the body).
   *   Chests, drawers, barrels and other networks that storage buses face aren't included: they are places of their
   *   own.
   */
  kind?: 'drawers' | 'deep_storage' | 'cover' | 'me_terminal' | (string & {})
  cover?: string
  side?: string
  network?: string
  /**
   * me_terminal: this network has no terminal in this answer and was read through an interface by the network named
   * in through; x,y,z is a terminal of that network, where withdraw_items is to be used.
   */
  through?: string
  /**
   * The same inventory (ender chests with the same owner and colors, linked ender barrels): one query reports only
   * the first, and when several queries are combined this makes it count once.
   */
  shared?: string
  /**
   * ME networks (names) with a storage bus (one that works and can read things) facing this block, determined by the
   * buses around it: its contents are also in the terminals of those networks and can be taken out there.
   * It may be outside the queried range (a block a network reads that isn't in areas either), and always has this
   * field then.
   * Guarantee: places that another answer might report as well (any me:, any shared:, any with readBy, any outside
   * the query's own range) are always listed and never folded into morePlaces. So combining several answers means
   * keeping the first for each key and subtracting the counts of the repeats from the sum of the totals.
   */
  readBy?: string[]
  /**
   * In another world (dimension): read by a network that spans worlds (a quantum bridge). A shared inventory counts
   * once together with the one here by its shared key; other blocks are one place per dimension plus position (not
   * the same place as the block at the same position in this world).
   */
  dim?: number
  /**
   * me_terminal: this network reads too many networks through interfaces and they weren't all followed; what those
   * networks store is in the terminal's list but not listed separately.
   */
  moreNetworks?: boolean
  count: number
  /**
   * When queried by ore dictionary name or without meta: which kinds exactly this place has (can be used directly for
   * withdraw).
   */
  items?: Item[]
}

export interface StockResult {
  items?: {
    id?: string
    meta?: number
    ore?: string
    total: number
    /**
     * Larger amounts first: at most 6 ordinary places, plus all those another answer might report as well (see
     * StockPlace.readBy).
     */
    places?: StockPlace[]
    morePlaces?: number
  }[]
  containersLookedInto?: number
}

// ── Quest book (BetterQuesting, read-only) ──

/** One chapter in quest.lines. complete / available are present only when player was given. */
export interface QuestLine {
  name: string
  quests: number
  complete?: number
  available?: number
}

/**
 * A quest's state (only when player was given): available means unlocked and not completed, locked means a
 * prerequisite isn't completed.
 */
export type QuestState = 'available' | 'locked' | 'complete' | 'complete, reward unclaimed' | (string & {})

/**
 * One entry of quest.search. id is the quest book's own number: a short hexadecimal number for old quests, a full
 * UUID for new ones.
 */
export interface QuestHit {
  id: string
  name: string
  line?: string
  state?: QuestState
}

/**
 * An item a quest asks for or rewards. What the quest book stores isn't always complete: id, meta and name may each
 * be missing; ore means the ore dictionary name can be used instead.
 */
export interface QuestItem {
  id?: string
  meta?: number
  count: number
  name?: string
  ore?: string
}

export interface QuestTask {
  /** crafting, retrieval, optional_retrieval, hunt, location, fluid, … */
  type: string
  complete?: boolean
  /**
   * Only when player was given: the numbers recorded for this task (how many of each item / fluid were turned in or
   * counted; a single number for hunting and experience); absent for tasks that don't count.
   */
  progress?: number[] | number
  /** Only when player was given: optional, doesn't affect completing the quest. */
  optional?: boolean
  items?: QuestItem[]
  /** Whether the items are taken away when the quest is turned in. */
  consumed?: boolean
  fluids?: { fluid: string; mb: number }[]
  /** Hunting: which creature to kill and how many. */
  target?: string
  count?: number
  location?: { x: number; y: number; z: number; dim?: number }
}

export interface QuestDetail {
  id: string
  name: string
  line?: string
  /** At most 3000 characters. */
  description?: string
  state?: QuestState
  requires?: { id: string; name: string; complete?: boolean }[]
  tasks?: QuestTask[]
  /**
   * chosen: when player was given, which item of a choice reward they have selected (counted from 0; absent when none
   * is).
   */
  rewards?: { type: string; items?: QuestItem[]; chosen?: number }[]
  /**
   * When player was given and is online: whether the two buttons on the quest screen can be pressed in their client
   * (Detect/Submit, Claim).
   */
  buttons?: { submit?: boolean; claim?: boolean }
  /** When player was given and is in a party. */
  party?: QuestParty
}

/** Membership and pending invites across GTNH's three team/party systems (bot.teams). */
export interface BotTeamsResult {
  joined?: string[]
  notes?: string[]
  claims?: {
    present: boolean
    unreadable?: boolean
    team?: { id: string; title?: string; owner?: string; role?: string }
    invites?: { id: string; title?: string; owner?: string }[]
  }
  gtnhTeam?: {
    present: boolean
    unreadable?: boolean
    team?: { name: string; uuid: string; memberCount?: number; solo?: boolean; role?: string }
    invites?: { name: string; uuid: string; memberCount?: number; solo?: boolean }[]
  }
  questParty?: {
    present: boolean
    team?: QuestParty & { id?: number; role?: string }
    invites?: { id: number; name: string; members?: string[] }[]
  }
}

/**
 * A player's quest book party: its name and members. Checking boxes and turning in items counts for the whole party;
 * with claimForAll, one claim of a reward counts as claimed for everyone.
 */
export interface QuestParty {
  name?: string
  members?: string[]
  claimForAll?: boolean
  /** Number of non-bot human players in the party (0 for an all-bot party). */
  humans?: number
  /** Redeemable reward claims per quest across the party (at least 1, even in an all-bot party). */
  rewardShares?: number
}

/** A change to one thing in the quest book: the count is by how much it changed. */
export interface QuestPressItem {
  id: string
  meta?: number
  name?: string
  count: number
}

/**
 * The result of quest.submit / quest.check / quest.choose / quest.claim: the bot pressed a button in the quest book
 * for itself, and these are the visible changes.
 * pressed:false means the button is grayed out in the client (why is the reason) and nothing was sent.
 */
export interface QuestPressResult {
  pressed: boolean
  button?: string
  why?: string
  quest: { id: string; name: string; state: QuestState; was?: QuestState }
  /**
   * submit, check: what each task looks like now (task counts from 0, in the order of quest.get); was and progressWas
   * are present only when something changed.
   */
  tasks?: { task: number; type: string; complete: boolean; was?: boolean; optional?: boolean; progress?: number[] | number; progressWas?: number[] | number }[]
  /**
   * All tasks are satisfied but the quest isn't marked complete yet: the quest book marks it the next time it checks
   * this player (every 3 seconds).
   */
  tasksDone?: boolean
  lost?: QuestPressItem[]
  gained?: QuestPressItem[]
  /** Didn't fit in the inventory and dropped at its feet. */
  dropped?: QuestPressItem[]
  xp?: { levelWas: number; level: number; pointsWas: number; points: number }
  /** claim: the reward completed these quests as well. */
  alsoComplete?: { id: string; name: string }[]
  /** choose: which item of which reward is selected now. */
  chosen?: { reward: number; choice: number; item?: QuestPressItem }
  /** When claim can't be pressed: choice rewards not selected yet, with their options. */
  choices?: { reward: number; items: QuestPressItem[] }[]
  said?: string[]
  party?: QuestParty
  note?: string
  freeSlots?: number
}

/**
 * quest.progress: which quests a player has completed, and which of those have unclaimed rewards. ids are written as
 * above.
 * When the player has never been online, completed is empty and known:false is included.
 */
export interface QuestProgress {
  player: string
  completed?: string[]
  /** Completed quests with rewards that haven't been claimed (a subset of completed). */
  unclaimed?: string[]
  /** Those of completed that can be done over and are waiting to be done again; they are not in unclaimed. */
  repeatable?: string[]
  known?: boolean
}

// ── Blueprints ──

/** One entry of blueprint.list: readable ones have size and blocks, unreadable ones only error. */
export interface BlueprintEntry {
  name: string
  size?: { x: number; y: number; z: number }
  /** How many positions of the blueprint have a block. */
  blocks?: number
  error?: string
}

/**
 * Arguments shared by blueprint.check and the blueprint task: where the blueprint goes, which part of it to handle,
 * which blocks to deal with, and what may be dug away.
 */
export interface BlueprintPlacement {
  name: string
  x: number
  y: number
  z: number
  x1?: number
  x2?: number
  y1?: number
  y2?: number
  z1?: number
  z2?: number
  only?: string[]
  skip?: string[]
  clear?: string[]
}

/** One line of the material list in blueprint.read: a kind of block in the blueprint and how many of it. */
export interface BlueprintKind {
  id: string
  meta?: number
  name?: string
  count?: number
  /** Present only when the item used to place it has a different name from the block. */
  item?: { id: string; meta?: number }
  /** Not placed by the body but left for a person: the reason. */
  byHand?: string
}

/**
 * blueprint.read: the blueprint's own contents, independent of the world. palette + runs are written as in
 * world.blocks and hold the blocks of the box from..to.
 */
export interface BlueprintContent {
  name?: string
  size?: BlockPos
  blocks?: number
  /** Always the materials of the whole blueprint, most numerous first. */
  materials?: BlueprintKind[]
  x?: number
  y?: number
  z?: number
  sx?: number
  sy?: number
  sz?: number
  palette?: BlueprintKind[]
  runs?: number[]
}

/** A kind of block to place. have is present only when blueprint.check was given a bot. */
export interface BlueprintMaterial {
  id: string
  meta?: number
  name?: string
  need: number
  /**
   * When the item used to place it has a different meta from the block (stairs, slabs and logs are placed by
   * orientation): this is the kind to fetch and count.
   */
  item?: { id: string; meta?: number }
  have?: number
}

/** A kind of block that has to be placed by a person. */
export interface BlueprintByHand {
  id: string
  meta?: number
  name?: string
  count: number
  why?: string
}

/** A kind of block in the world that is in the blueprint's way, or is extra. */
export interface BlueprintObstacle {
  id: string
  name?: string
  count: number
  /** How many will be dug away with the current clear. */
  removable?: number
  /** How many hold data (machines, chests), which nobody will touch. */
  holdsData?: number
  natural?: boolean
}

export interface BlueprintCheck {
  name?: string
  origin?: BlockPos
  /** The range actually compared. */
  box?: { x1: number; y1: number; z1: number; x2: number; y2: number; z2: number }
  cells?: number
  done?: number
  toPlace?: number
  byHand?: number
  blocked?: number
  extra?: number
  willRemove?: number
  /**
   * Positions in chunks that aren't loaded and can't be seen; omitted when 0. When it isn't 0 the result is
   * incomplete.
   */
  unloaded?: number
  materials?: BlueprintMaterial[]
  byHandBlocks?: BlueprintByHand[]
  blockedBy?: BlueprintObstacle[]
  extraBlocks?: BlueprintObstacle[]
  /** Per layer: [y, blocks in the blueprint, done, toPlace, blocked, extra]. */
  layers?: number[][]
}

export interface EntityInfo {
  /** What a living thing holds and the armor it wears; absent when it holds or wears nothing. */
  held?: EquippedItem
  armor?: EquippedItem[]
  /** For a player: cosmetic pieces drawn where no armor is worn, each with its place; absent when there are none. */
  armorShown?: EquippedItem[]
  /** Stable identity. Runtime entityId is diagnostic only and must not be used as a persistent target. */
  uuid?: string
  entityId?: number
  dim?: number
  kind?: string
  motion?: Vec3
  state?: Record<string, unknown>
  saved?: unknown
  savedCut?: boolean
  savedError?: string
  savedUnavailable?: string
  pathNotFound?: boolean
  type: 'player' | 'mob' | 'animal' | 'item' | 'other' | (string & {})
  name?: string
  pos?: Vec3
  dist?: number
  item?: Item
}

export interface BotListEntry {
  name: string
  online: boolean
  dim?: number
  block?: BlockPos
  task?: TaskInfo | null
}

export interface TaskList {
  active?: TaskInfo | null
  queue?: TaskInfo[]
  /** The last 10 that ended, newest first. */
  recent?: TaskInfo[]
}

/**
 * areas in world.stock / world.containers: when the answers of several queries are to be combined, the regions they
 * cover together (each a box from x1,y1,z1 to x2,y2,z2 in the same world).
 * A block inside one of them but outside this query's own range is left to the answer that has it in range.
 * Absent means this query's own range.
 */
export interface StockArea {
  x1: number
  y1: number
  z1: number
  x2: number
  y2: number
  z2: number
}

/** The center for world.find / world.containers / world.entities: a coordinate, or "where a certain bot stands". */
export type Center = (BlockPos & { dim?: number; bot?: string }) | { bot: string }

/**
 * bot.probe: the contents of world.block, plus whether it can dig the block now, with which tool, and how long that
 * takes.
 */
export interface ProbeResult extends BlockInfo {
  canDig?: boolean
  digTicks?: number
  /** The slot of the tool it would use; -1 is the empty hand. */
  toolSlot?: number
  inReach?: boolean
  /**
   * Which tool this block needs (Forge's getHarvestTool(meta) / getHarvestLevel(meta)): tool is the tool class
   * (pickaxe, axe, shovel, GregTech's wrench, …) and level the minimum level; both are absent when the block doesn't
   * state a class. toolRequired false means it can be harvested with the empty hand.
   */
  needs?: ProbeNeeds
  /**
   * excluded: a tool that digs several blocks at once (excludedTools in the config), which the body won't use. level:
   * the level this tool reports for the class needs.tool (getHarvestLevel(stack, class), -1 means it isn't of that
   * class; GregTech tools report their own level for every class, so go by harvest for whether it can dig the block).
   * classes: which tool classes it says it is, and the level of each. A strength of 0 means digging makes no progress
   * at all.
   */
  candidates?: ProbeCandidate[]
  /**
   * The answer of Forge's IShearable for vanilla shears; omitted when the block doesn't declare that ability. Not a
   * prediction of drops.
   */
  shearing?: { item: string; shearable?: boolean; unreadable?: boolean }
  /**
   * The server's own protection keeps the bot from touching this block (clicking, digging and placing against it are
   * all refused), even if its tool could dig it.
   */
  protection?: Protection
}

export interface ProbeNeeds {
  tool?: string
  level?: number
  toolRequired?: boolean
  /** The block failed while answering these. */
  unreadable?: boolean
}

export interface ProbeCandidate {
  slot: number
  item: string
  harvest?: boolean
  strength?: number
  ticks?: number
  excluded?: boolean
  level?: number
  classes?: Record<string, number>
}

/**
 * The server's own protection: vanilla spawn protection covers blocks in the overworld within range of the spawn
 * point (the larger of the x and z distances), at every height; when the server has ops, players who aren't ops can't
 * click or dig them or place against them. x1..x2, z1..z2 is that area.
 * When by is "the server", the server refused but the block isn't in the spawn area (another mod changed the rules).
 * detail.protection of a task that failed with denied is this too, along with the x, y, z of the refused block.
 */
export interface Protection {
  by: 'spawn protection' | 'the server' | (string & {})
  spawn?: { x: number; z: number }
  range?: number
  x1?: number
  z1?: number
  x2?: number
  z2?: number
  x?: number
  y?: number
  z?: number
}

/** The task field of task.start: type plus that type's own arguments. */
export type TaskSpec = { type: string } & Record<string, unknown>

export interface HelloResult {
  protocol: number
  modVersion?: string
  mcVersion?: string
  serverEpoch: string
  seq: number
  /**
   * Who the body takes this connection for, from the token it came with: the leader's or a member's brain that the
   * mod started itself, or a tool (the token file). Bodies from before managed mode don't send it.
   */
  role?: BridgeRole
  /** true when the mod started this brain itself. */
  managed?: boolean
  /** Which stored identity the mod started this brain as. */
  identity?: string
  /**
   * Which world the server has loaded: an id the body keeps inside the save (it stays the same when the save is
   * renamed, moved or restored). Bodies from before world ids don't send it.
   */
  worldId?: string
  /** The name of the save, for people to read. Only with worldId. */
  worldName?: string
}

export type BridgeRole = 'leader' | 'member' | 'tool'

/**
 * A managed squad (squad.list, squad.start, squad.stop): the bots besides the leader that the mod keeps as stored
 * identities and runs as its own child processes. Only the leader's connection may call these.
 */
export type SquadIdentityState = 'stopped' | 'starting' | 'running' | 'restarting' | 'stopping' | 'failed'

/** What the owner or the leader can give a member besides its name: all three are text, the skin an account's name. */
export interface SquadCustomization {
  /** What it mainly does in the squad. */
  job?: string
  /** Its speaking style. */
  style?: string
  /** The name of the Minecraft account whose skin it wears. */
  skin?: string
}

export interface SquadIdentity extends SquadCustomization {
  /** The mod's own name for it, which never changes. */
  id: string
  name: string
  state: SquadIdentityState
  /** epoch ms */
  createdAt: number
  /** epoch ms */
  lastStartedAt?: number
  /** Whether its body is in the game. */
  botOnline?: boolean
  /** Why it is failed. */
  error?: string
}

export interface SquadListResult {
  /** How many members may run at once. */
  max: number
  /** How many do now. */
  running: number
  identities: SquadIdentity[]
}

/** Starts a stored identity (set: what to change about it from this start on), or makes a new one and starts it. */
export type SquadStartParams = { id: string; set?: SquadCustomization } | { create: { name: string } & SquadCustomization }

export interface SquadStartResult {
  id: string
  name: string
  state: SquadIdentityState
}

export interface SquadStopResult {
  id: string
  state: SquadIdentityState
}

/** The data of the squad.changed event. */
export interface SquadChanged {
  id: string
  name: string
  state: SquadIdentityState
  reason?: string
}

/** The same limits the body puts on a member's customization. */
export const SQUAD_JOB_MAX_CHARS = 600
export const SQUAD_STYLE_MAX_CHARS = 2000

export interface BridgeEvent {
  event: string
  /** Increases monotonically within one serverEpoch; a few events may not have it. */
  seq?: number
  /** epoch ms */
  time?: number
  data: Record<string, unknown>
}

/** Error codes of the protocol, plus two the client produces itself. */
// ── OpenComputers computers (computer.*) ──

/** What a position leads to and whether the machine there runs. Common to computer.state and computer.screen. */
export interface ComputerFacts {
  /** What the block at the position is. */
  block?: 'computer' | 'screen' | 'keyboard'
  /** False when the screen or keyboard is connected to no computer. */
  computer?: boolean
  /** Where the computer's case is. */
  at?: BlockPos
  running?: boolean
  paused?: boolean
  /** Why it last stopped, as the mod words it (often a key such as gui.Error.NoEnergy); gone at the next start. */
  error?: string
  /** Seconds since it started. */
  uptime?: number
}

export interface ComputerFilesystem {
  address: string
  label?: string
  readOnly?: boolean
  used?: number
  total?: number
  /** Where OpenOS mounts it besides the root (/tmp, /mnt/abc), as far as the body can tell. */
  mount?: string
  /** The one OpenOS mounts at /. */
  root?: boolean
}

export interface ComputerState extends ComputerFacts {
  components?: { name: string; address: string }[]
  energy?: { stored: number; capacity: number }
  users?: string[]
  filesystems?: ComputerFilesystem[]
  screen?: { x?: number; y?: number; z?: number; blocks?: number; width?: number; height?: number; on?: boolean; keyboard?: boolean; keyboards?: BlockPos[] }
  /** How many screens the computer sees, when more than the one described. */
  screens?: number
}

export interface ComputerScreen extends ComputerFacts {
  hasScreen?: boolean
  on?: boolean
  keyboard?: boolean
  width?: number
  height?: number
  /** The rows of text, trailing spaces and trailing blank rows removed. */
  lines?: string[]
  /** The resolution kept changing while it was read: no rows. */
  unreadable?: boolean
}

export interface ComputerFile {
  path?: string
  fs?: string
  /** The file's size in bytes. */
  size?: number
  offset?: number
  /** How many bytes text is. */
  bytes?: number
  text?: string
  /** false: the bytes are not valid UTF-8, and text has replacement characters. */
  utf8?: boolean
  eof?: boolean
  /** The offset of the next part, when eof is false. */
  next?: number
}

export interface ComputerListing {
  path?: string
  fs?: string
  entries?: { name: string; dir?: boolean; size?: number }[]
  total?: number
  offset?: number
  more?: number
}

/** How a wait for a file ended (computer.wait). */
export interface ComputerWait {
  /** found: the file is there; stopped: the computer stopped or restarted; unloaded: its chunk is; timeout: none of these in time. */
  reason?: 'found' | 'stopped' | 'unloaded' | 'timeout'
  /** Milliseconds the body waited. */
  waited?: number
  running?: boolean
  error?: string
  /** The file's size, when it is there. */
  size?: number
}

/** What was handed to the keyboard. Nothing in it says the computer took it. */
export interface ComputerInputResult {
  sent?: { text?: number; paste?: number; pasteSignals?: number; keys?: string[] }
  signals?: number
  queue?: number
  /** From computer.input with walkMs: the bot is still walking up to the keyboard; asking again continues the walk. */
  walking?: BlockPos
}

export interface ComputerDropResult {
  name?: string
  bytes?: number
  /** From computer.drop with walkMs: the bot is still walking up to the keyboard; asking again continues the walk. */
  walking?: BlockPos
}

export type BridgeErrorCode =
  | 'unauthorized'
  | 'bad_request'
  | 'unknown_method'
  | 'not_found'
  | 'offline'
  | 'denied'
  | 'too_large'
  | 'internal'
  | 'busy' // the recipe index is still being built (the server has just started), try again in a few seconds
  | 'timeout' // client: timed out waiting for the response
  | 'disconnected' // client: not connected, or disconnected while waiting for the response
  | (string & {})

export class BridgeError extends Error {
  code: BridgeErrorCode

  constructor(code: BridgeErrorCode, message: string) {
    super(message)
    this.name = 'BridgeError'
    this.code = code
  }
}
