// Thin typed wrappers for the protocol methods. No policy at all: arguments are sent as they are and results come
// back as they are.

import type {
  BlockInfo, WiringTrace, OrderOffers, OrderStatus,
  BlockPos,
  BlueprintCheck,
  BlueprintContent,
  BlueprintEntry,
  BlueprintPlacement,
  BotListEntry,
  BotStatus,
  BotTeamsResult,
  Center,
  ClientOnlyScreen,
  ComputerDropResult,
  ComputerFile,
  ComputerInputResult,
  ComputerListing,
  ComputerScreen,
  ComputerState,
  ComputerWait,
  ContainerInfo,
  DrawersResult,
  EntityInfo,
  FindMatch,
  FirstPersonSnapshot,
  ItemFilter,
  KeyInfo,
  KeyPressResult,
  ItemSearchHit,
  MachineInfo,
  PlayerView,
  ProbeResult,
  QuestDetail,
  QuestHit,
  QuestLine,
  QuestPressResult,
  QuestProgress,
  RecipeFindResult,
  ScanResult,
  ScreenClosed,
  ScreenState,
  WorldBlocks,
  ServerInfo,
  SkinProperty,
  SquadListResult,
  SquadStartParams,
  SquadStartResult,
  SquadStopResult,
  StockArea,
  StockQuery,
  StockResult,
  TaskInfo,
  TaskList,
  TaskSpec,
  StacksResult,
} from './protocol.ts'

/** BridgeClient satisfies this interface; tests can substitute a fake. */
export interface Requester {
  request(method: string, params?: Record<string, unknown>, opts?: { timeoutMs?: number }): Promise<unknown>
}

/** Which dimension: dim, else the one this bot is in (the Overworld when neither is given or the bot is offline). */
type Dim = { dim?: number; bot?: string }

export class BridgeApi {
  private readonly requester: Requester
  /** Stable identity shared across `watching()` wrappers of the same underlying requester. */
  readonly root: object

  constructor(requester: Requester, root: object = requester) {
    this.requester = requester
    this.root = root
  }

  private call<T>(method: string, params: object = {}): Promise<T> {
    return this.requester.request(method, { ...params }) as Promise<T>
  }

  /** The same body, with every answer it gives also shown to `seen` (the method asked, and what came back). */
  watching(seen: (method: string, answer: unknown) => void, attempted?: (method: string) => void): BridgeApi {
    const { requester, root } = this
    return new BridgeApi({
      request: async (method, params, opts) => {
        attempted?.(method)
        const answer = await requester.request(method, params, opts)
        seen(method, answer)
        return answer
      },
    }, root)
  }

