// What the "Now" page needs: how things are with it in the game at this moment, in a shape the panel can draw
// directly.
//   - what it carries: what is in each slot, what it is called (the name in the local item table, or the English name
//     given by the body when not found), and how to draw its icon;
//   - the slots of the open screen (chest, machine);
//   - nearby players (those in the same dimension by distance);
//   - a top view of the ground around it (the surface from world.scan, colored by the block color table).
// This only reads and changes nothing: everything asked of the body is read-only, and a part that can't be obtained
// is simply absent while the others are given as usual.
//
// How to draw an item's icon (ItemLook), tried in this order:
//   1. the item icon atlas (icons/ in the packdata) has it: { icon: index }
//   2. it is a block, and the block texture atlas (textures/) has its texture: { tex: cell } (the panel enlarges that
//      cell as the icon)
//   3. it is a block in the color table: { color: color, known: true }
//   4. none of these: { color: a fixed color computed from the id, known: false } (the panel draws a color swatch
//      with the first letter of the name)

import fs from 'node:fs'
import path from 'node:path'
import type { BridgeApi } from '../bridge/api.ts'
import type { BridgeStatus } from '../bridge/client.ts'
import type { BotStatus, InventoryItem, Item, ScanResult, ScreenState, ServerInfo } from '../bridge/protocol.ts'
import type { DesignWorkspace } from '../design/index.ts'
import { itemIconsStillValid, loadItemIcons } from '../packdata/icons.ts'
import type { ItemIcons } from '../packdata/icons.ts'
import type { TextureAtlas } from '../packdata/index.ts'
import { BlockLooks, stableColor } from '../render/index.ts'
import type { RGB } from '../render/index.ts'
import type { ConfigStore } from '../store/config.ts'
import { fluidName, nameOf } from '../tools/format.ts'
import { errorText } from '../util.ts'
import { N_ } from '../i18n/index.ts'
import type { Translate } from '../i18n/index.ts'

export type ItemLook = { icon: number } | { tex: number; tint?: RGB } | { color: RGB; known: boolean }

export interface ItemView {
  id: string
  meta: number
  count: number
  /** The name for people to read: the local one, the English name given by the body when not found, or else the id. */
  name: string
  /** The English name given by the body; absent when it is the same as name or there is none. */
  en?: string
  /** Fraction of durability left (0–1), tools only. */
  durability?: number
  look: ItemLook
}

export interface SlotView {
  slot: number
  item?: ItemView
  /** On the open screen: this slot belongs to its own inventory. */
  own?: boolean
  /** A slot nothing can be put into (where the machine gives its products). */
  takesNothing?: boolean
  /** A slot that only displays something and holds no real item (the programmed circuit setting). */
  ghost?: boolean
}

/**
 * Something other than a slot on the open screen ("Controls on a screen" in docs/PROTOCOL.md): a switch, choice,
 * number, a panel (tab) that can be opened, a fluid slot, a button.
 * The names are the screen's own (fluidAutoOutput, cover_panel_west, …); the panel only displays them and doesn't
 * operate them.
 */
export interface ControlView {
  /** Which panel it is on (the screen's own name). */
  panel?: string
  key: string
  /** The part of key before the colon: the name for people to read. */
  name: string
  /** switch | choice | number | text | panel | fluid | button | value | other */
  kind: string
  value?: string | number | boolean
  /** Display only, doesn't accept changes from the player. */
  readOnly?: boolean
  /** When kind is panel: whether this panel is open now. */
  open?: boolean
  /** When kind is choice: the options available. */
  options?: string[]
  /**
   * When kind is fluid: which fluid is in the slot (name is the local name, or the one given by the body when not
   * found; look is its icon, absent when the atlas doesn't have it), how many mB, and how much it holds; an empty one
   * has no id.
   */
  fluid?: { id?: string; name?: string; look?: ItemLook; amount: number; capacity?: number; fills?: boolean; drains?: boolean }
}

/** At most this many controls of one screen are given to the panel (more aren't listed, but the total is included). */
const CONTROLS_MAX = 80

export interface LiveDeps {
  config: ConfigStore
  bridge: BridgeApi
  bridgeStatus(): BridgeStatus
  design: DesignWorkspace
  textures?: TextureAtlas
  /**
   * The item icon atlas. false: there is none, and don't look for it; absent: look once in the configured packdata
   * directory.
   */
  icons?: ItemIcons | false
  now(): number
}

