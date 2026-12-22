// A saved FactoryProject as the GTNH Planner client mod's own plan text: what its Share in chat sends and its chat
// link opens (com.gtnhplanner Serializer at jackwrichards/gtnh-planner-mod 69dd09f). The mod's importer does this in a
// running game, from NEI; here it is done from the plan's local recipe snapshots alone, and whatever those cannot
// tell is said in the notes.
import { createHash } from 'node:crypto'
import { gunzipSync, gzipSync } from 'node:zlib'
import type { GamePage, Recipe as LocalRecipe, RecipeSlot } from '../packdata/recipes.ts'
import { ANY_META } from '../packdata/recipes.ts'
import { CRAFTING, SMELTING, catalogMachine, isCoilTier, isHandCrafting, overclockTierIndex, recipeTierIndex, tierIndex, tierName } from './catalog.ts'
import type { CatalogMachine } from './catalog.ts'
import type { FactoryEdge, FactoryNode, FactoryProject, FactoryStorage, Recipe } from './model.ts'

/** One spot a card's machine is shown on in the world: a block's place and the way the machine faces. */
export interface SharePlace { x: number; y: number; z: number; dim?: number; facing?: number }
export interface ShareOptions {
  /** Spots by node id; a card of several machines takes several. */
  places?: Record<string, SharePlace[]>
  /** Machines each node needs by the plan's report, by node id (`node#r1` for a shared machine's further recipes). */
  machines?: Record<string, number>
  /** A recipe's NEI page and the game's order of its outputs, by the recipe's key in the local data. */
  gamePage?: (recipeKey: string) => GamePage | undefined
}
export interface SharedPlan {
  /** The plan text: the mod's save as compact JSON, gzipped, in standard base64. */
  data: string
  name: string
  /** Recipe cards written. */
  cards: number
  drawers: number
  wires: number
  ghosts: number
  /** What may not come through as the plan has it, each said once. */
  notes: string[]
  graph: PlanGraph
}
export class PlanShareError extends Error {
  readonly code: string
  constructor(code: string, message: string) {
    super(message)
    this.name = 'PlanShareError'
    this.code = code
  }
}

type Json = Record<string, unknown>
export interface PlanGraph {
  balanceMode: 'AUTO'; zoom: number; panX: number; panY: number; name: string
  nodes: Json[]; edges: Json[]; notes: never[]; groups: Json[]; drawers: Json[]
}
type Snapshot = Omit<LocalRecipe, 'ref'>

const NAME_MAX = 64
/** The planner places a card of several machines on at most this many spots. */
const SPOTS_MAX = 64
const MACHINES_MAX = 4096
const AMPS_MAX = 16_777_216
const FACINGS = ['south', 'west', 'north', 'east']
const GT_PROFILE = 'gregtech:unified'
/**
 * GregTech files some recipes of these maps under a category of their own, which NEI names the page by. Only for
 * local data that does not record the page.
 */
const SUBCATEGORY_MAPS = new Set(['gt.recipe.macerator', 'gt.recipe.arcfurnace', 'gt.recipe.fluidextractor', 'gt.recipe.alloysmelter',
  'gt.recipe.hammer', 'gt.recipe.extruder', 'gt.recipe.fluidsolidifier', 'gt.recipe.alloyblastsmelter'])
/** Local data that does not record the game's order keeps these maps' outputs sorted. */
const SORTED_OUTPUT_MAPS = new Set(['gt.recipe.centrifuge', 'gt.recipe.multicentrifuge', 'gt.recipe.eyeofharmony'])
/** Machine options the mod keeps under their own names; every other one goes under machine:<id>. */
const isModelledOption = (key: string): boolean => key.startsWith('tgs') || key.startsWith('bioVat')
const isSteam = (label: string): boolean => /\bsteam\b|\bhigh pressure\b/i.test(label)
const voltageOf = (tier: number): number => 8 * 4 ** tier

function isRecord(value: unknown): value is Json { return value !== null && typeof value === 'object' && !Array.isArray(value) }

