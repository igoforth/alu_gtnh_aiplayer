import fs from 'node:fs'
import type { Recipe as LocalRecipe } from '../packdata/recipes.ts'
import { isPassive } from './passive.ts'
import type { FactoryNode, MachineConfigControl, MachineHandler, MachineOption, PlannerIssue, Recipe } from './model.ts'
// Pure upstream functions only. No solver or game-world access occurs in describe.
import * as native from '../../vendor/gtnh-planner/dist/catalog.mjs'

export const CATALOG_VERSION = 'gtnh-factory-flow@e493e36a64d5a226e6110fab8a765ae08c3bf7c5+gtnh-planner-mod@69dd09fe21117d7b8558625dc9556723873942ca'
export const CRAFTING = 'minecraft:crafting'
export const SMELTING = 'minecraft:smelting'
const INDUSTRIAL_FARM = 'crop-industrial-farm'
/** Furnace machines whose time and power on furnace recipes are known. The catalog states none for the others. */
const FURNACES = new Set(['furnace', 'electric-furnace', 'multi-smelter'])
/** MTEMultiFurnace: 4 EU/t and 128 ticks whatever the recipe, as the original planner's machine table states; its catalog leaves it out. */
const MULTI_SMELTER = { minimumTier: 'LV', durationTicks: 128, eut: 4 }
interface Template {
  id: string; label: string; kind: MachineHandler['kind']; primary?: boolean
  minimumTier?: string; maximumTier?: string; availableTiers?: string[]; perfectOverclock?: boolean
  durationMultiplier?: number; eutMultiplier?: number; durationTicks?: number; eut?: number; controls?: string[]; items?: string[]
}
interface AppHandler { id: string; label: string; machineType: string; kind: MachineHandler['kind']; multiblock: boolean; table?: string; items?: string[] }
interface MapEntry { id: string; name: string; handlersOnRecipes: boolean; handlers?: Template[]; app?: AppHandler[]; controls?: string[]; coilFromSpecialValue?: boolean }
interface CompactControl extends Omit<MachineConfigControl, 'tiers'> {
  tiers: Array<Omit<MachineConfigControl['tiers'][number], 'resource'> & { icon?: string; name?: string }>
}
interface CatalogData { tiers: string[]; recipeTiers: [string, number][]; coils: { key: string; heat: number }[]; controls: Record<string, CompactControl>; maps: MapEntry[] }
const data = JSON.parse(fs.readFileSync(new URL('../../vendor/gtnh-planner/mod/handlers.json', import.meta.url), 'utf8')) as CatalogData
const maps = new Map(data.maps.map(map => [map.id, map]))

export function recipeMapFor(handlerKey: string): MapEntry | undefined {
  // Original mod WebCards.entry aliases its current GT++ map ids to the website export.
  return maps.get(handlerKey) ?? (handlerKey === 'gt.recipe.industrialcokeoven' ? maps.get('gtpp.recipe.cokeoven')
    : handlerKey.startsWith('gt.recipe.') ? maps.get(`gtpp.recipe.${handlerKey.slice(10)}`) : undefined)
}
/** The map a local recipe runs on. The export has one crafting category; the original catalog has two maps for it. */
export function recipeMapOf(local: Pick<LocalRecipe, 'handler' | 'width'>): MapEntry | undefined {
  if (local.handler.key === CRAFTING) return maps.get(local.width === undefined ? 'crafting.shapeless' : 'crafting.shaped')
  if (local.handler.key === SMELTING) return maps.get('smelting')
  return recipeMapFor(local.handler.key)
}
export const isHandCrafting = (handlerId: string | undefined): boolean => handlerId === 'shaped-crafting' || handlerId === 'shapeless-crafting'
/** Recipes whose first machine runs without EU: no voltage tier applies until a powered machine is chosen. */
const isUnpowered = (local: LocalRecipe): boolean => local.handler.key === CRAFTING || local.handler.key === SMELTING || isPassive(local)

export function tierIndex(tier: string | undefined): number {
  return data.tiers.indexOf(tier ?? '')
}