const BRAIN_ROOT = path.resolve(import.meta.dirname, '..', '..')
/** How far the top view reaches at most (world.scan covers at most 64×64 columns at a time). */
export const MINIMAP_MAX_RADIUS = 31
const MINIMAP_DEFAULT_RADIUS = 24
const MINIMAP_CACHE_MS = 2500
const LIVE_CACHE_MS = 700
/** How often to check whether the description file of the item icons has been replaced. */
const ICONS_RECHECK_MS = 5000
const NAMES_PER_REQUEST = 200

/** A cached answer in the request's language: `reason` is an English key (N_), or a bridge error that reads as it is. */
function withReason(data: Record<string, unknown>, t: Translate): Record<string, unknown> {
  return typeof data.reason === 'string' ? { ...data, reason: t(data.reason) } : data
}

function finite(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v)
}

/** A control given by the body → what the panel displays. Those that can't be recognized (no key) are dropped. */
function controlView(raw: unknown, icons: ItemIcons | undefined): ControlView | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.key !== 'string' || r.key.length === 0) return undefined
  const view: ControlView = { key: r.key, name: r.key.split(':')[0] || r.key, kind: typeof r.kind === 'string' ? r.kind : 'other' }
  if (typeof r.panel === 'string' && r.panel.length > 0) view.panel = r.panel
  if (typeof r.value === 'string' || typeof r.value === 'number' || typeof r.value === 'boolean') view.value = typeof r.value === 'string' ? r.value.slice(0, 200) : r.value
  if (r.readOnly === true) view.readOnly = true
  if (typeof r.open === 'boolean') view.open = r.open
  if (Array.isArray(r.options)) view.options = r.options.filter((o): o is string => typeof o === 'string').slice(0, 40)
  if (view.kind === 'fluid') {
    const id = typeof r.fluid === 'string' && r.fluid.length > 0 ? r.fluid : undefined
    view.fluid = { amount: finite(r.amount) ? r.amount : 0 }
    if (id !== undefined) {
      view.fluid.id = id
      view.fluid.name = fluidName(id, typeof r.name === 'string' ? r.name : undefined)
      const icon = icons?.indexOfFluid?.(id)
      if (icon !== undefined) view.fluid.look = { icon }
    }
    if (finite(r.capacity)) view.fluid.capacity = r.capacity
    if (typeof r.fills === 'boolean') view.fluid.fills = r.fills
    if (typeof r.drains === 'boolean') view.fluid.drains = r.drains
  }
  return view
}

export class PanelLive {
  private readonly deps: LiveDeps
  private icons: ItemIcons | undefined
  private iconsLooked = false
  private iconsCheckedAt = 0
  private looks: { table: object; looks: BlockLooks } | undefined
  private liveCache: { at: number; data: Record<string, unknown> } | undefined
  private mapCache: { at: number; key: string; data: Record<string, unknown> } | undefined

  constructor(deps: LiveDeps) {
    this.deps = deps
    if (deps.icons !== undefined) {
      this.icons = deps.icons === false ? undefined : deps.icons
      this.iconsLooked = true
    }
  }

  /**
   * The item icon atlas: read once on first use, and the outcome is remembered. After that the description file is
   * only checked every so often for having been replaced (the data was exported again while the brain was running):
   * if so there are no icons until the brain restarts, since the line numbers in memory no longer match the images on
   * disk.
   */
  private itemIcons(): ItemIcons | undefined {
    const log = (message: string): void => console.log(`${new Date().toISOString()} [packdata] ${message}`)
    if (!this.iconsLooked) {
      this.iconsLooked = true
      this.icons = loadItemIcons(path.resolve(BRAIN_ROOT, this.deps.config.packdataDir()), log)
      this.iconsCheckedAt = this.deps.now()
    } else if (this.icons && this.deps.now() - this.iconsCheckedAt > ICONS_RECHECK_MS) {
      this.iconsCheckedAt = this.deps.now()
      if (!itemIconsStillValid(this.icons)) {
        this.icons = undefined
        log('the item icons were exported again while the brain was running and no longer match the item table in memory: the panel draws stand-ins until the brain restarts and picks up the new icons')
      }
    }
    return this.icons
  }

  private blockLooks(): BlockLooks {
    const table = this.deps.design.colors()
    if (this.looks?.table !== table) this.looks = { table, looks: new BlockLooks(table) }
    return this.looks.looks
  }