  // Server and world (read-only)
  serverInfo(): Promise<ServerInfo> {
    return this.call('server.info')
  }
  /**
   * detail / path: also returns everything the block knows about itself (what it tells scanners, and all of its saved
   * data; path selects only part of that).
   */
  worldBlock(p: Dim & BlockPos & { detail?: boolean; path?: string }): Promise<BlockInfo> {
    return this.call('world.block', p)
  }
  /**
   * Follows the networks the block is a piece of (cable, pipe, conduit) along their real joins. kind: only the
   * pieces of the block whose kind or name contains it. Older bodies don't have this method: unknown_method.
   */
  worldWiring(p: Dim & BlockPos & { kind?: string; limit?: number }): Promise<WiringTrace> {
    return this.call('world.wiring', p)
  }
  /**
   * What the network offers at the place it takes orders (an ME terminal, a Logistics Pipes request pipe or table).
   * Nothing there takes orders, or it cannot be read now: not_found. Older bodies don't have this method.
   */
  orderOffers(p: Dim & BlockPos & { side?: string; match?: string; offset?: number; limit?: number }): Promise<OrderOffers> {
    return this.call('order.offers', p)
  }
  /** What the network is working on, as far as that kind of network shows it. Older bodies don't have this method. */
  orderStatus(p: Dim & BlockPos & { side?: string }): Promise<OrderStatus> {
    return this.call('order.status', p)
  }
  /**
   * The data single stacks carry. At a block position: that inventory's; with player: what that player holds;
   * otherwise the bot's own. Without slots: which stacks carry data, and how much. With slots (at most 16): those
   * stacks with their data, path selecting one part of it.
   */
  worldStacks(p: ({ bot: string } | (Dim & BlockPos) | { player: string }) & { slots?: number[]; path?: string }): Promise<StacksResult> {
    return this.call('world.stacks', p)
  }
  worldScan(p: Dim & { x1: number; z1: number; x2: number; z2: number }): Promise<ScanResult> {
    return this.call('world.scan', p)
  }
  /** All blocks in a box (corners in any order, at most 64 blocks per side). */
  worldBlocks(p: Dim & { x1: number; y1: number; z1: number; x2: number; y2: number; z2: number }): Promise<WorldBlocks> {
    return this.call('world.blocks', p)
  }
  /** Read-only, atomically sampled camera + bounded nearby world. */
  botSnapshot(bot: string, radius = 12): Promise<FirstPersonSnapshot> {
    return this.call('bot.snapshot', { bot, radius })
  }
  worldFind(center: Center, p: { blocks: string[]; radius?: number; limit?: number }): Promise<{ matches?: FindMatch[]; total?: number }> {
    return this.call('world.find', { ...center, ...p })
  }
  /** Where an online player stands, where they look and what they point at. */
  worldPlayer(name: string): Promise<PlayerView & { name?: string; isBot?: boolean }> {
    return this.call('world.player', { name })
  }
  /**
   * All drawers a drawer controller manages, slot by slot (only the drawer itself when the position is an ordinary
   * drawer). below: lists only slots that have items and fewer than this number.
   */
  worldDrawers(p: Dim & BlockPos & { below?: number; offset?: number; limit?: number }): Promise<DrawersResult> {
    return this.call('world.drawers', p)
  }
  /**
   * From near to far. total is the number within range; containers is just one page of it starting at offset.
   * kinds: how many kinds of items to list per container (60 by default, 2000 at most); those not listed are counted
   * in moreKinds. To see one container in full: center on it, radius 0, and a large kinds, or page through its kinds
   * with kindsOffset. match lists only the kinds in which every word of it is found (id, English name, ore names).
   * A body that knows kindsOffset and match gives them back in its answer; an older one ignores both.
   */
  worldContainers(
    center: Center,
    p: { radius?: number; offset?: number; limit?: number; kinds?: number; kindsOffset?: number; match?: string; areas?: StockArea[] } = {},
  ): Promise<{ containers?: ContainerInfo[]; total?: number; offset?: number; kindsOffset?: number; match?: string }> {
    return this.call('world.containers', { ...center, ...p })
  }
  worldEntities(center: Center, p: { radius?: number; offset?: number; limit?: number } = {}): Promise<{ entities?: EntityInfo[]; total?: number; offset?: number; more?: number }> {
    return this.call('world.entities', { ...center, ...p })
  }
  worldEntity(p: { uuid: string; dim: number; detail?: boolean; path?: string }): Promise<EntityInfo> {
    return this.call('world.entity', p)
  }

  // Items, recipes, stock (read-only). When the server has just started and the recipe index isn't built yet, these
  // methods return busy.
  /** Finds items by English display name or id, closest match first. */
  itemSearch(query: string, limit?: number): Promise<{ items?: ItemSearchHit[] }> {
    return this.call('item.search', limit === undefined ? { query } : { query, limit })
  }
  /**
   * How to make an item. With bot, the ingredients include how many it carries (have). With machine, only recipes of
   * machines whose name contains it are listed.
   */
  recipeOverclock(p: { bot?: string; eut: number; ticks: number; recipeKey: string; machine?: BlockPos; tier?: string }): Promise<{ eut?: number; ticks?: number; overclocks?: number; scope?: string; source?: string; unavailable?: string }> {
    return this.call('recipe.overclock', p)
  }

  recipeFind(p: { id: string; meta?: number; bot?: string; crafting?: number; machines?: number; machine?: string }): Promise<RecipeFindResult> {
    return this.call('recipe.find', p)
  }
  /**
   * Nearby GregTech single-block processing machines, from near to far. With name, only those whose name or recipe
   * type contains it.
   */
  worldMachines(center: Center, p: { radius?: number; name?: string; limit?: number } = {}): Promise<{ machines?: MachineInfo[]; total?: number }> {
    return this.call('world.machines', { ...center, ...p })
  }
  // ── Screens (generic): open, look at slots, click, close. Available only while the bot has no task running ──
  /**
   * Opens the screen of a block (side / hit / sneak: which face to click, at which point, and whether to sneak; some
   * blocks open a different screen that way), or the screen of an item it carries.
   */
  recipeTradeRules(item: { id: string; meta: number }): Promise<{ source: string; scope: string; trades: Record<string, unknown>[]; unavailable?: string }> {
    return this.call('recipe.tradeRules', item)
  }