// The native reader accepts OpV as the legacy spelling of UXV for overclock settings.
export function overclockTierIndex(tier: string): number {
  return tierIndex(tier === 'OpV' ? 'UXV' : tier)
}
function recipeMinimumTier(eut: number): string { return data.recipeTiers.find(([, voltage]) => Math.abs(eut) <= voltage)?.[0] ?? 'MAX' }
function control(ref: string): MachineConfigControl {
  const c = data.controls[ref]
  if (!c) throw new Error(`Fixed machine catalog references missing control ${ref}`)
  return { ...c, tiers: c.tiers.map(({ icon, name, ...tier }) => ({ ...tier, resource: { kind: 'item', id: icon ?? `factoryflow:machine_config/${c.id}_${tier.key}`, amount: 1, displayName: name ?? tier.label } })) }
}

/** A control as the resolver leaves it, as a setting that can be chosen. */
const settingOf = (c: ReturnType<typeof native.getRecipeMachineConfigTierControls>[number]): MachineConfigControl => ({
  id: c.id, label: c.label, minimumKey: c.minimum.key, defaultKey: c.current.key,
  ...(c.numeric ? { numeric: c.numeric } : {}), tiers: c.tiers,
})
/** The lowest tier a machine comes in that runs the recipe. */
const lowestTier = (handler: MachineHandler, recipe: Recipe): string => handler.availableTiers?.find(t => tierIndex(t) >= tierIndex(recipe.minimumTier)) ?? recipe.minimumTier