  /** Where the two atlases for drawing icons on the panel are, and how to cut them. One that is missing is null. */
  looksInfo(): { icons: unknown; textures: unknown } {
    const icons = this.itemIcons()
    const textures = this.deps.textures
    return {
      // Icon n is in image floor(n / (columns*rows)), at cell n % (columns*rows) in it; the panel fetches only the
      // images it needs
      icons: icons
        ? {
            cell: icons.cell,
            columns: icons.columns,
            rows: icons.rows,
            sheets: icons.files.map((_, n) => `/api/icons/sheet?n=${n}&v=${encodeURIComponent(icons.version)}`),
          }
        : null,
      textures: textures ? { url: `/api/textures/atlas.png?v=${encodeURIComponent(textures.version)}`, tile: textures.tile, columns: textures.columns, rows: textures.rows } : null,
    }
  }

  /** Image n of the item icon atlas, unchanged. Returns undefined when there is no such image. */
  iconSheet(n: number): Buffer | undefined {
    const icons = this.itemIcons()
    if (!icons) return undefined
    if (icons.readSheet) return icons.readSheet(n)
    const file = icons.files[n]
    if (file === undefined) return undefined
    try {
      return fs.readFileSync(file)
    } catch {
      return undefined
    }
  }

  /** How to draw an item's icon. */
  lookOf(id: string, meta: number): ItemLook {
    const icon = this.itemIcons()?.indexOf(id, meta)
    if (icon !== undefined) return { icon }
    // An item's meta can be large (GregTech's meta items); only 0–15 can be a block that is placed
    if (meta >= 0 && meta <= 15) {
      const look = this.blockLooks().of({ id, meta })
      if (look.source !== 'hash' && !look.marker) {
        const name = look.texTop ?? look.tex
        const tile = name !== undefined ? this.deps.textures?.tiles.get(name) : undefined
        if (tile !== undefined) {
          const tint = look.tintTop ?? look.tint
          return tint ? { tex: tile, tint } : { tex: tile }
        }
        return { color: look.top, known: true }
      }
    }
    return { color: stableColor(id), known: false }
  }

  /**
   * The names of a batch of items (used by the conversation page to show item ids in tool arguments as names). q is
   * "id/meta" separated by commas (meta is 0 when left out), at most 200 at a time.
   * Only those whose name can be found are returned.
   */
  itemNames(q: string): { names: Record<string, string> } {
    const names: Record<string, string> = {}
    for (const key of q.split(',').slice(0, NAMES_PER_REQUEST)) {
      const slash = key.lastIndexOf('/')
      const id = slash > 0 ? key.slice(0, slash) : key
      const meta = slash > 0 ? Number(key.slice(slash + 1)) : 0
      if (id.length === 0 || id.length > 200 || !Number.isInteger(meta)) continue
      const name = nameOf({ id, meta })
      if (name !== undefined) names[`${id}/${meta}`] = name
    }
    return { names }
  }

  /** An item given by the body → an item the panel draws. Returns undefined when it can't be recognized (no id). */
  itemView(raw: Item | InventoryItem | null | undefined): ItemView | undefined {
    if (!raw || typeof raw.id !== 'string' || raw.id.length === 0) return undefined
    const meta = finite(raw.meta) ? raw.meta : 0
    const server = typeof raw.name === 'string' && raw.name.length > 0 ? raw.name : undefined
    const name = nameOf(raw) ?? server ?? raw.id
    const view: ItemView = { id: raw.id, meta, count: finite(raw.count) ? raw.count : 1, name, look: this.lookOf(raw.id, meta) }
    if (server !== undefined && server !== name) view.en = server
    const durability = (raw as InventoryItem).durability
    if (finite(durability)) view.durability = Math.max(0, Math.min(1, durability))
    return view
  }

  /**
   * The data of the "Now" page. When the game isn't connected or it is offline, a complete object is returned too
   * (online: false plus the reason), and the panel draws its "can't see" state from it.
   * Several requests within the same second ask the body only once.
   */
  async live(t: Translate): Promise<unknown> {
    const now = this.deps.now()
    if (this.liveCache && now - this.liveCache.at < LIVE_CACHE_MS) return withReason(this.liveCache.data, t)
    const data = await this.build(now)
    this.liveCache = { at: now, data }
    return withReason(data, t)
  }