  screenOpen(bot: string, target: { x?: number; y?: number; z?: number; entity?: { uuid: string; dim: number }; item?: { id: string; meta?: number }; side?: string; hit?: { x: number; y: number; z: number }; sneak?: boolean; waitMs?: number; walkMs?: number; failIfBusy?: boolean }): Promise<ScreenState> {
    return this.call('screen.open', { bot, ...target })
  }
  screenLook(bot: string): Promise<ScreenState> {
    return this.call('screen.look', { bot })
  }
  screenClick(bot: string, p: { slot: number; button?: number; shift?: boolean }): Promise<ScreenState> {
    return this.call('screen.click', { bot, ...p })
  }
  /**
   * Presses something on the screen other than a slot: a switch flips, a panel opens or closes, a button does its
   * thing, a fluid slot fills or drains depending on the container held on the cursor.
   */
  screenPress(bot: string, p: { key: string; panel?: string; button?: number; shift?: boolean }): Promise<ScreenState> {
    return this.call('screen.press', { bot, ...p })
  }
  /** Sets a switch, number, text or choice to value. */
  screenSet(bot: string, p: { key: string; panel?: string; value: boolean | number | string; typed?: string }): Promise<ScreenState> {
    return this.call('screen.set', { bot, ...p })
  }
  screenClose(bot: string): Promise<ScreenClosed> {
    return this.call('screen.close', { bot })
  }

  /** In which nearby chests and drawers these items are stored, and how many in each. */
  worldStock(center: Center, p: { items: StockQuery[]; radius?: number; areas?: StockArea[] }): Promise<StockResult> {
    return this.call('world.stock', { ...center, ...p })
  }

  // Quest book (read-only). These methods return not_found when the server has no quest book installed.
  /**
   * Which quests a player has completed. The brain has the quests' contents itself (local packdata) and only asks the
   * server for progress.
   */
  questProgress(player: string): Promise<QuestProgress> {
    return this.call('quest.progress', { player })
  }
  // The next three ask the server for the contents as well (in English) and are used only without local quest book
  // data. Progress is included only when player is given.
  questLines(player?: string): Promise<{ lines?: QuestLine[]; quests?: number }> {
    return this.call('quest.lines', player === undefined ? {} : { player })
  }
  /**
   * Every word of query has to appear in the title or description; line is part of a chapter's name; state requires
   * player.
   */
  questSearch(p: { query?: string; line?: string; state?: string; player?: string; limit?: number }): Promise<{ quests?: QuestHit[]; total?: number }> {
    return this.call('quest.search', p)
  }
  questGet(id: string, player?: string): Promise<QuestDetail> {
    return this.call('quest.get', player === undefined ? { id } : { id, player })
  }
  // The quest book's buttons: the bot presses them for itself (the body does the client's half). task, reward and
  // choice are the position in quest.get, counted from 0.
  // Available only while no task is running (busy otherwise); older bodies don't have these methods (unknown_method).
  /** "Detect/Submit" on the quest screen. */
  questSubmit(bot: string, id: string): Promise<QuestPressResult> {
    return this.call('quest.submit', { bot, id })
  }
  /** The box of a checkbox task. */
  questCheck(bot: string, id: string, task: number): Promise<QuestPressResult> {
    return this.call('quest.check', { bot, id, task })
  }
  /** Picks one item of a choice reward. */
  questChoose(bot: string, id: string, reward: number, choice: number): Promise<QuestPressResult> {
    return this.call('quest.choose', { bot, id, reward, choice })
  }
  /** "Claim" on the quest screen. */
  questClaim(bot: string, id: string): Promise<QuestPressResult> {
    return this.call('quest.claim', { bot, id })
  }

  // Blueprints
  blueprintList(): Promise<{ blueprints?: BlueprintEntry[]; folder?: string }> {
    return this.call('blueprint.list')
  }
  /**
   * Compares the world with the blueprint block by block, read-only. With bot, its dimension is used and materials
   * includes what it carries (have).
   */
  blueprintCheck(p: BlueprintPlacement & { bot?: string; dim?: number; layers?: boolean }): Promise<BlueprintCheck> {
    return this.call('blueprint.check', p)
  }
  /**
   * The blueprint's own contents (material list, every block), independent of the world. from / to are two corners
   * inside the blueprint (counted from 0 at the lowest corner, both inclusive); the whole blueprint when absent. At
   * most 262144 blocks at a time, too_large beyond that. cells:false returns only the material list.
   */
  blueprintRead(p: { name: string; from?: BlockPos; to?: BlockPos; cells?: boolean }): Promise<BlueprintContent> {
    return this.call('blueprint.read', p)
  }
  /** data is the base64 of the .schematic file's contents (file size at most 2 MiB). The same name is overwritten. */
  blueprintPut(name: string, data: string): Promise<BlueprintEntry> {
    return this.call('blueprint.put', { name, data })
  }
  blueprintRemove(name: string): Promise<{ removed?: boolean }> {
    return this.call('blueprint.remove', { name })
  }