/** Compact catalog hydration follows original mod HandlerData.java, not a generic machine multiplier. */
export function machineOptionsFor(local: LocalRecipe, recipe: Recipe): MachineOption[] {
  if (isPassive(local)) return passiveMachineOptions(recipe)
  const map = recipeMapOf(local)
  if (!map) return []
  const minimumTier = isUnpowered(local) ? 'NONE' : recipeMinimumTier(recipe.eut)
  const controls = (map.controls ?? []).map(control)
  if (map.coilFromSpecialValue && (local.special ?? 0) > 0) {
    const coil = data.coils.find(c => c.heat >= local.special!) ?? data.coils.at(-1)
    for (const c of controls) if (c.id === 'heatingCoil' && coil) c.minimumKey = c.defaultKey = coil.key
  }
  recipe.minimumTier = minimumTier
  recipe.machineConfigControls = controls
  recipe.machineHandlers = map.handlersOnRecipes ? (map.handlers ?? []).map((listed): MachineHandler => {
    const template = local.handler.key === SMELTING && listed.id === 'multi-smelter' ? { ...listed, ...MULTI_SMELTER } : listed
    const index = Math.max(tierIndex(template.minimumTier), tierIndex(minimumTier))
    const own = template.controls?.map(control)
    return {
      id: template.id, label: template.label, machineType: template.label, kind: template.kind,
      minimumTier: index >= 0 ? data.tiers[index] : minimumTier,
      ...(template.maximumTier ? { maximumTier: template.maximumTier } : {}),
      ...(template.availableTiers ? { availableTiers: template.availableTiers } : {}),
      ...(template.durationMultiplier !== undefined ? { durationTicks: Math.max(1, Math.round(recipe.durationTicks * template.durationMultiplier)) } : {}),
      ...(template.eutMultiplier !== undefined ? { eut: Math.max(0, Math.round(recipe.eut * template.eutMultiplier * 100) / 100) } : {}),
      ...(template.durationTicks !== undefined ? { durationTicks: Math.max(1, Math.round(template.durationTicks)) } : {}),
      ...(template.eut !== undefined ? { eut: Math.max(0, template.eut) } : {}),
      ...(template.perfectOverclock ? { perfectOverclock: true } : {}),
      ...(own ? { machineConfigControls: [...own, ...controls.filter(c => !own.some(o => o.id === c.id))] } : {}),
    }
  }) : undefined
  const handlers = native.getRecipeMachineHandlers(recipe) as MachineHandler[]
  return handlers.map(handler => {
    const selected = { machineHandlerId: handler.id }
    const effective = native.applyMachineHandlerToRecipe({ ...recipe, machineHandlers: handlers }, selected) as Recipe
    const configs = native.getRecipeMachineConfigTierControls(effective, {})
    const coil = native.getRecipeCoilTierControl(effective, {})
    const resolved = [...configs, ...(coil ? [coil] : [])]
    const app = map.app?.find(app => app.id === handler.id)
    const template = map.handlers?.find(t => t.id === handler.id)
    const missing: string[] = []
    const hasFusionStartup = typeof local.extra?.fusion_threshold === 'number' && Number.isFinite(local.extra.fusion_threshold) && local.extra.fusion_threshold >= 0
    if (map.name === 'Fusion Reactor' && !hasFusionStartup) missing.push('Local export lacks fusionStartupEu (FUSION_THRESHOLD). A foreign startup lookup is not a verified local threshold.')
    if (map.name === 'Bacterial Vat') missing.push(...vatMissing(local, recipe))
    if (local.handler.key === SMELTING && !FURNACES.has(handler.id)) missing.push(`The original catalog states no time and power for ${handler.id} on furnace recipes.`)
    if (!app) missing.push(`No original app profile metadata for handler ${handler.id}.`)
    if (app?.multiblock && !app.table && template?.durationMultiplier === undefined && template?.eutMultiplier === undefined && !template?.perfectOverclock && !template?.controls?.length) missing.push(`Multiblock ${handler.id} has no confirmed machine-table rule or exported processing coefficients.`)
    const originalControls = [...handler.machineConfigControls ?? recipe.machineConfigControls ?? [], ...native.getMachineTableControls(handler.machineType, recipe) as MachineConfigControl[]]
    // The native resolver falls back to a coil when a heat requirement is beyond its ladder. Surface the unmet requirement.
    for (const c of originalControls) {
      if ((c.minimumHeatFromSpecialValue || map.coilFromSpecialValue && c.id === 'heatingCoil') && (local.special ?? 0) > 0 && !c.tiers.some(t => (t.heat ?? data.coils.find(coil => coil.key === t.key)?.heat ?? 0) >= local.special!)) missing.push(`${c.id} has no tier meeting specialValue ${local.special}.`)
      if (c.minimumFromSpecialValue && (local.special ?? 0) > c.tiers.length) missing.push(`${c.id} ladder does not reach specialValue ${local.special}.`)
    }
    if (handler.maximumTier && tierIndex(effective.minimumTier) > tierIndex(handler.maximumTier)) missing.push(`Recipe requires ${effective.minimumTier}, above ${handler.maximumTier} for ${handler.id}.`)
    return {
      handler, items: app?.items ?? template?.items ?? [], supported: missing.length === 0, missing, controls: resolved.map(settingOf),
      defaults: { machineHandlerId: handler.id, overclockTier: lowestTier(handler, effective), parallel: 1,
        ...(handler.kind === 'multiblock' || app?.multiblock ? { energyHatches: 1 } : {}),
        ...(coil ? { coilTier: coil.current.key } : {}),
        ...(configs.length ? { machineConfigTiers: Object.fromEntries(configs.map(c => [c.id, c.current.key])) } : {}),
      },
    }
  })
}

/** Bee housings and crop harvesters: the original planner attaches them, with their controls, to the recipe itself. */
function passiveMachineOptions(recipe: Recipe): MachineOption[] {
  Object.assign(recipe, native.enrichPassiveProductionRecipe(recipe))
  const crop = recipe.metadata?.cropsNh as { machineOnly?: boolean } | undefined
  // Outside an Industrial Farm such a crop drops nothing.
  const handlers = native.getRecipeMachineHandlers(recipe).filter(handler => !crop?.machineOnly || handler.id === INDUSTRIAL_FARM)
  return handlers.map(handler => {
    const effective = native.applyMachineHandlerToRecipe(recipe, { machineHandlerId: handler.id })
    const controls = native.getRecipeMachineConfigTierControls(effective, {})
    return {
      handler, items: [], supported: true, missing: [],
      controls: controls.map(settingOf),
      defaults: { machineHandlerId: handler.id, parallel: 1,
        overclockTier: lowestTier(handler, effective),
        ...(handler.kind === 'multiblock' ? { energyHatches: 1 } : {}),
        ...(controls.length ? { machineConfigTiers: Object.fromEntries(controls.map(c => [c.id, c.current.key])) } : {}),
      },
    }
  })
}