  private async build(now: number): Promise<Record<string, unknown>> {
    const name = this.deps.config.get().bot.name
    const base = { time: now, name, looks: this.looksInfo() }
    if (this.deps.bridgeStatus().state !== 'connected') return { ...base, connected: false, online: false, reason: N_('Not connected to the game') }

    const [st, si] = await Promise.allSettled([this.deps.bridge.botStatus(name), this.deps.bridge.serverInfo()])
    if (st.status !== 'fulfilled') {
      return { ...base, connected: true, online: false, reason: st.reason instanceof Error ? st.reason.message : String(st.reason) }
    }
    const status: BotStatus = st.value
    const server: ServerInfo | undefined = si.status === 'fulfilled' ? si.value : undefined
    if (!status.online) return { ...base, connected: true, online: false, settings: status.settings ?? {}, players: this.players(server, name, undefined) }

    // The open screen: while a task is running the body won't let it be looked at (busy), which is treated as none
    let screen: ScreenState | undefined
    try {
      screen = await this.deps.bridge.screenLook(name)
    } catch {
      screen = undefined
    }

    const inventory: SlotView[] = []
    for (const raw of status.inventory ?? []) {
      const item = this.itemView(raw)
      if (item && finite(raw.slot)) inventory.push({ slot: raw.slot, item })
    }
    return {
      ...base,
      connected: true,
      online: true,
      dim: status.dim ?? null,
      pos: status.pos ?? null,
      block: status.block ?? null,
      yaw: finite(status.yaw) ? status.yaw : null,
      pitch: finite(status.pitch) ? status.pitch : null,
      onGround: status.onGround ?? null,
      inWater: status.inWater ?? null,
      health: finite(status.health) ? status.health : null,
      maxHealth: finite(status.maxHealth) ? status.maxHealth : 20,
      food: finite(status.food) ? status.food : null,
      xpLevel: finite(status.xpLevel) ? status.xpLevel : null,
      heldSlot: finite(status.heldSlot) ? status.heldSlot : null,
      freeSlots: finite(status.freeSlots) ? status.freeSlots : null,
      settings: status.settings ?? {},
      inventory,
      // The order of armor in the protocol is 1.7.10's armorInventory: 0 boots, 1 leggings, 2 chestplate, 3 helmet
      armor: [0, 1, 2, 3].map((n) => this.itemView(status.armor?.[n]) ?? null),
      // Things worn outside the armor slots (the back slot of the adventure backpack mod): which slot, what it is,
      // and how much is in its tanks, written in the hint
      worn: (status.worn ?? []).flatMap((w) => {
        const item = this.itemView(w)
        return item ? [{ slot: w.slot, item, tanks: w.tanks ?? [] }] : []
      }),
      screen: screen?.open ? this.screenView(screen) : null,
      players: this.players(server, name, status),
      world: server ? { dayTime: server.dayTime ?? null, isDay: server.isDay ?? null, raining: server.raining ?? null, tps: server.tps ?? null } : null,
    }
  }

  private screenView(screen: ScreenState): unknown {
    const slots: SlotView[] = []
    for (const s of screen.slots ?? []) {
      if (!finite(s.slot)) continue
      const view: SlotView = { slot: s.slot }
      const item = this.itemView(s.item)
      if (item) view.item = item
      if (s.own) view.own = true
      if (s.takesNothing) view.takesNothing = true
      if (s.ghost) view.ghost = true
      slots.push(view)
    }
    const all = screen.controls
    const icons = this.itemIcons()
    const controls = Array.isArray(all) ? all.slice(0, CONTROLS_MAX).map((c) => controlView(c, icons)).filter((c): c is ControlView => c !== undefined) : []
    return {
      name: screen.screen ?? '',
      slotCount: screen.slotCount ?? slots.length,
      slots,
      cursor: this.itemView(screen.cursor) ?? null,
      controls,
      ...(Array.isArray(all) && all.length > controls.length ? { controlsTotal: all.length } : {}),
    }
  }

  /**
   * Other players: those in the same dimension come first by distance, with distance and direction; those in other
   * dimensions after them.
   */
  private players(server: ServerInfo | undefined, self: string, status: BotStatus | undefined): unknown[] {
    const out: { name: string; isBot: boolean; dim: number | null; dist: number | null; dx?: number; dy?: number; dz?: number }[] = []
    for (const p of server?.players ?? []) {
      if (typeof p.name !== 'string' || p.name.toLowerCase() === self.toLowerCase()) continue
      const same = status?.pos !== undefined && p.pos !== undefined && p.dim !== undefined && p.dim === status.dim
      if (same) {
        const dx = p.pos!.x - status!.pos!.x
        const dy = p.pos!.y - status!.pos!.y
        const dz = p.pos!.z - status!.pos!.z
        out.push({ name: p.name, isBot: p.isBot === true, dim: p.dim ?? null, dist: Math.round(Math.hypot(dx, dy, dz) * 10) / 10, dx: Math.round(dx), dy: Math.round(dy), dz: Math.round(dz) })
      } else {
        out.push({ name: p.name, isBot: p.isBot === true, dim: p.dim ?? null, dist: null })
      }
    }
    return out.sort((a, b) => (a.dist ?? Infinity) - (b.dist ?? Infinity) || a.name.localeCompare(b.name))
  }