  // Bot lifecycle
  botList(): Promise<{ bots?: BotListEntry[] }> {
    return this.call('bot.list')
  }
  /**
   * skin: the signed textures property; when absent the body uses the one it remembers (a new bot has the default
   * skin).
   */
  botSpawn(p: { name: string; dim?: number; x?: number; y?: number; z?: number; skin?: SkinProperty }): Promise<BotStatus> {
    return this.call('bot.spawn', p)
  }
  /**
   * Changes the name or skin; it stays the same player (the UUID doesn't change). skin null removes it, absent leaves
   * it alone. When online it logs out and in again at once, and its task is interrupted.
   * Older bodies don't have this method: unknown_method.
   */
  botProfile(p: { bot: string; name?: string; skin?: SkinProperty | null }): Promise<BotStatus> {
    return this.call('bot.profile', p)
  }
  botDespawn(bot: string): Promise<Record<string, never>> {
    return this.call('bot.despawn', { bot })
  }
  /** Forgets an offline bot (its player save isn't deleted). */
  botRemove(bot: string): Promise<Record<string, never>> {
    return this.call('bot.remove', { bot })
  }
  botStatus(bot: string): Promise<BotStatus> {
    return this.call('bot.status', { bot })
  }
  botConfigure(bot: string, settings: Record<string, unknown>): Promise<{ settings?: Record<string, unknown> }> {
    return this.call('bot.configure', { bot, settings })
  }
  /**
   * Speaks in public chat. The body splits text over 100 characters into lines itself (after punctuation where
   * possible), about one line per second; at most 1000 characters at a time and 20 lines queued.
   * Returns how many lines were queued, how many didn't fit because the queue was full, and how many characters were
   * cut for length (older bodies return nothing).
   */
  botChat(bot: string, message: string): Promise<{ lines?: number; droppedLines?: number; cutChars?: number }> {
    return this.call('bot.chat', { bot, message })
  }
  /**
   * Shares a waypoint with every player as the bot, through the Share Where I am mod: each client prints it in chat
   * with a button that saves it to the player's JourneyMap, and note as a line under it. dim defaults to the dimension
   * the bot is in. not_found when the server lacks that mod; older bodies answer unknown_method.
   */
  waypointShare(bot: string, waypoint: { name: string; x: number; y: number; z: number; dim?: number; color?: number; note?: string }): Promise<{ name: string; x: number; y: number; z: number; dim: number; note?: string }> {
    return this.call('waypoint.share', { bot, ...waypoint })
  }
  /**
   * Shares a production plan with every player as the bot, on Not Enough Items' chat item link, as the GTNH Planner
   * client mod's Share in chat does: a client with the planner opens the plan on a click. data is the planner's own
   * plan text. not_found when the server's NEI links no payloads, too_large beyond what a link holds; older bodies
   * answer unknown_method.
   */
  planShare(bot: string, name: string, data: string): Promise<{ name: string; chars: number }> {
    return this.call('plan.share', { bot, name, data })
  }
  botCommand(bot: string, command: string): Promise<{ output?: string[] }> {
    return this.call('bot.command', { bot, command })
  }
  /** Status or invite-acceptance across ServerUtilities claims, GTNH Teams, and BetterQuesting parties. */
  botTeams(bot: string, p: { action?: 'status' | 'join'; team?: string } = {}): Promise<BotTeamsResult> {
    return this.call('bot.teams', { bot, ...p })
  }
  /** One bot whispers to another: long, at once, line breaks kept (bodies from before it answer unknown_method). */
  botTell(bot: string, to: string, message: string): Promise<{ output?: string[] }> {
    return this.call('bot.tell', { bot, to, message })
  }
  /**
   * A player or bot is speaking to this bot: it looks at them for a while, when it sees them (bodies from before it
   * answer unknown_method).
   */
  botAttend(bot: string, player: string): Promise<Record<string, never>> {
    return this.call('bot.attend', { bot, player })
  }
  botLook(bot: string, pos: BlockPos): Promise<Record<string, never>> {
    return this.call('bot.look', { bot, ...pos })
  }
  botDrop(bot: string, what: { items: ItemFilter[] } | { all: true }): Promise<{ dropped?: number }> {
    return this.call('bot.drop', { bot, ...what })
  }
  botProbe(bot: string, pos: BlockPos): Promise<ProbeResult> {
    return this.call('bot.probe', { bot, ...pos })
  }
  /** Mod keys the body can press (older bodies don't have this method: unknown_method). */
  botKeys(): Promise<{ keys?: KeyInfo[]; clientOnly?: ClientOnlyScreen[] }> {
    return this.call('bot.keys')
  }
  /**
   * Presses a mod's key once, as a player would; sneak means holding Shift. Available only while no task is running
   * (busy otherwise).
   */
  botKey(bot: string, key: string, sneak?: boolean): Promise<KeyPressResult> {
    return this.call('bot.key', { bot, key, ...(sneak === true ? { sneak: true } : {}) })
  }