/** The solver counts a crop node in plants and leaves its power out; this says how many machines and how much EU that is. */
function cropMachineNote(recipe: Recipe, node: FactoryNode): string | undefined {
  const crop = native.getCropsNhStats(recipe)
  if (!crop) return undefined
  const setup = native.cropsNhHarvesterFromTiers(node.machineConfigTiers, node.machineHandlerId, crop.minSeedBedTier, crop.subSoil !== undefined)
  let plants = 1
  while (plants < 100_000 && native.cropsNhHarvesterMachineCount(setup, plants + 1) <= 1) plants++
  const power = setup.id === INDUSTRIAL_FARM ? `draws ${native.cropsNhFarmEut(setup)} EU/t however many plants it holds` : `spends ${native.cropsNhManagerEuPerHarvest(setup)} EU on each plant it harvests`
  return `Machine counts of this node are plants, not machines, and the plan's power totals leave this node out. One machine at these settings works up to ${plants} plants and ${power}.`
}

/**
 * What keeps a vat recipe from being planned. The original planner carries its own table of glass and radiation needs,
 * so the plan is right only where that table and the local export agree.
 */
function vatMissing(local: LocalRecipe, recipe: Recipe): string[] {
  const extra = local.extra ?? {}
  if (typeof extra.GLASS !== 'number') return ['Local export lacks this vat recipe\'s glass requirement (GLASS).']
  if (typeof extra.SIEVERT !== 'number') return ['Local export has no radiation requirements (SIEVERT), so a recipe without one may still need radiation. It needs a newer export.']
  const own = { glass: extra.GLASS, sievert: extra.SIEVERT, exact: extra['SIEVERT.exact'] === true }
  const table = native.getVatRequirements(recipe)
  if (!table.known) return ['The original planner has no vat table entry for this recipe; its fallback glass and radiation are guesses.']
  const text = (r: { glass: number; sievert: number; exact: boolean }) => `glass ${r.glass}, ${r.exact ? 'exactly ' : ''}${r.sievert} Sv`
  return text(table) === text(own) ? [] : [`The original planner's vat table (${text(table)}) differs from the local export (${text(own)}).`]
}

/** Resolve physical settings exactly as each native recipe section does; no max-tier or common-default guessing. */
export function resolvedMachineSettings(recipe: Recipe, node: FactoryNode): {
  runTier: string; coilTier: string | undefined; machineConfigTiers: Record<string, string>
} {
  const effective = native.applyMachineHandlerToRecipe(recipe, node)
  return {
    runTier: native.getNodeRunTier(effective, node),
    coilTier: native.getRecipeCoilTierControl(effective, node)?.current.key,
    machineConfigTiers: Object.fromEntries(native.getRecipeMachineConfigTierControls(effective, node).map(control => [control.id, control.current.key])),
  }
}

export const HAND_CRAFTING_RATE = 'The original planner counts hand crafting as one craft per tick, only so that a flow can be computed. It is not a real speed: use the craft counts, not the time or the number of machines.'