/** The same id for the same plan and thing every time, so that sharing a plan again gives the same text. */
function uuid(planId: string, key: string): string {
  const hex = createHash('sha256').update(`${planId}\n${key}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

/** Upstream's item id (`registry`, `registry@meta`) as registry name and damage. */
function splitItem(id: string): { id: string; meta: number } {
  const at = id.lastIndexOf('@')
  const meta = at < 0 ? 0 : Number(id.slice(at + 1))
  return at < 0 || !Number.isInteger(meta) ? { id, meta: 0 } : { id: id.slice(0, at), meta }
}
const itemKey = (id: string, meta: number): string => `item:${id}:${meta === ANY_META ? 0 : meta}`
/** An item as NEI writes one in a recipe id. A wildcard damage is the lowest one NEI shows in the slot. */
const neiItem = (id: string, meta: number, count = 1): Json => ({ Count: count, Damage: meta === ANY_META ? 0 : meta, strId: id })

/** `same` tells two slots of one thing apart from two things; `key` is the resource as the mod names it. */
interface Port { kind: 'item' | 'fluid'; ids: Set<string>; same: string; key: string; label: string }
interface Section {
  key: string
  uuid: string
  recipe: Recipe
  snapshot: Snapshot
  inputs: Port[]
  outputs: Port[]
  /** Whether the outputs stand in the game's order. */
  ordered: boolean
  json: Json
}

function snapshotOf(recipe: Recipe): Snapshot | undefined {
  const binding = recipe.metadata?.localBinding
  const snapshot = isRecord(binding) ? binding.snapshot : undefined
  if (!isRecord(snapshot) || !isRecord(snapshot.handler) || typeof snapshot.handler.key !== 'string') return undefined
  for (const list of ['in', 'out', 'fin', 'fout']) if (!Array.isArray(snapshot[list])) return undefined
  return snapshot as unknown as Snapshot
}

/** The slot's first concrete item: the item itself, or the first listed member of an ore name or a choice. */
function concrete(slot: RecipeSlot): { id: string; meta: number } | undefined {
  if (slot.kind === 'item') return { id: slot.id, meta: slot.meta }
  const first = slot.any[0]
  return first && { id: first[0], meta: first[1] }
}

function addPort(ports: Port[], port: Port): void {
  const same = ports.find(other => other.kind === port.kind && other.same === port.same)
  if (same) for (const id of port.ids) same.ids.add(id)
  else ports.push(port)
}

/**
 * A card's ports as the mod numbers them: the items that are used up in slot order, then the fluids; the item outputs
 * in slot order, then the fluids. Slots of the same thing are one port. Each port keeps every resource id the plan
 * may wire it by.
 */
/**
 * The recipe's outputs in the game's order: the indexes of `out`, then of `fout`. Undefined when the game keeps no one
 * order for them, or the local data does not record it and sorts this page's outputs itself.
 */
function outputOrder(snapshot: Snapshot, page: GamePage | undefined): { out: number[]; fout: number[] } | undefined {
  const plain = { out: snapshot.out.map((_, index) => index), fout: snapshot.fout.map((_, index) => index) }
  if (page?.out?.length !== snapshot.out.length || page.fout?.length !== snapshot.fout.length) return SORTED_OUTPUT_MAPS.has(snapshot.handler.key) ? undefined : plain
  const out = page.out, fout = page.fout
  if (!snapshot.handler.gregtech) return plain
  if ([...out, ...fout].some(position => position === null)) return undefined
  return { out: plain.out.sort((a, b) => out[a]! - out[b]!), fout: plain.fout.sort((a, b) => fout[a]! - fout[b]!) }
}

function portsOf(recipe: Recipe, snapshot: Snapshot, order: { out: number[]; fout: number[] } | undefined): { inputs: Port[]; outputs: Port[] } {
  const inputs: Port[] = [], outputs: Port[] = []
  snapshot.in.forEach((slot, index) => {
    const item = concrete(slot)
    if (slot.n <= 0 || !item) return
    const native = recipe.inputs[index]
    const ids = new Set<string>([...(native ? [native.id, ...(native.alternatives ?? []).map(alternative => alternative.id)] : []),
      ...(slot.kind === 'item' ? [slot.stackKey ?? (slot.meta === 0 ? slot.id : `${slot.id}@${slot.meta}`)] : [])])
    addPort(inputs, { kind: 'item', ids, same: itemKey(item.id, item.meta), key: itemKey(item.id, item.meta), label: native?.displayName ?? item.id })
  })
  for (const fluid of snapshot.fin) if (fluid.mb > 0) addPort(inputs, { kind: 'fluid', ids: new Set([fluid.f]), same: fluid.f, key: `fluid:${fluid.f}`, label: fluid.name ?? fluid.f })
  for (const index of order?.out ?? snapshot.out.keys()) {
    const stack = snapshot.out[index]!
    const native = recipe.outputs[index]
    const id = stack.stackKey ?? (stack.meta === 0 ? stack.id : `${stack.id}@${stack.meta}`)
    // Stacks that differ only in their extra data are different outputs to the mod.
    addPort(outputs, { kind: 'item', ids: new Set([id, ...(native ? [native.id] : [])]), same: id, key: itemKey(stack.id, stack.meta), label: native?.displayName ?? stack.id })
  }
  for (const fluid of (order?.fout ?? [...snapshot.fout.keys()]).map(index => snapshot.fout[index]!)) addPort(outputs, { kind: 'fluid', ids: new Set([fluid.f]), same: fluid.f, key: `fluid:${fluid.f}`, label: fluid.name ?? fluid.f })
  return { inputs, outputs }
}

function handlerName(snapshot: Snapshot, page?: GamePage): string {
  if (snapshot.handler.key === CRAFTING) return snapshot.width === undefined ? 'codechicken.nei.recipe.ShapelessRecipeHandler' : 'codechicken.nei.recipe.ShapedRecipeHandler'
  if (snapshot.handler.key === SMELTING) return 'codechicken.nei.recipe.FurnaceRecipeHandler'
  return page?.category ?? snapshot.handler.key
}

/**
 * The recipe as NEI finds it again: the page it is on, one item for every slot the page shows (the ones that are not
 * used up too) and one product. Undefined when a slot has no item to name.
 */
function recipeIdOf(snapshot: Snapshot, page: GamePage | undefined, order: { out: number[]; fout: number[] } | undefined): Json | undefined {
  const slots = [...snapshot.in]
  // A shaped grid is compared slot by slot.
  if (snapshot.handler.key === CRAFTING && snapshot.width !== undefined) slots.sort((a, b) => (a.g ?? 0) - (b.g ?? 0))
  const ingredients: Json[] = []
  for (const slot of slots) {
    const item = concrete(slot)
    if (!item) return undefined
    ingredients.push(neiItem(item.id, item.meta))
  }
  for (const fluid of snapshot.fin) ingredients.push({ Count: `${fluid.mb}L`, gtFluidName: fluid.f })
  const product = snapshot.out[order?.out[0] ?? 0], fluid = snapshot.fout[order?.fout[0] ?? 0]
  const result = product ? neiItem(product.id, product.meta, 0) : fluid ? { Count: '0L', gtFluidName: fluid.f } : undefined
  if (!result || ingredients.length === 0) return undefined
  return { handlerName: handlerName(snapshot, page), ingredients, result }
}

/**
 * A single block's own block for a tier: the block of that tier, else of the nearest tier above, else of the highest.
 * The catalog lists a family's blocks without their tiers: GregTech numbers the tiers of one family upward, so the
 * blocks are taken in number order.
 */
function blockForTier(machine: CatalogMachine, tier: number): { block: string; tier: number; at: number } | undefined {
  const tiers = (machine.availableTiers ?? []).map(name => tierIndex(name))
  if (tiers.length === 0 || machine.items.length === 0) return undefined
  const blocks = [...machine.items].sort((a, b) => splitItem(a).meta - splitItem(b).meta)
  const above = tiers.findIndex(index => index >= tier)
  const at = Math.min(above < 0 ? tiers.length - 1 : above, blocks.length - 1)
  return { block: blocks[at]!, tier: tiers[at]!, at }
}

interface Card { machine: string; config?: Json; inferredBlock: boolean }

function cardOf(node: FactoryNode, recipe: Recipe, snapshot: Snapshot, count: number, notes: Set<string>): Card | undefined {
  const machine = catalogMachine(snapshot, node.machineHandlerId)
  if (!machine) return undefined
  if (machine.items.length === 0) {
    // The crafting table is no block of the catalog: the card is named for its page and keeps only a count.
    if (!isHandCrafting(machine.id)) return undefined
    return { machine: machine.label, ...(count !== 1 ? { config: { settings: { machines: count } } } : {}), inferredBlock: false }
  }
  const settings: Json = {}
  const multiblock = machine.kind === 'multiblock'
  const recipeTier = Math.max(0, recipeTierIndex(recipe.eut))
  let tier = -1, amps = 1, block = machine.items[0]!, inferredBlock = false
  if (isSteam(machine.label)) {
    // Steam runs at no voltage.
  } else if (multiblock) {
    const budget = node.powerEuT
    const within = (eut: number): number => { let at = 0; for (let i = 0; voltageOf(i) <= eut && tierName(i) !== undefined; i++) at = i; return at }
    if (node.powerInputMode === 'eut' && budget !== undefined && budget > 0) { tier = within(budget); amps = budget / voltageOf(tier) }
    else if (tierIndex(node.hatchVoltageTier) >= 0) { tier = tierIndex(node.hatchVoltageTier); amps = node.hatchAmps ?? 1 }
    else if (budget !== undefined && budget > 0) { tier = within(budget); amps = budget / voltageOf(tier) }
    else { tier = overclockTierIndex(String(node.overclockTier)); amps = (node.energyHatches ?? 1) <= 1 ? 1 : 2 * node.energyHatches! }
  } else {
    // A machine that comes at one tier only (the furnace, a bronze machine) carries no voltage.
    const picked = machine.availableTiers ? overclockTierIndex(String(node.overclockTier)) : -1
    if (picked >= 0) tier = Math.max(picked, recipeTier)
    const own = tier >= 0 ? blockForTier(machine, tier) : undefined
    if (own) {
      block = own.block
      tier = own.tier
      inferredBlock = own.at > 0 && machine.items.length > 1
    }
  }
  if (tier >= 0 && tierName(tier) !== undefined) settings.voltage = tierName(tier)
  if (multiblock) {
    settings.gt_multiblock = true
    if (!isSteam(machine.label) && tier >= 0) {
      let whole = amps > 0 ? amps : 1
      while (whole > AMPS_MAX && tierName(tier + 1) !== undefined) { whole /= 4; tier++ }
      const rounded = Math.max(1, Math.min(AMPS_MAX, Math.round(whole)))
      if (Math.abs(rounded - whole) > 1e-6) notes.add(`Card ${node.id}: its energy hatches are carried as ${rounded} A ${tierName(tier)}.`)
      settings.voltage = tierName(tier)
      if (rounded !== 1) settings.amp = rounded
    }
  }
  if (count !== 1) settings.machines = count
  if (node.coilTier !== undefined) {
    if (isCoilTier(node.coilTier)) settings.coil = node.coilTier
    else notes.add(`Card ${node.id}: coil "${node.coilTier}" is not one the planner knows and is left at its default.`)
  }
  if (node.energyHatchType !== undefined) settings.energy_hatch_type = node.energyHatchType
  for (const [key, value] of Object.entries(node.machineConfigTiers ?? {})) settings[isModelledOption(key) ? key : `machine:${key}`] = String(value)
  if (node.parallel > 1) notes.add(`Card ${node.id}: its ${node.parallel} parallels are not carried over; the planner works them out from the machine.`)
  const { id, meta } = splitItem(block)
  return { machine: itemKey(id, meta), config: { profile: GT_PROFILE, settings }, inferredBlock }
}

function placesOf(places: Record<string, SharePlace[]> | undefined, known: Set<string>): Map<string, number[][]> {
  const out = new Map<string, number[][]>()
  if (places === undefined) return out
  if (!isRecord(places)) throw new PlanShareError('bad_places', 'places must be an object of node id to a list of spots.')
  const taken = new Map<string, string>()
  for (const [nodeId, spots] of Object.entries(places)) {
    if (!known.has(nodeId)) throw new PlanShareError('bad_places', `places names "${nodeId}", which is not a node of this plan. Its nodes: ${[...known].join(', ')}.`)
    if (!Array.isArray(spots)) throw new PlanShareError('bad_places', `places.${nodeId} must be a list of spots {x,y,z,dim?,facing?}.`)
    if (spots.length > SPOTS_MAX) throw new PlanShareError('bad_places', `places.${nodeId} has ${spots.length} spots; the planner shows one card on at most ${SPOTS_MAX}.`)
    const links: number[][] = []
    for (const spot of spots) {
      if (!isRecord(spot)) throw new PlanShareError('bad_places', `places.${nodeId}: a spot is {x,y,z,dim?,facing?}.`)
      const { x, y, z } = spot, dim = spot.dim ?? 0, facing = spot.facing ?? 0
      for (const [name, value] of [['x', x], ['y', y], ['z', z], ['dim', dim], ['facing', facing]] as const) {
        if (!Number.isInteger(value)) throw new PlanShareError('bad_places', `places.${nodeId}: ${name} must be a whole number.`)
      }
      if ((y as number) < 0 || (y as number) > 255) throw new PlanShareError('bad_places', `places.${nodeId}: y must be 0 to 255.`)
      if ((facing as number) < 0 || (facing as number) > 3) throw new PlanShareError('bad_places', `places.${nodeId}: facing is 0 ${FACINGS[0]}, 1 ${FACINGS[1]}, 2 ${FACINGS[2]} or 3 ${FACINGS[3]}.`)
      const where = `${dim},${x},${y},${z}`
      const other = taken.get(where)
      if (other !== undefined) throw new PlanShareError('bad_places', `places puts both ${other} and ${nodeId} at ${x},${y},${z}; a spot holds one machine.`)
      taken.set(where, nodeId)
      links.push([dim as number, x as number, y as number, z as number, facing as number])
    }
    if (links.length > 0) out.set(nodeId, links)
  }
  return out
}

function drawerRule(project: FactoryProject, storage: FactoryStorage, kind: 'SOURCE' | 'PRODUCT' | 'TRASH' | 'BUFFER'): { rule: string; rate: number } {
  const any = { rule: 'ANY', rate: 0 }
  if (kind === 'TRASH') return any
  if (!(kind === 'BUFFER' ? project.planMode : project.solveMode || project.poolMode || project.planMode)) return any
  const rate = storage.targetPerSecond
  const mode = storage.targetMode ?? (storage.poolTargetMode === 'ignore' ? 'ignore'
    : kind === 'SOURCE' || (rate !== undefined && rate < 0) ? 'exact' : storage.poolTargetMode ?? 'at-least')
  if (mode === 'ignore' || rate === undefined || (rate === 0 && mode === 'at-least')) return any
  return { rule: mode === 'at-most' ? 'AT_MOST' : mode === 'exact' ? 'EXACTLY' : 'AT_LEAST', rate: Math.abs(rate) }
}

/** Which recipe of a card an edge's handle names: `r1:` is the first further recipe of a shared machine. */
function sectionIndex(handle: string | undefined): number {
  const match = /^r(\d+):/.exec(handle ?? '')
  return match ? Number(match[1]) : 0
}

function portIndex(ports: Port[], edge: FactoryEdge): number {
  const kind = edge.resourceKind === 'fluid' ? 'fluid' : 'item'
  return ports.findIndex(port => port.kind === kind && port.ids.has(edge.resourceId))
}

export function encodePlan(graph: unknown): string {
  return gzipSync(Buffer.from(JSON.stringify(graph), 'utf8'), { level: 9 }).toString('base64')
}
export function decodePlan(data: string): unknown {
  return JSON.parse(gunzipSync(Buffer.from(data, 'base64')).toString('utf8'))
}

/** One line a chat link can carry as a plan's name: the planner keeps quotes, backslashes and formatting out of it. */
export function sharedPlanName(name: string): string {
  const clean = name.replace(/[\u0000-\u001f\u007f\u00a7]+/g, ' ').replaceAll('"', '\'').replaceAll('\\', '/').trim()
  return (clean.length === 0 ? 'Shared plan' : clean).slice(0, NAME_MAX)
}

export function sharePlan(planId: string, value: unknown, options: ShareOptions = {}): SharedPlan {
  if (!isRecord(value) || !Array.isArray(value.nodes) || !Array.isArray(value.recipes) || !Array.isArray(value.edges)) {
    throw new PlanShareError('no_project', 'This analysis holds no FactoryProject with recipes, nodes and edges, so there is no plan to share.')
  }
  const project = value as unknown as FactoryProject
  const notes = new Set<string>()
  const recipes = new Map(project.recipes.map(recipe => [recipe.id, recipe]))
  const places = placesOf(options.places, new Set(project.nodes.map(node => node.id)))
  const solving = Boolean(project.solveMode || project.poolMode || project.planMode)
  const left: string[] = []
  const sections = new Map<string, Section[]>()
  const nodes: Json[] = [], groups: Json[] = []
  const subcategories = new Set<string>(), ownPages = new Set<string>()
  let ghosts = 0

  for (const node of project.nodes) {
    const leave = (why: string) => { left.push(`${node.id} (${why})`) }
    if (node.customRate !== undefined) { leave('a custom rate card'); continue }
    const wanted = [{ key: node.id, recipeId: node.recipeId }, ...(node.extraRecipes ?? []).map((extra, index) => ({ key: `${node.id}#r${index + 1}`, recipeId: extra.recipeId }))]
    // What the plan fixes about the count: a pin in a plan that solves counts, the count itself in a built one.
    const pin = solving ? node.solvePin : node.machineCount
    const pinned = pin !== undefined && pin > 0
    const count = pinned ? Math.max(1, Math.min(MACHINES_MAX, solving ? Math.round(pin) : Math.ceil(pin - 1e-9))) : 1
    if (solving && pinned && Math.abs(count - pin) > 1e-6) notes.add(`Card ${node.id}: pinned to ${pin} machines, carried as ${count}.`)
    const shared = wanted.length > 1
    const made: Section[] = []
    let why: string | undefined
    for (const [index, want] of wanted.entries()) {
      const recipe = recipes.get(want.recipeId)
      const snapshot = recipe && snapshotOf(recipe)
      if (!recipe || !snapshot) { why = recipe?.power ? 'a power card' : 'its recipe is not one of the local recipe book'; break }
      if (snapshot.natural !== undefined) { why = recipe.kind === 'bee_produce' ? 'a bee card' : recipe.kind === 'crop_produce' ? 'a crop card' : 'a card the planner reads from the game'; break }
      if (!snapshot.handler.gregtech && snapshot.handler.key !== CRAFTING && snapshot.handler.key !== SMELTING) { why = `a ${snapshot.handler.key} recipe, which only the game can name for the planner`; break }
      const page = snapshot.key !== undefined ? options.gamePage?.(snapshot.key) : undefined
      const order = outputOrder(snapshot, page)
      const recipeId = recipeIdOf(snapshot, page, order)
      if (!recipeId) { why = 'its recipe has a slot with no item the local data can name'; break }
      const own = index === 0 ? count : 1
      const card = cardOf(node, recipe, snapshot, own, notes)
      if (!card) { why = `no block is known for machine ${node.machineHandlerId ?? recipe.machineType}`; break }
      if (card.inferredBlock) notes.add('A single-block machine above its lowest tier: its block is taken from the block numbering, so its ghost may show another tier of the same machine. The voltage on the card is the plan\'s.')
      if (page?.category === undefined) { if (SUBCATEGORY_MAPS.has(snapshot.handler.key)) subcategories.add(want.key) }
      else if (page.category !== null && page.category !== snapshot.handler.key) ownPages.add(want.key)
      if (snapshot.in.some(slot => slot.kind === 'item' && (slot.nbt !== undefined || slot.stackKey !== undefined))) notes.add(`Card ${want.key}: an ingredient carries extra data that is not written, so the card may open empty.`)
      if (snapshot.in.some(slot => slot.kind !== 'item')) notes.add(`Card ${want.key}: a slot that takes any of several items is named by the first one listed.`)
      const id = uuid(planId, `node:${want.key}`)
      const ports = portsOf(recipe, snapshot, order)
      const fixed = !shared && pinned
      const json: Json = {
        id, x: Math.round(node.position?.x ?? 0), y: Math.round(node.position?.y ?? 0), machine: card.machine, recipeId, handlerRecipeIndex: 0,
        machineCount: own,
        ...(fixed ? { machineCountFixed: true } : {}),
        ...(fixed && solving && node.solvePinExact ? { machineCountExact: true } : {}),
        ...(card.config ? { machineConfig: card.config } : {}),
      }
      made.push({ key: want.key, uuid: id, recipe, snapshot, ...ports, ordered: order !== undefined, json })
    }
    if (why !== undefined) { leave(why); continue }
    const spots = places.get(node.id)
    if (spots) {
      // A machine that shares its time between recipes needs what they need together.
      const needed = Math.max(count, Math.ceil(wanted.reduce((sum, want) => sum + (options.machines?.[want.key] ?? 0), 0) - 1e-9))
      if (spots.length > needed) throw new PlanShareError('bad_places', `places.${node.id} has ${spots.length} spots and the plan has ${needed} of that machine. Give at most one spot for each machine.`)
      made[0]!.json.worldLinks = spots
      ghosts += spots.length
    }
    if (shared) {
      groups.push({
        type: 'machine_group', id: uuid(planId, `group:${node.id}`), x: made[0]!.json.x, y: made[0]!.json.y, header: 'Shared machine',
        machineCapacity: pinned ? count : 0, pinned, ...(pinned && solving && node.solvePinExact ? { exact: true } : {}),
        sections: made.map(section => section.uuid), nodeIds: made.map(section => section.uuid),
        width: 300, height: 200, color: 0x7f7f7f7f, collapsed: false, clampNodes: false, coverChildren: false, children: {},
      })
    }
    sections.set(node.id, made)
    for (const section of made) nodes.push(section.json)
  }
  for (const nodeId of places.keys()) if (!sections.has(nodeId)) throw new PlanShareError('bad_places', `places names "${nodeId}", which is left out of the shared plan: ${left.find(entry => entry.startsWith(`${nodeId} (`))}.`)
  if (nodes.length === 0) throw new PlanShareError('nothing_to_share', `No card of this plan can be written for the planner. Left out: ${left.join('; ') || 'the plan has no nodes'}.`)
  if (subcategories.size > 0) notes.add(`Card(s) ${[...subcategories].join(', ')}: GregTech files some recipes of this machine (recycling, molding, tool parts) under a page of their own, which the local data does not record. Such a card opens empty in the planner, with its wires missing; the player then picks the recipe on it.`)
  if (ownPages.size > 0) notes.add(`Card(s) ${[...ownPages].join(', ')}: NEI lists the recipe on a page of its own (recycling, molding, tool parts). A client whose GregTech settings fold that page into the machine's main one may open the card empty; the player then picks the recipe on it.`)
  if (left.length > 0) notes.add(`Left out, with their wires: ${left.join('; ')}.`)

  const storages = new Map((project.storages ?? []).map(storage => [storage.id, storage]))
  const edges: Json[] = []
  const fed = new Map<string, { nodeId: string; portIndex: number }[]>(), drawn = new Map<string, { nodeId: string; portIndex: number }[]>()
  const wiredOutputs = new Set<Section>()
  let dropped = 0
  const end = (id: string, handle: string | undefined) => sections.get(id)?.[sectionIndex(handle)]
  for (const edge of project.edges) {
    const from = end(edge.source, edge.sourceHandle), to = end(edge.target, edge.targetHandle)
    const out = from ? portIndex(from.outputs, edge) : -1, into = to ? portIndex(to.inputs, edge) : -1
    if (from && to) {
      if (out < 0 || into < 0) { dropped++; continue }
      edges.push({ id: uuid(planId, `edge:${edge.id}`), src: from.uuid, dst: to.uuid, srcOut: out, dstIn: into })
      wiredOutputs.add(from)
    } else if (from && storages.has(edge.target)) {
      if (out < 0) { dropped++; continue }
      fed.set(edge.target, [...(fed.get(edge.target) ?? []), { nodeId: from.uuid, portIndex: out }])
      wiredOutputs.add(from)
    } else if (to && storages.has(edge.source)) {
      if (into < 0) { dropped++; continue }
      drawn.set(edge.source, [...(drawn.get(edge.source) ?? []), { nodeId: to.uuid, portIndex: into }])
    } else dropped++
  }
  if (dropped > 0) notes.add(`${dropped} wire(s) are left out: an end is a card that is left out, or names a resource the card's recipe has no port for.`)
  for (const section of wiredOutputs) {
    if (!section.ordered && section.outputs.length > 1) {
      notes.add(`Card ${section.key} (${section.snapshot.handler.key}) has several outputs, and their order in the game is not known here (the game keeps no one order for some recipes, and older local data sorts this page's): a wire or drawer on one of them may sit on another output in the planner. Check that card's outputs there.`)
    }
  }

  const drawers: Json[] = []
  const portOf = (link: { nodeId: string; portIndex: number }, side: 'inputs' | 'outputs') => [...sections.values()].flat().find(section => section.uuid === link.nodeId)![side][link.portIndex]!
  for (const storage of storages.values()) {
    const makers = fed.get(storage.id) ?? [], users = drawn.get(storage.id) ?? []
    if (makers.length === 0 && users.length === 0) continue
    const kind = makers.length > 0 && users.length > 0 ? 'BUFFER' : users.length > 0 ? 'SOURCE' : storage.drainMode === 'trash' ? 'TRASH' : 'PRODUCT'
    const first = makers.length > 0 ? portOf(makers[0]!, 'outputs') : portOf(users[0]!, 'inputs')
    // An older plan's byproduct drawer is a product nobody set a rate on.
    const rule = kind === 'PRODUCT' && storage.drainMode === 'byproduct' ? { rule: 'ANY', rate: 0 } : drawerRule(project, storage, kind)
    drawers.push({
      id: uuid(planId, `drawer:${storage.id}`), x: Math.round(storage.position?.x ?? 0), y: Math.round(storage.position?.y ?? 0),
      kind, ...rule, resourceKey: first.key, label: storage.displayName ?? first.label,
      links: kind === 'SOURCE' ? users : makers, takers: kind === 'BUFFER' ? users : [],
    })
  }

  const name = sharedPlanName(project.name ?? '')
  const graph: PlanGraph = { balanceMode: 'AUTO', zoom: 1, panX: 0, panY: 0, name, nodes, edges, notes: [], groups, drawers }
  return { data: encodePlan(graph), name, cards: nodes.length, drawers: drawers.length, wires: edges.length, ghosts, notes: [...notes], graph }
}