  /**
   * A top view of the ground around it: the surface within radius blocks of it. Each column gives which block it is
   * (a palette index) and the height, and each kind of block in the palette has its name and the color of its top;
   * the panel does the coloring and shading itself. available is false when it is offline, not connected, or the
   * chunk isn't loaded.
   */
  async minimap(radiusText: string | null, t: Translate): Promise<unknown> {
    const wanted = Number(radiusText ?? MINIMAP_DEFAULT_RADIUS)
    const radius = Number.isFinite(wanted) ? Math.max(4, Math.min(MINIMAP_MAX_RADIUS, Math.round(wanted))) : MINIMAP_DEFAULT_RADIUS
    const now = this.deps.now()
    const name = this.deps.config.get().bot.name
    const key = `${name}/${radius}`
    if (this.mapCache && this.mapCache.key === key && now - this.mapCache.at < MINIMAP_CACHE_MS) return withReason(this.mapCache.data, t)
    const data = await this.buildMinimap(name, radius, now)
    this.mapCache = { at: now, key, data }
    return withReason(data, t)
  }

  private async buildMinimap(name: string, radius: number, now: number): Promise<Record<string, unknown>> {
    const none = (reason: string): Record<string, unknown> => ({ time: now, available: false, reason })
    if (this.deps.bridgeStatus().state !== 'connected') return none(N_('Not connected to the game'))
    let status: BotStatus
    let scan: ScanResult
    let server: ServerInfo | undefined
    try {
      status = await this.deps.bridge.botStatus(name)
      if (!status.online || !status.block) return none(N_('It is not online'))
      const { x, z } = status.block
      const dim = status.dim
      ;[scan, server] = await Promise.all([
        this.deps.bridge.worldScan({ ...(dim !== undefined ? { dim } : {}), x1: x - radius, z1: z - radius, x2: x + radius, z2: z + radius }),
        this.deps.bridge.serverInfo().catch(() => undefined),
      ])
    } catch (e) {
      return none(errorText(e))
    }
    const width = scan.x2 - scan.x1 + 1
    const depth = scan.z2 - scan.z1 + 1
    if (!(width > 0 && depth > 0) || !Array.isArray(scan.heights) || scan.heights.length !== depth) return none(N_('The surface data from the body is wrong'))
    const looks = this.blockLooks()
    const liquid = new Set(scan.liquidPalette ?? [])
    const palette = (scan.palette ?? []).map((id, n) => {
      const look = looks.of({ id, meta: 0 })
      return { id, name: this.deps.design.nameOf({ id, meta: 0 }) ?? null, color: look.tintTop ?? look.top, known: look.source !== 'hash', ...(liquid.has(n) ? { liquid: true } : {}) }
    })
    const heights: number[] = []
    const tops: number[] = []
    for (let z = 0; z < depth; z++) {
      const hRow = scan.heights[z] ?? []
      const tRow = scan.tops?.[z] ?? []
      for (let x = 0; x < width; x++) {
        heights.push(finite(hRow[x]) ? hRow[x]! : -1)
        tops.push(finite(tRow[x]) ? tRow[x]! : -1)
      }
    }
    const players: { name: string; x: number; z: number; isBot: boolean }[] = []
    for (const p of server?.players ?? []) {
      if (!p.pos || p.dim !== status.dim || p.name.toLowerCase() === name.toLowerCase()) continue
      if (p.pos.x < scan.x1 || p.pos.x > scan.x2 + 1 || p.pos.z < scan.z1 || p.pos.z > scan.z2 + 1) continue
      players.push({ name: p.name, x: p.pos.x, z: p.pos.z, isBot: p.isBot === true })
    }
    return {
      time: now,
      available: true,
      dim: status.dim ?? null,
      x1: scan.x1,
      z1: scan.z1,
      width,
      depth,
      palette,
      tops,
      heights,
      unloaded: scan.stats?.unloaded ?? 0,
      self: { x: status.pos?.x ?? status.block!.x + 0.5, y: status.block!.y, z: status.pos?.z ?? status.block!.z + 0.5, yaw: finite(status.yaw) ? status.yaw : null },
      players,
    }
  }
}