  // OpenComputers computers, named by the position of the case, the screen or the keyboard. Bodies from before them
  // answer unknown_method; a server without the mod answers not_installed.
  computerState(bot: string, at: BlockPos): Promise<ComputerState> {
    return this.call('computer.state', { bot, ...at })
  }
  computerScreen(bot: string, at: BlockPos): Promise<ComputerScreen> {
    return this.call('computer.screen', { bot, ...at })
  }
  computerRead(bot: string, at: BlockPos, path: string, opts: { offset?: number; limit?: number; fs?: string } = {}): Promise<ComputerFile> {
    return this.call('computer.read', { bot, ...at, path, ...opts })
  }
  computerList(bot: string, at: BlockPos, path: string, opts: { offset?: number; limit?: number; fs?: string } = {}): Promise<ComputerListing> {
    return this.call('computer.list', { bot, ...at, path, ...opts })
  }
  /** Types text, pastes, then presses keys, in that order, as the bot at the keyboard (out_of_reach when it is not). */
  /**
   * One answer, when the file is there (with size: when it is exactly that many bytes), when the computer stops,
   * restarts or is unloaded, or after timeoutMs (the body waits at most 60 s), whichever is first. Bodies from before
   * it answer unknown_method.
   */
  computerWait(bot: string, at: BlockPos, path: string, opts: { timeoutMs: number; size?: number; fs?: string }): Promise<ComputerWait> {
    return this.requester.request('computer.wait', { bot, ...at, path, ...opts }, { timeoutMs: opts.timeoutMs + 10_000 }) as Promise<ComputerWait>
  }
  computerInput(bot: string, at: BlockPos, input: { text?: string; paste?: string; keys?: string[]; walkMs?: number }): Promise<ComputerInputResult> {
    return this.call('computer.input', { bot, ...at, ...input })
  }
  /** Drops a file onto the screen; OpenOS writes it under the directory its shell is in. */
  computerDrop(bot: string, at: BlockPos, name: string, content: string, opts: { walkMs?: number } = {}): Promise<ComputerDropResult> {
    return this.call('computer.drop', { bot, ...at, name, content, ...opts })
  }

  // Managed mode
  /**
   * A brain the mod started tells it that it is up, and where its panel really listens (the port may have been
   * picked by the system). Bodies from before managed mode answer unknown_method.
   */
  brainReady(name: string, panel: { host: string; port: number }): Promise<Record<string, never>> {
    return this.call('brain.ready', { name, panel })
  }

  /** The stored identities of the squad and which of them run. Only for the leader's connection (denied otherwise). */
  squadList(): Promise<SquadListResult> {
    return this.call('squad.list')
  }
  /**
   * Starts a member's brain: a stored identity, or a new one made here. denied: the cap is reached, the name is a
   * person's, or this is not the leader's connection; busy: the runtime is still being prepared. One that already
   * runs answers with its state.
   */
  squadStart(params: SquadStartParams): Promise<SquadStartResult> {
    return this.call('squad.start', params)
  }
  /** Takes a member's body out of the game and ends its brain. */
  squadStop(id: string): Promise<SquadStopResult> {
    return this.call('squad.stop', { id })
  }

  // Tasks
  /** replaced: ids of the tasks it canceled in replace mode. */
  taskStart(bot: string, task: TaskSpec, mode: 'replace' | 'append' = 'replace'): Promise<{ task: TaskInfo; replaced?: string[] }> {
    return this.call('task.start', { bot, task, mode })
  }
  /** ids: ids of the canceled tasks. */
  taskCancel(bot: string, id?: string): Promise<{ canceled?: number; ids?: string[] }> {
    return this.call('task.cancel', id === undefined ? { bot } : { bot, id })
  }
  taskList(bot: string): Promise<TaskList> {
    return this.call('task.list', { bot })
  }
}
