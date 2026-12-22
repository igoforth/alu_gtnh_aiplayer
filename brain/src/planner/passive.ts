// Bees and crops: a registry record of the export → the native planner's own bee and crop recipe. The arithmetic below
// follows gtnh-factory-flow's dataset normalizer (tools/dataset-pipeline/scripts/normalize-oracle-export.mjs,
// normalizeForestryBees and normalizeCropsNhCrops), so the planner's housings and stat controls apply unchanged.
import type { Recipe as LocalRecipe, RecipeStack } from '../packdata/recipes.ts'
import type { Recipe, RecipeInput, RecipeOutput } from './model.ts'

export const BEES = 'forestry:bees'
export const CROPS = 'cropsnh:crops'
/** GregTech's rule for species whose specialties only come out in a Mega Apiary. */
const MEGA_APIARY_RULE = 'JubilanceMegaApiary'
/** The crop the native planner's stat controls start from: growth and gain 31, watered, fertilized, open sky, liked biome. */
const REFERENCE = { growth: 31, gain: 31, water: 100, fertilizer: 100, sky: 2, biome: 28 }

type PassiveRecipe = Pick<Recipe, 'name' | 'kind' | 'category' | 'machineType' | 'durationTicks' | 'inputs' | 'outputs' | 'metadata'> & { additionalInfo: string[] }
export interface PassiveResult { recipe?: PassiveRecipe; missing: string[] }

const slug = (id: string): string => id.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
const positive = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
const text = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined

export function isPassive(local: LocalRecipe): boolean { return local.handler.key === BEES || local.handler.key === CROPS }

export function passiveRecipe(local: LocalRecipe, output: (stack: RecipeStack, chance: number | undefined) => RecipeOutput): PassiveResult {
  return local.handler.key === BEES ? beeRecipe(local, output) : cropRecipe(local, output)
}

function beeRecipe(local: LocalRecipe, output: (stack: RecipeStack, chance: number | undefined) => RecipeOutput): PassiveResult {
  const extra = local.extra ?? {}
  const uid = local.natural
  const ticks = positive(local.ticks)
  const outputs = [...local.out.map(stack => output(stack, stack.chance)), ...(local.other ?? []).map(stack => ({ ...output(stack, stack.chance), byproduct: true }))]
  if (!uid || !ticks || outputs.length === 0) return { missing: [`The bee record ${uid ?? local.ref} has no ${!uid ? 'species' : !ticks ? 'work cycle' : 'products'}.`] }
  const name = local.label ?? uid
  const lifespan = positive(extra.lifespan)
  return { missing: [], recipe: {
    name: `${name} Produce`, kind: 'bee_produce', category: 'forestry-bee', machineType: 'Bee Produce', durationTicks: ticks,
    inputs: [kept(`factoryflow:bee_species:${slug(uid)}`, `${name} Bee`)], outputs,
    metadata: { speciesUid: uid, speciesName: name, ...(lifespan ? { beeLifespan: lifespan } : {}) },
    additionalInfo: local.other?.length && extra.jubilance === MEGA_APIARY_RULE ? ['Specialty products need a Mega Apiary'] : [],
  } }
}

function cropRecipe(local: LocalRecipe, output: (stack: RecipeStack, chance: number | undefined) => RecipeOutput): PassiveResult {
  const extra = local.extra ?? {}
  const id = local.natural
  const [tier, growthPoints, drop, growthCycleTicks, multiplier] = ['tier', 'growth_duration', 'drop_chance', 'growth_cycle_ticks', 'growth_multiplier'].map(key => positive(extra[key]))
  const drops = local.out.map(stack => ({ stack, weight: Math.round((stack.chance ?? 1) * 10000) })).filter(d => d.weight > 0)
  if (!id || !tier || !growthPoints || !drop || !growthCycleTicks || !multiplier || drops.length === 0) return { missing: [`The crop record ${id ?? local.ref} has no complete growth numbers or drops.`] }
  const dropChance = drop / 10000
  const growthMultiplier = multiplier / 10000
  const perCycle = Math.trunc(growthRate(tier) * growthMultiplier)
  if (perCycle <= 0) return { missing: [`The crop ${id} doesn't grow at the planner's reference stats.`] }
  const rounds = dropChance * 1.03 ** REFERENCE.gain
  const outputs = drops.map(({ stack, weight }) => {
    const share = weight / 10000
    // The share is already in the amount; chance is the planner's display badge and it never multiplies a crop by it.
    return { ...output(stack, share < 1 ? share : undefined), amount: Number((rounds * share * (stack.n + (REFERENCE.gain + 1) / 100)).toFixed(6)) }
  })
  const requirements = text(extra.requirements)?.split('\n').filter(Boolean)
  const biomeTags = text(extra.liked_biomes)?.split(',').filter(Boolean)
  const seedBed = positive(extra.min_seed_bed_tier)
  const name = (local.label ?? id).replace(/ Seeds?$/, '')
  return { missing: [], recipe: {
    name: `Crop Farm: ${name}`, kind: 'crop_produce', category: 'cropsnh-crop', machineType: 'Crop Farm',
    durationTicks: Math.ceil(growthPoints / perCycle) * growthCycleTicks,
    inputs: [kept(`factoryflow:cropsnh_seed:${slug(id)}`, `${name} Seeds`)], outputs,
    metadata: { cropsNh: {
      cropId: id, tier, growthPoints, dropChance, growthCycleTicks, growthMultiplier,
      ...(seedBed ? { minSeedBedTier: seedBed } : {}), ...(extra.machine_only === true ? { machineOnly: true } : {}),
      ...(biomeTags?.length ? { biomeTags } : {}), ...(requirements?.length ? { requirements } : {}),
      drops: outputs.map((entry, index) => ({ id: entry.id, stackSize: drops[index]!.stack.n, weight: drops[index]!.weight })),
    } },
    additionalInfo: requirements ?? [],
  } }
}

/** CropsNH's growth points per cycle: what the crop gets (stats aside) against ten times its tier. */
function growthRate(tier: number): number {
  const score = 5 + Math.floor((REFERENCE.water + 9) / 10) + Math.floor((REFERENCE.fertilizer + 9) / 10) + REFERENCE.sky + REFERENCE.biome
  const surplus = score * 5 - tier * 10
  const base = 6 + REFERENCE.growth
  return surplus >= 0 ? Math.trunc(base * (100 + surplus) / 100) : Math.max(0, Math.trunc(base * (100 + surplus * 4) / 100))
}

function kept(id: string, displayName: string): RecipeInput { return { kind: 'item', id, amount: 1, displayName, consumed: false } }