export function validateMachineSettings(recipe: Recipe, node: FactoryNode): PlannerIssue[] {
  const issues: PlannerIssue[] = []
  const add = (code: string, message: string) => issues.push({ severity: 'error' as const, code, message, recipeId: recipe.id, nodeId: node.id })
  const binding = recipe.metadata?.localBinding as { snapshot?: Omit<LocalRecipe, 'ref'> } | undefined
  if (!binding?.snapshot) return issues
  const copy = structuredClone(recipe)
  // Only read the fixed catalog to validate the chosen profile; never mutate the supplied graph.
  const options = machineOptionsFor({ ...binding.snapshot, ref: 0 }, copy)
  const selected = node.machineHandlerId ? options.find(o => o.handler.id === node.machineHandlerId) : options[0]
  if (!selected) { add('UNKNOWN_MACHINE_HANDLER', `Machine handler ${node.machineHandlerId} is not in the original map catalog.`); return issues }
  if (!selected.supported) add('MISSING_MACHINE_METADATA', selected.missing.join('; '))
  const tier = overclockTierIndex(node.overclockTier)
  const untiered = node.overclockTier === 'NONE' && (selected.handler.minimumTier ?? recipe.minimumTier) === 'NONE'
  const cropNote = cropMachineNote(recipe, { ...node, machineHandlerId: selected.handler.id })
  if (cropNote) issues.push({ severity: 'warning', code: 'CROP_COUNTS_PLANTS', message: cropNote, recipeId: recipe.id, nodeId: node.id })
  if (isHandCrafting(selected.handler.id)) issues.push({ severity: 'warning', code: 'HAND_CRAFTING_RATE', message: HAND_CRAFTING_RATE, recipeId: recipe.id, nodeId: node.id })
  if (tier < 0 && !untiered || selected.handler.maximumTier && tier > tierIndex(selected.handler.maximumTier) || selected.handler.availableTiers && !selected.handler.availableTiers.some(t => tierIndex(t) === tier)) add('INVALID_MACHINE_TIER', `Tier ${node.overclockTier} is not a registered tier for ${selected.handler.id}.`)
  for (const [id, key] of Object.entries({ ...node.machineConfigTiers, ...(node.coilTier ? { heatingCoil: node.coilTier } : {}) })) {
    const c = selected.controls.find(c => c.id === id)
    if (!c) { add('UNKNOWN_MACHINE_SETTING', `Unknown or hidden setting ${id} for ${selected.handler.id}.`); continue }
    if (c.numeric) {
      const value = Number(key)
      const step = c.numeric.step ?? 1
      if (!Number.isFinite(value) || value < c.numeric.min || c.numeric.max !== undefined && value > c.numeric.max || Math.abs(value / step - Math.round(value / step)) > 1e-7) add('INVALID_MACHINE_SETTING', `${id}=${key} is outside its native numeric range/step.`)
    } else if (!c.tiers.some(t => t.key === key)) add('INVALID_MACHINE_SETTING', `${id}=${key} is not an allowed native key at this recipe's minimum.`)
  }
  if (node.energyHatches !== undefined && (!Number.isInteger(node.energyHatches) || node.energyHatches < 1)) add('INVALID_HATCH_COUNT', 'energyHatches must be a positive integer.')
  return issues
}

/** A machine of the original catalog as a plan's card names it: its blocks, and for a single block its tiers. */
export interface CatalogMachine { id: string; label: string; kind: MachineHandler['kind']; items: string[]; availableTiers?: string[] }
/** The machine a card runs a local recipe on: the named handler, else the map's primary one, else its first. */
export function catalogMachine(local: Pick<LocalRecipe, 'handler' | 'width'>, handlerId: string | undefined): CatalogMachine | undefined {
  const map = recipeMapOf(local)
  // Crafting has no machines of its own in the catalog, only the ones the original planner offers for it.
  const handlers: Array<Template | AppHandler> = map?.handlers?.length ? map.handlers : map?.app ?? []
  const found = handlerId !== undefined ? handlers.find(handler => handler.id === handlerId) : handlers.find(handler => 'primary' in handler && handler.primary) ?? handlers[0]
  return found && { id: found.id, label: found.label, kind: found.kind, items: found.items ?? [], ...('availableTiers' in found && found.availableTiers ? { availableTiers: found.availableTiers } : {}) }
}
export const tierName = (index: number): string | undefined => data.tiers[index]
/** The lowest tier whose voltage covers a recipe's EU/t. */
export const recipeTierIndex = (eut: number): number => tierIndex(recipeMinimumTier(eut))
export const isCoilTier = (key: string): boolean => data.coils.some(coil => coil.key === key)
