// The tool side of the "base methods" (store/methods.ts):
//   - base_methods: look (all, one kind, by text, or what is near a position); set_base_method: record, change or
//     delete an entry. Both lines have them (what the owner
//     teaches in chat, the talk line can record directly).
//   - Whether an entry is right is checked here: whether the method's name is known, whether the recipe makes that
//     thing; the panel's write endpoint uses the same check (buildMethod).
//   - A recipe is recorded as features by which it can be recognized (recipeMark), and matched back to its current
//     number on use (resolveMark).
//   - Which "kind of part" entry a thing belongs to (partMethodFor), whether it counts as "ready-made"
//     (readyMethodFor); whether two recipes "take the same materials" (sameIngredients).
//   - The places it would look anyway include the relevant entry: looking up how to make something
//     (methodNoteForThing), looking at a machine (methodNoteForMachine).
// The tools only state what the entry says and don't judge whether the entry is a good one.

import type { FluidTable, Recipe, RecipeBook, RecipeHandler, RecipeSlot } from '../packdata/index.ts'
import type { ItemTable } from '../packdata/items.ts'
import { ANY_META } from '../packdata/index.ts'
import { isCertain, isProduct } from '../packdata/recipes.ts'
import { gameName } from '../packdata/names.ts'
import { METHOD_NAME_MAX_CHARS, METHOD_TEXT_MAX_CHARS, METHOD_WHY_MAX_CHARS, ORDER_KEY, SETUP_TEXT_MAX_CHARS, distanceTo, locationKey, machineKey, partKey, readyKey, sameKey, setupKey, thingKey } from '../store/methods.ts'
import type { MachineMethod, Method, MethodBy, MethodPos, OrderMethod, PartMethod, ReadyMethod, RecipeMark, ThingMethod } from '../store/methods.ts'
import { serves, thingKeyOfFluid, thingKeyOfSlot } from './material-tree.ts'
import { circuitOf, fluidOptions, fluidLabel, fluidText, isTool, lookAround, mergedSlots, namer, productName, quantity, slotName } from './recipe-book.ts'
import type { Namer } from './recipe-book.ts'
import { N_, _ } from '../i18n/agent.ts'
import { arr, bool, int, obj, pos, str } from './schema.ts'
import { fail } from './types.ts'
import type { Tool, ToolContext } from './types.ts'
import { dateText } from '../time-zone.ts'
import { errorText, trimmedText } from '../util.ts'

/** Access to the base methods: MethodStore satisfies it. */
export interface MethodAccess {
  list(): Method[]
  get(key: string): Method | undefined
  set(entry: Method): void
  remove(key: string): boolean
  thingFor(thing: string): ThingMethod | undefined
  order(): OrderMethod | undefined
  machineAt(p: MethodPos): MachineMethod | undefined
}

/**
 * Each of these prefixes is a kind of part of its own: plateDouble isn't a kind of plate (the entry "how plates are
 * made" doesn't cover double plates).
 */
const OWN_PREFIXES = ['ingotHot', 'plateDouble', 'plateDense', 'plateTriple', 'plateQuadruple', 'plateQuintuple', 'dustSmall', 'dustTiny', 'dustImpure', 'dustPure', 'stickLong', 'gearGtSmall', 'springSmall', 'wireFine', 'gemFlawless', 'gemExquisite', 'gemFlawed', 'gemChipped']
const ORDER_MAX = 40

const formatPos = (p: MethodPos): string => `(${p.x},${p.y},${p.z})`
/** Who decided it, when, and why: follows every entry. */
export const methodSource = (m: Method): string => `${m.by === 'owner' ? 'your owner' : 'you'}, ${dateText(m.at)}${m.why ? `: ${m.why}` : ''}`

// ── Names of methods ──

/**
 * Which pages a method's name refers to: those whose internal name or page name is exactly it (all pages of that name
 * count, and "Shaped Crafting" has several).
 * Without an exact match, see which names contain it: when only one name does, that is it; when several do it is
 * ambiguous, and the candidates are listed.
 */
export function waysNamed(book: RecipeBook, text: string): { name: string; handlers: RecipeHandler[] } | { error: string } {
  const wanted = text.trim().toLowerCase()
  if (wanted.length === 0) return { error: 'a way needs a name' }
  const exact = book.handlers.filter((h) => h.key.toLowerCase() === wanted || h.name.toLowerCase() === wanted)
  const found = exact.length > 0 ? exact : book.handlers.filter((h) => h.key.toLowerCase().includes(wanted) || h.name.toLowerCase().includes(wanted))
  if (found.length === 0) return { error: _('no way of making is named "{{name}}": use a name as find_recipes lists the ways (e.g. "Bending Machine", "Shaped Crafting")', { name: text.trim() }) }
  const names = [...new Set(found.map((h) => h.name))]
  if (names.length > 1) return { error: `"${text.trim()}" fits several ways: ${names.slice(0, 12).join(', ')}${names.length > 12 ? ', …' : ''}. Give the one you mean by its full name` }
  return { name: names[0]!, handlers: book.handlers.filter((h) => h.name === names[0]) }
}

/**
 * Which pages the method name stored in an entry refers to now (page names are stored; a page's internal name is
 * accepted too).
 */
export function handlersOf(book: RecipeBook | undefined, way: string): RecipeHandler[] {
  const wanted = way.toLowerCase()
  return (book?.handlers ?? []).filter((h) => h.name.toLowerCase() === wanted || h.key.toLowerCase() === wanted)
}

// ── The features of a recipe ──

/**
 * How a recipe slot is written in the features: a programmed circuit by its circuit number, anything else as "which
 * thing".
 */
const slotMark = (s: RecipeSlot, items: ItemTable | undefined): string => (circuitOf(s) !== undefined ? `circuit:${circuitOf(s)}` : thingKeyOfSlot(s, items))
const sorted = (pairs: [string, number][]): [string, number][] => [...pairs].sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1])

/** A recipe as one line for people to read: ingredients → products (without the number, which changes). */
export function recipeText(recipe: Recipe, nm: Namer): string {
  const slots = mergedSlots(recipe.in)
  const ins = [
    ...slots.filter((s) => s.n > 0 && !isTool(s)).map((s) => `${quantity(s.n)}× ${slotName(s, nm, false)}`),
    ...recipe.fin.map((f) => fluidText(f, nm)),
    ...slots.filter((s) => circuitOf(s) !== undefined).map((s) => `circuit ${circuitOf(s)}`),
    ...slots.filter((s) => circuitOf(s) === undefined && (s.n === 0 || isTool(s))).map((s) => `${slotName(s, nm, false)} (not used up)`),
  ]
  const outs = [...recipe.out.map((o) => `${quantity(o.n)}× ${productName(o, nm)}${o.chance !== undefined ? ` (${quantity(o.chance * 100)}%)` : ''}`), ...recipe.fout.map((f) => fluidText(f, nm))]
  return `${ins.join(' + ') || 'nothing'} → ${outs.join(' + ') || 'nothing'}`
}

/**
 * Records a recipe as features by which it can be recognized: method + ingredients + products + fluids (the circuit
 * number is among the ingredients).
 */
export function recipeMark(recipe: Recipe, items: ItemTable | undefined, fluids?: FluidTable): RecipeMark {
  return {
    ref: recipe.ref,
    way: recipe.handler.key,
    wayName: recipe.handler.name,
    in: sorted(mergedSlots(recipe.in).map((s) => [slotMark(s, items), s.n])),
    out: sorted(recipe.out.filter(isCertain).map((o) => [`${o.id}/${o.meta}`, o.n])),
    fin: sorted(recipe.fin.map((f) => [f.f, f.mb])),
    fout: sorted(recipe.fout.map((f) => [f.f, f.mb])),
    text: recipeText(recipe, namer(items, fluids)),
  }
}

const markKey = (m: RecipeMark): string => JSON.stringify([m.way, m.in, m.out, m.fin, m.fout])

/** The features say what it makes: the recipes that make those products are the candidates. */
function candidatesOf(mark: RecipeMark, book: RecipeBook): number[] {
  const refs = new Set<number>()
  for (const [key] of mark.out) {
    const cut = key.lastIndexOf('/')
    for (const ref of book.makesOf(key.slice(0, cut), Number(key.slice(cut + 1)))) refs.add(ref)
  }
  for (const [fluid] of mark.fout) for (const ref of book.makesFluid(fluid)) refs.add(ref)
  return [...refs]
}

/**
 * Which recipe the recorded one is now: first see whether the original number is still it; if not (the recipe book
 * was exported again), look among the recipes that make the same products
 * for one with the same features. undefined when there is none: the entry is no longer valid.
 */
export function resolveMark(mark: RecipeMark, book: RecipeBook | undefined, items: ItemTable | undefined, candidates: () => readonly number[] = () => (book ? candidatesOf(mark, book) : [])): Recipe | undefined {
  if (!book) return undefined
  const wanted = markKey(mark)
  const same = (recipe: Recipe | undefined): recipe is Recipe => recipe !== undefined && markKey(recipeMark(recipe, items)) === wanted
  const direct = book.get(mark.ref)
  if (same(direct)) return direct
  for (const ref of candidates()) {
    if (book.handlerOfRecipe(ref)?.key !== mark.way) continue
    const recipe = book.get(ref)
    if (same(recipe)) return recipe
  }
  return undefined
}

// ── Which "kind of part" entry a thing belongs to ──

/**
 * ores: the ore dictionary names the thing is registered under. Returns the entry that covers it (one limited to a
 * material first, then the longer prefix) and its material half (Steel).
 * An entry for "plate" doesn't cover parts that are kinds of their own, such as double plates and tiny dusts
 * (OWN_PREFIXES).
 */
/**
 * Whether this prefix covers this ore dictionary name: ore is the prefix plus a material (an uppercase letter or a
 * digit follows) and isn't a part that is a kind of its own (plate doesn't cover plateDoubleSteel).
 */
export function prefixCovers(prefix: string, ore: string): boolean {
  if (!ore.startsWith(prefix) || !/[A-Z0-9]/.test(ore.charAt(prefix.length))) return false
  const own = OWN_PREFIXES.find((p) => ore.startsWith(p) && /[A-Z0-9]/.test(ore.charAt(p.length)))
  return own === undefined || own.length <= prefix.length
}

export function partMethodFor(methods: readonly Method[], ores: readonly string[]): { entry: PartMethod; ore: string; material: string } | undefined {
  let best: { entry: PartMethod; ore: string; material: string } | undefined
  for (const entry of methods) {
    if (entry.kind !== 'part') continue
    for (const ore of ores) {
      if (!prefixCovers(entry.prefix, ore)) continue
      const material = ore.slice(entry.prefix.length)
      if (entry.material !== undefined && entry.material !== material) continue
      const better = !best || Number(entry.material !== undefined) > Number(best.entry.material !== undefined) || (Number(entry.material !== undefined) === Number(best.entry.material !== undefined) && entry.prefix.length > best.entry.prefix.length)
      if (better) best = { entry, ore, material }
    }
  }
  return best
}

/**
 * Whether this thing is "ready-made": the entry that matches (a specific item → an ore dictionary name → an ore
 * dictionary prefix; the first match counts).
 */
export function readyMethodFor(methods: readonly Method[], thing: { key: string; members: readonly { id: string; meta: number }[] }, items: ItemTable | undefined): ReadyMethod | undefined {
  const ready = methods.filter((m): m is ReadyMethod => m.kind === 'ready')
  if (ready.length === 0) return undefined
  const ores = oresOfThing(thing, items)
  return (
    ready.find((m) => m.match === 'item' && thing.members.some((x) => x.id === m.text && (m.meta === undefined || m.meta === x.meta))) ??
    ready.find((m) => m.match === 'ore' && ores.includes(m.text)) ??
    ready.find((m) => m.match === 'prefix' && ores.some((ore) => prefixCovers(m.text, ore)))
  )
}

/** Which items an ingredient slot accepts (the ones written in the recipe). */
const slotItems = (s: RecipeSlot): { id: string; meta: number }[] => (s.kind === 'item' ? [{ id: s.id, meta: s.meta }] : s.any.map(([id, meta]) => ({ id, meta })))
const asItem = (x: { id: string; meta: number }): { id: string; meta: number } => ({ id: x.id, meta: x.meta === ANY_META ? 0 : x.meta })

/**
 * Whether two recipes take the same materials: the consumed items match slot by slot (the same amount, accepting the
 * same thing: a steel ingot and "any ingotSteel" count as the same),
 * the fluids are the same amount, and as much of this thing is made. Tools, programmed circuits and molds that aren't
 * consumed don't count as materials.
 */
export function sameIngredients(a: Recipe, b: Recipe, yieldA: number, yieldB: number, items: ItemTable | undefined): boolean {
  if (yieldA !== yieldB) return false
  const fluids = (r: Recipe): string => JSON.stringify(r.fin.map((f) => fluidOptions(f).map((c) => [c.f, c.mb])).sort())
  if (fluids(a) !== fluids(b)) return false
  const consumed = (r: Recipe): RecipeSlot[] => mergedSlots(r.in).filter((s) => s.n > 0 && !isTool(s) && circuitOf(s) === undefined)
  const left = consumed(a)
  const right = consumed(b)
  if (left.length !== right.length) return false
  const overlaps = (x: RecipeSlot, y: RecipeSlot): boolean => slotItems(y).some((m) => serves(x, asItem(m), items)) || slotItems(x).some((m) => serves(y, asItem(m), items))
  const free = [...right]
  for (const s of left) {
    const at = free.findIndex((t) => t.n === s.n && overlaps(s, t))
    if (at === -1) return false
    free.splice(at, 1)
  }
  return true
}

/**
 * The ore dictionary names a thing is registered under (when its key is an ore dictionary name, that one; otherwise
 * look in the item table).
 */
export function oresOfThing(thing: { key: string; members: readonly { id: string; meta: number }[] }, items: ItemTable | undefined): string[] {
  if (thing.key.startsWith('ore:')) return [thing.key.slice(4)]
  const first = thing.members[0]
  return first && !thing.key.startsWith('any:') ? [...(items?.get(first.id, first.meta)?.ores ?? [])] : []
}

/**
 * Whether "from which stock" matches: whether any ingredient this recipe consumes is registered under from + the same
 * material.
 */
export function comesFrom(recipe: Recipe, from: string, material: string, items: ItemTable | undefined): boolean {
  const fits = (ore: string): boolean => ore.startsWith(from) && ore.length > from.length && (ore.slice(from.length) === material || material.endsWith(ore.slice(from.length)))
  return recipe.in.some((s) => {
    if (s.n === 0 || isTool(s)) return false
    if (s.kind === 'ore') return fits(s.ore)
    const listed: readonly [string, number][] = s.kind === 'item' ? [[s.id, s.meta]] : s.any
    return listed.some(([id, meta]) => (items?.get(id, meta)?.ores ?? []).some(fits))
  })
}

// ── Whether an entry still matches ──

/**
 * Whether an entry still matches the current recipe book and item table (the panel uses it to tell whether it is
 * still valid):
 * recipeNow is the current number of a specific thing's recipe (null when it can't be found); stale means what the
 * entry talks about can't be found now:
 * the recipe can't be matched back, the method's name (in part, same or order) is no longer in the recipe book, or
 * the ready-made item or ore dictionary name is no longer in the item table. Without a recipe book nothing is judged
 * (neither is given).
 */
export function methodState(m: Method, env: { book?: RecipeBook | undefined; items?: ItemTable | undefined }): { recipeNow?: number | null; stale?: boolean } {
  const book = env.book
  if (!book) return {}
  const gone = (way: string): boolean => handlersOf(book, way).length === 0
  if (m.kind === 'thing') {
    const now = resolveMark(m.recipe, book, env.items)
    return { recipeNow: now?.ref ?? null, stale: now === undefined }
  }
  if (m.kind === 'part') return { stale: gone(m.way) }
  if (m.kind === 'same') return { stale: gone(m.use) || gone(m.over) }
  if (m.kind === 'order') return { stale: m.ways.some(gone) }
  if (m.kind === 'ready') {
    const items = env.items
    if (!items) return { stale: false }
    if (m.match === 'item') return { stale: items.get(m.text, m.meta ?? 0) === undefined }
    return { stale: m.match === 'ore' ? items.withOre(m.text).length === 0 : !items.hasOrePrefix(m.text) }
  }
  return { stale: false }
}

// ── An entry as a line for the model ──

/** What "ready-made" covers: ingot parts / ingotSteel / Steel Ingot [id/meta]. */
export const readyWhat = (m: ReadyMethod): string => (m.match === 'prefix' ? `${m.text} parts` : m.match === 'ore' ? m.text : `${m.name ?? m.text} [${m.meta !== undefined ? `${m.text}/${m.meta}` : `${m.text}, any meta`}]`)

export function methodLine(m: Method, env: { book?: RecipeBook | undefined; items?: ItemTable | undefined } = {}): string {
  const tail = ` — ${methodSource(m)} [key ${m.key}]`
  // The method's name, the item or the ore dictionary name can't be found now: say so truthfully
  const gone = m.kind !== 'thing' && m.kind !== 'machine' && m.kind !== 'location' && m.kind !== 'setup' && methodState(m, env).stale === true ? ` [NOT FOUND ANY MORE in this ${m.kind === 'ready' ? 'item table' : 'recipe book'}]` : ''
  if (m.kind === 'part') return `${m.prefix}${m.material ? ` of ${m.material}` : ''} ← ${m.way}${m.from ? `, from ${m.from}` : ''}${gone}${tail}`
  if (m.kind === 'order') return `${m.ways.join(' > ')}${gone}${tail}`
  if (m.kind === 'ready') return `${readyWhat(m)}: taken ready-made, not made${gone}${tail}`
  if (m.kind === 'same') return `same ingredients: ${m.use} over ${m.over}${m.noTools ? ` (only when the ${m.use} recipe needs no tools)` : ''}${gone}${tail}`
  if (m.kind === 'machine') {
    const parts = [m.does, ...(m.feed ? [`feed: ${formatPos(m.feed)}`] : []), ...(m.collect ? [`collect: ${formatPos(m.collect)}`] : []), ...(m.keep ? [`do not touch: ${m.keep}`] : [])]
    return `${m.name ?? 'machine'} at ${formatPos(m)}: ${parts.join('; ')}${tail}`
  }
  if (m.kind === 'location') return `${m.name} at ${formatPos(m)}${m.to ? ` to ${formatPos(m.to)}` : ''}, dimension ${m.dim}${m.what ? `: ${m.what}` : ''}${tail}`
  if (m.kind === 'setup') return `${m.name}: ${m.text.replace(/\s*\n\s*/g, ' / ')}${tail}`
  // Recipe: match it back to its current number; say so truthfully when that fails
  const book = env.book
  const now = book ? resolveMark(m.recipe, book, env.items) : undefined
  const recipe = !book
    ? `${m.recipe.wayName}: ${m.recipe.text} (recipe #${m.recipe.ref} when it was recorded)`
    : now
      ? `#${now.ref} ${m.recipe.wayName}: ${m.recipe.text}`
      : `NO LONGER IN THE RECIPE BOOK — it was ${m.recipe.wayName}: ${m.recipe.text}`
  return `${m.name} ← ${recipe}${tail}`
}

// ── Writing an entry ──

export interface MethodInput {
  ready?: string
  use?: string
  over?: string
  noTools?: boolean
  part?: string
  material?: string
  way?: string
  from?: string
  id?: string
  meta?: number
  fluid?: string
  recipe?: number
  order?: string[]
  machine?: MethodPos
  does?: string
  feed?: MethodPos
  collect?: MethodPos
  keep?: string
  location?: string
  at?: MethodPos
  to?: MethodPos
  dim?: number
  what?: string
  setup?: string
  text?: string
  why?: string
  by?: MethodBy
}

export interface MethodEnv {
  book?: RecipeBook | undefined
  items?: ItemTable | undefined
  fluids?: FluidTable | undefined
  now: number
  /** What this machine is called (when it can be found). */
  machineName?: string
  /** The dimension the bot is in (when it can be found): a location given without one is taken to be there. */
  dim?: number
}

const isPos = (v: unknown): v is MethodPos => typeof v === 'object' && v !== null && ['x', 'y', 'z'].every((k) => Number.isInteger((v as Record<string, unknown>)[k]))
const PREFIX_RE = /^[a-z][A-Za-z0-9]{1,30}$/

/**
 * Builds an entry from what is given and checks it along the way: whether the method's name is known, whether the
 * recipe makes that thing.
 * Which kind it is shows from what comes with it: part (a kind of part), id / fluid + recipe (a specific thing),
 * order (the overall order), machine (a machine).
 */
export function buildMethod(input: MethodInput, env: MethodEnv): { entry: Method } | { error: string } {
  const kinds = [input.part !== undefined, input.ready !== undefined, input.use !== undefined || input.over !== undefined, input.id !== undefined || input.fluid !== undefined, input.order !== undefined, input.machine !== undefined, input.location !== undefined, input.setup !== undefined].filter(Boolean).length
  if (kinds !== 1) return { error: 'Give exactly one of: "part" (a kind of part and the way that makes it), "ready" (what is taken ready-made), "use" with "over" (which of two ways, when they take the same ingredients), "id" or "fluid" with "recipe" (one particular thing), "order" (ways, the first to use first), "machine" (what a machine is for), "location" (a named spot of this world), "setup" (how a part of the base is arranged and run).' }
  if (input.by !== 'owner' && input.by !== 'self') return { error: 'Say who decided it: by "owner" (your owner said so) or "self" (you decided).' }
  const common = { by: input.by, at: env.now, why: trimmedText(input.why, METHOD_WHY_MAX_CHARS) }
  const book = env.book

  if (input.part !== undefined) {
    const prefix = input.part.trim()
    if (!PREFIX_RE.test(prefix)) return { error: `"${prefix}" is not an ore-dictionary prefix: it is the part of an ore name before the material, such as "plate" in plateSteel, "stick", "screw", "wireGt01" (find_item shows an item's ore names).` }
    if (!book) return { error: 'There is no recipe book on this brain, so a way of making cannot be checked.' }
    if (input.way === undefined) return { error: 'A kind of part needs "way": the way that makes it, named as find_recipes lists the ways.' }
    const way = waysNamed(book, input.way)
    if ('error' in way) return way
    const material = trimmedText(input.material, 60)
    const from = trimmedText(input.from, 40)
    if (from.length > 0 && !PREFIX_RE.test(from)) return { error: `"from" is an ore-dictionary prefix too (the form it is made from, e.g. "ingot"), not "${from}".` }
    if (material.length > 0 && env.items && env.items.withOre(`${prefix}${material}`).length === 0) return { error: `No item is registered under the ore name ${prefix}${material}: "material" is the rest of the ore name after the prefix, e.g. "Steel" in plateSteel.` }
    return { entry: { ...common, kind: 'part', key: partKey(prefix, material || undefined), prefix, way: way.name, ...(material ? { material } : {}), ...(from ? { from } : {}) } }
  }

  if (input.ready !== undefined) {
    const wanted = input.ready.trim()
    // An item: mod:name or mod:name/meta
    if (wanted.includes(':')) {
      const cut = wanted.lastIndexOf('/')
      const meta = cut > 0 && /^\d+$/.test(wanted.slice(cut + 1)) ? Number(wanted.slice(cut + 1)) : undefined
      const id = meta !== undefined ? wanted.slice(0, cut) : wanted
      const item = env.items?.get(id, meta ?? 0)
      if (env.items && !item) return { error: `No item ${meta !== undefined ? `${id}/${meta}` : id} is known: give an item id as find_item shows it, or an ore-dictionary prefix such as "ingot".` }
      return { entry: { ...common, kind: 'ready', key: readyKey(id, meta), match: 'item', text: id, ...(meta !== undefined ? { meta } : {}), ...(item ? { name: gameName(item) } : {}) } }
    }
    if (!PREFIX_RE.test(wanted)) return { error: `"${wanted}" is neither an ore-dictionary prefix ("ingot", "dust", "gem"), an ore name ("ingotSteel"), nor an item id ("mod:name" or "mod:name/meta").` }
    // When it is exactly an ore dictionary name, it is that one; otherwise it is a prefix, and there really have to
    // be ore dictionary names that start with it
    if (env.items && env.items.withOre(wanted).length > 0) return { entry: { ...common, kind: 'ready', key: readyKey(wanted), match: 'ore', text: wanted } }
    if (env.items && !env.items.hasOrePrefix(wanted)) return { error: `No ore name starts with "${wanted}": a prefix is the part of an ore name before the material, such as "ingot" in ingotSteel (find_item shows an item's ore names).` }
    return { entry: { ...common, kind: 'ready', key: readyKey(wanted), match: 'prefix', text: wanted } }
  }

  if (input.use !== undefined || input.over !== undefined) {
    if (!book) return { error: 'There is no recipe book on this brain, so ways of making cannot be checked.' }
    if (input.use === undefined || input.over === undefined) return { error: '"use" and "over" go together: the way to use, and the way not to use, when both make a thing from the same ingredients.' }
    const use = waysNamed(book, input.use)
    if ('error' in use) return use
    const over = waysNamed(book, input.over)
    if ('error' in over) return over
    if (use.name === over.name) return { error: `"use" and "over" are the same way (${use.name}).` }
    return { entry: { ...common, kind: 'same', key: sameKey(use.name, over.name), use: use.name, over: over.name, ...(input.noTools === true ? { noTools: true as const } : {}) } }
  }

  if (input.order !== undefined) {
    if (!book) return { error: 'There is no recipe book on this brain, so ways of making cannot be checked.' }
    if (!Array.isArray(input.order) || input.order.length === 0) return { error: '"order" lists the ways, the one to use first in front.' }
    const ways: string[] = []
    for (const name of input.order.slice(0, ORDER_MAX)) {
      const way = waysNamed(book, String(name))
      if ('error' in way) return way
      if (!ways.includes(way.name)) ways.push(way.name)
    }
    return { entry: { ...common, kind: 'order', key: ORDER_KEY, ways } }
  }

  if (input.machine !== undefined) {
    if (!isPos(input.machine)) return { error: '"machine" is the position of the machine: {x, y, z}.' }
    const does = trimmedText(input.does, METHOD_TEXT_MAX_CHARS)
    if (does.length === 0) return { error: 'A machine needs "does": what it is for, in a sentence.' }
    for (const key of ['feed', 'collect'] as const) if (input[key] !== undefined && !isPos(input[key])) return { error: `"${key}" is the position of a container: {x, y, z}.` }
    const at = { x: input.machine.x, y: input.machine.y, z: input.machine.z }
    const keep = trimmedText(input.keep, METHOD_TEXT_MAX_CHARS)
    return {
      entry: {
        ...common,
        kind: 'machine',
        key: machineKey(at),
        ...at,
        does,
        ...(env.machineName ? { name: env.machineName } : {}),
        ...(input.feed ? { feed: { x: input.feed.x, y: input.feed.y, z: input.feed.z } } : {}),
        ...(input.collect ? { collect: { x: input.collect.x, y: input.collect.y, z: input.collect.z } } : {}),
        ...(keep ? { keep } : {}),
      },
    }
  }

  if (input.location !== undefined) {
    const name = trimmedText(input.location, METHOD_NAME_MAX_CHARS + 1).replace(/\s+/g, ' ')
    if (name.length === 0 || name.length > METHOD_NAME_MAX_CHARS) return { error: `"location" is the name of the spot, at most ${METHOD_NAME_MAX_CHARS} characters.` }
    if (!isPos(input.at)) return { error: 'A location needs "at": its position {x, y, z}; for an area, one corner in "at" and the opposite one in "to".' }
    if (input.to !== undefined && !isPos(input.to)) return { error: '"to" is the opposite corner of an area: {x, y, z}.' }
    const dim = input.dim ?? env.dim
    if (dim === undefined || !Number.isInteger(dim)) return { error: 'Which dimension you are in cannot be found right now: give "dim" with the location.' }
    const what = (input.what ?? '').trim()
    if (what.length === 0) return { error: 'A location needs "what": one line on what is there or what it is for.' }
    if (what.length > METHOD_TEXT_MAX_CHARS) return { error: `"what" is one line, at most ${METHOD_TEXT_MAX_CHARS} characters (this is ${what.length}). How the place is arranged and run goes into a setup.` }
    return {
      entry: {
        ...common,
        kind: 'location',
        key: locationKey(name),
        name,
        x: input.at.x,
        y: input.at.y,
        z: input.at.z,
        dim,
        ...(input.to ? { to: { x: input.to.x, y: input.to.y, z: input.to.z } } : {}),
        what: what.replace(/\s*\n\s*/g, ' '),
      },
    }
  }

  if (input.setup !== undefined) {
    const name = trimmedText(input.setup, METHOD_NAME_MAX_CHARS + 1).replace(/\s+/g, ' ')
    if (name.length === 0 || name.length > METHOD_NAME_MAX_CHARS) return { error: `"setup" is the name of the setup, at most ${METHOD_NAME_MAX_CHARS} characters.` }
    const text = (input.text ?? '').trim()
    if (text.length === 0) return { error: 'A setup needs "text": how this part of the base is arranged and run.' }
    if (text.length > SETUP_TEXT_MAX_CHARS) return { error: `"text" is at most ${SETUP_TEXT_MAX_CHARS} characters (this is ${text.length}). Record the places as locations and name them here, or split it into two setups.` }
    return { entry: { ...common, kind: 'setup', key: setupKey(name), name, text } }
  }

  // A specific thing → a recipe
  if (input.id !== undefined && input.fluid !== undefined) return { error: 'Give "id" (an item) or "fluid", not both.' }
  if (!book) return { error: 'There is no recipe book on this brain, so a recipe cannot be recorded.' }
  if (input.recipe === undefined) return { error: 'A particular thing needs "recipe": the # number of the recipe that makes it (from find_recipes).' }
  const recipe = book.get(input.recipe)
  if (!recipe) return { error: `There is no recipe #${input.recipe}. Take the number from find_recipes (numbers change when the recipe book is re-exported).` }
  const nm = namer(env.items, env.fluids)
  if (input.fluid !== undefined) {
    const wanted = input.fluid.trim()
    const found = env.fluids?.get(wanted) ? [env.fluids.get(wanted)!] : (env.fluids?.search(wanted).exact ?? [])
    if (found.length !== 1) return { error: found.length === 0 ? `No fluid is named "${wanted}": give its internal name (find_item shows it in brackets).` : `${found.length} fluids are named "${wanted}": ${found.map(fluidLabel).join(', ')}. Give the internal name in the brackets.` }
    const fluid = found[0]!
    if (!recipe.fout.some((f) => f.f === fluid.fluid)) return { error: `Recipe #${recipe.ref} (${recipe.handler.name}) does not give ${fluidLabel(fluid)}: it is ${recipeText(recipe, nm)}.` }
    return { entry: { ...common, kind: 'thing', key: thingKey(thingKeyOfFluid(fluid.fluid)), thing: thingKeyOfFluid(fluid.fluid), name: gameName(fluid), recipe: recipeMark(recipe, env.items, env.fluids) } }
  }
  const id = (input.id ?? '').trim()
  const meta = input.meta ?? 0
  const thing = thingKeyOfSlot({ kind: 'item', id, meta, n: 1 }, env.items)
  // Makes it: it is among the products, or one registered under the same material part's ore dictionary name is
  const makes = recipe.out.some((o) => isCertain(o) && (isProduct(o, id, meta) || thingKeyOfSlot({ kind: 'item', id: o.id, meta: o.meta, n: 1 }, env.items) === thing))
  if (!makes) return { error: `Recipe #${recipe.ref} (${recipe.handler.name}) does not make ${nm.label(id, meta)}: it is ${recipeText(recipe, nm)}.` }
  return { entry: { ...common, kind: 'thing', key: thingKey(thing), thing, name: nm.name(id, meta), recipe: recipeMark(recipe, env.items, env.fluids) } }
}

// ── The entry included elsewhere ──

/**
 * When looking up how to make something: whether the base methods settle it (for this thing, or for the kind of part
 * it is).
 */
export function methodNoteForThing(methods: MethodAccess | undefined, env: { book?: RecipeBook | undefined; items?: ItemTable | undefined }, thing: { key: string; members: readonly { id: string; meta: number }[] }): string | undefined {
  if (!methods) return undefined
  const lines: string[] = []
  const own = methods.thingFor(thing.key)
  if (own) {
    const now = resolveMark(own.recipe, env.book, env.items)
    lines.push(
      now
        ? `The base's methods have a recipe for this thing: #${now.ref} (${own.recipe.wayName}) — ${methodSource(own)}.`
        : `The base's methods have a recipe for this thing, but it is no longer in the recipe book (it was ${own.recipe.wayName}: ${own.recipe.text}) — ${methodSource(own)}. [key ${own.key}]`,
    )
  }
  const ready = readyMethodFor(methods.list(), thing, env.items)
  if (ready) lines.push(`The base's methods take ${readyWhat(ready)} ready-made (total_materials does not make them) — ${methodSource(ready)}.`)
  const part = partMethodFor(methods.list(), oresOfThing(thing, env.items))
  if (part) lines.push(`The base's methods for ${part.entry.prefix} parts${part.entry.material ? ` of ${part.entry.material}` : ''}: ${part.entry.way}${part.entry.from ? `, from ${part.entry.from}` : ''} — ${methodSource(part.entry)}.${own ? ' (The recipe recorded for this thing itself comes first.)' : ''}`)
  return lines.length > 0 ? lines.join('\n') : undefined
}

/** When looking at a machine: whether the base methods record what it is for. */
export function methodNoteForMachine(methods: MethodAccess | undefined, at: MethodPos): string | undefined {
  const m = methods?.machineAt(at)
  if (!m) return undefined
  const parts = [m.does, ...(m.feed ? [`feed: ${formatPos(m.feed)}`] : []), ...(m.collect ? [`collect: ${formatPos(m.collect)}`] : []), ...(m.keep ? [`do not touch: ${m.keep}`] : [])]
  return `in the base's methods: ${parts.join('; ')} — ${methodSource(m)}`
}

// ── Tools ──

const NO_STORE = "The base's methods are not available on this brain."
const KINDS: Method['kind'][] = ['part', 'ready', 'same', 'order', 'thing', 'machine', 'location', 'setup']
/** How far around a position "near" looks when no distance is given, and the farthest it may be asked to. */
const NEAR_DEFAULT = 64
const NEAR_MAX = 100_000
const KIND_HEAD: Record<Method['kind'], string> = {
  part: 'Kinds of parts (ore-dictionary prefix ← the way that makes it)',
  ready: 'Taken ready-made (not made)',
  same: 'Which way, when two take the same ingredients',
  order: 'Order of ways when nothing more specific applies',
  thing: 'Particular things (thing ← its recipe)',
  machine: 'Machines (what each is for)',
  location: 'Locations (named spots in this world)',
  setup: 'Setups (how a part of the base is arranged and run)',
}

export const baseMethods: Tool = {
  name: 'base_methods',
  description:
    'Look up the base\'s methods, the squad\'s shared record of this base in this world: (1) how it makes things: the way for a kind of part, the recipe for a particular thing, the order of ways, what a machine is for (total_materials follows these); (2) locations: named spots, each with its position and one line on what is there; (3) setups: how a part of the base is arranged and run. Every entry shows who set it, when, why, and its key. Narrow with "kind", "query" (name or text) or "near" (locations and machines around a position, nearest first). Use it to answer "where is X" before searching the world.',
  inputSchema: obj({
    kind: str('Only this kind.', { enum: KINDS }),
    query: str('Only entries containing this text.', { maxLength: 80 }),
    near: pos('Only locations and machines around this position, nearest first.'),
    within: int(`With "near": how many blocks around (default ${NEAR_DEFAULT}).`, { min: 1, max: NEAR_MAX }),
    dim: int('With "near": the dimension (default: the one you are in).'),
  }),
  async run(ctx, i: { kind?: Method['kind']; query?: string; near?: MethodPos; within?: number; dim?: number }) {
    const methods = ctx.methods
    if (!methods) return fail(NO_STORE)
    const all = methods.list()
    const env = { book: ctx.packdata?.recipes, items: ctx.packdata?.items }
    const wanted = (i.query ?? '').trim().toLowerCase()
    if (all.length === 0) return { content: "The base's methods are empty: nothing has been recorded in this world yet. set_base_method records an entry.", data: { total: 0, entries: [] } }
    let shown = all.filter((m) => (i.kind === undefined || m.kind === i.kind) && (wanted.length === 0 || methodLine(m, env).toLowerCase().includes(wanted)))
    const head = `The base's methods: ${all.length} entr${all.length === 1 ? 'y' : 'ies'}`
    if (i.near !== undefined) {
      const dim = i.dim ?? (await currentDim(ctx))
      const within = i.within ?? NEAR_DEFAULT
      const around = shown
        .map((m) => ({ m, far: distanceTo(m, i.near!, dim) }))
        .filter((e): e is { m: Method; far: number } => e.far !== undefined && e.far <= within)
        .sort((a, b) => a.far - b.far)
      const where = `${formatPos(i.near)}${dim !== undefined ? `, dimension ${dim}` : ' (which dimension you are in could not be found, so every dimension is included)'}`
      const lines = [`${head}; ${around.length} with a place within ${within} blocks of ${where}, nearest first.`]
      for (const { m, far } of around) lines.push(`- ${far < 0.5 ? 'here' : `${Math.round(far)} blocks`}: ${methodLine(m, env)}`)
      if (around.length === 0) lines.push('Nothing is recorded there.')
      return { content: lines.join('\n'), data: { total: all.length, entries: around.map((e) => ({ ...e.m, distance: Math.round(e.far) })) } }
    }
    const lines = [`${head}${shown.length !== all.length ? `, ${shown.length} shown` : ''} (the squad's shared record of this base in this world; total_materials follows the ways of making things).`]
    for (const kind of KINDS) {
      const of = shown.filter((m) => m.kind === kind)
      if (of.length === 0) continue
      lines.push(`${KIND_HEAD[kind]}${kind === 'order' ? '' : ` (${of.length})`}:`)
      for (const m of of) lines.push(`- ${methodLine(m, env)}`)
    }
    if (shown.length === 0) lines.push('Nothing matches.')
    return { content: lines.join('\n'), data: { total: all.length, entries: shown } }
  },
}

/** The dimension the bot is in; undefined when it is offline or the body cannot be asked. */
async function currentDim(ctx: ToolContext): Promise<number | undefined> {
  try {
    return (await ctx.bridge.botStatus(ctx.botName)).dim
  } catch {
    return undefined
  }
}

export const setBaseMethod: Tool = {
  name: 'set_base_method',
  description:
    'Record, change or remove one entry of the base\'s methods, the squad\'s shared record of this base in this world (the same key replaces). Give exactly one kind. How things are made: "part" + "way" (a kind of part is made this way); "ready" (taken ready-made, not made); "use" + "over" (when both ways make a thing from the same ingredients, tools not counted, "use" is used); "id" or "fluid" + "recipe" (this particular thing is made by that recipe); "order" (ways, in the order to use them when nothing more specific applies); "machine" + "does" (what the machine there is for). Where things are and how they are arranged: "location" + "at" + "what" (a named spot; add "to" for an area, and "dim" when it is not in the dimension you are in); "setup" + "text" (how a part of the base is arranged and run: its locations by name, what feeds what, the settings that matter). "remove": the key of an entry to delete.',
  inputSchema: obj({
    part: str('Ore-dictionary prefix of a kind of part: "plate", "stick", "screw", "wireGt01".'),
    material: str('With "part": only this material, e.g. "Steel".'),
    way: str(N_('With "part": the way, as find_recipes names it, e.g. "Bending Machine".')),
    from: str('With "part": the form it is made from, e.g. "ingot".'),
    ready: str('Prefix ("ingot"), ore name ("ingotSteel") or item id ("mod:name/meta").'),
    use: str(N_('A way, e.g. "Shaped Crafting".')),
    over: str(N_('The other way, e.g. "Assembler".')),
    noTools: bool('With "use": only when its recipe needs no tools.'),
    id: str('Item id of a particular thing.'),
    meta: int('Its meta (default 0).', { min: 0 }),
    fluid: str('Or a fluid, by name.'),
    recipe: int('Its recipe #.', { min: 0 }),
    order: arr('Ways, the first to use first.', str(undefined), { min: 1, max: ORDER_MAX }),
    machine: pos('A machine.'),
    does: str('What it is for.'),
    feed: pos('The container that feeds it.'),
    collect: pos('Where its products end up.'),
    keep: str('What to leave alone on it.'),
    location: str('Name of a spot in this world, e.g. "ore storage".', { maxLength: METHOD_NAME_MAX_CHARS }),
    at: pos('With "location": its position; for an area, one corner.'),
    to: pos('With "location": the opposite corner of an area.'),
    dim: int('With "location": its dimension (default: the one you are in).'),
    what: str('With "location": what is there or what it is for, in one line.'),
    setup: str('Name of a setup, e.g. "ore processing line".', { maxLength: METHOD_NAME_MAX_CHARS }),
    text: str('With "setup": which locations it involves, what feeds what, the settings that matter.'),
    by: str('"owner": your owner said so; "self": you decided.', { enum: ['owner', 'self'] }),
    why: str('The reason, in a sentence.'),
    remove: str('Key of an entry to delete.'),
  }),
  async run(ctx: ToolContext, i: MethodInput & { remove?: string }) {
    const methods = ctx.methods
    if (!methods) return fail(NO_STORE)
    const env = { book: ctx.packdata?.recipes, items: ctx.packdata?.items }
    if (i.remove !== undefined) {
      const gone = methods.get(i.remove.trim())
      if (!gone || !methods.remove(gone.key)) return fail(`The base's methods have no entry with the key "${i.remove.trim()}". base_methods shows the keys.`)
      return `Removed from the base's methods: ${methodLine(gone, env)}`
    }
    // What the machine is called: recorded when it can be seen nearby (not seeing it doesn't hold up the entry)
    let machineName: string | undefined
    if (i.machine !== undefined && Number.isInteger(i.machine.x)) {
      const around = await lookAround(ctx).catch(() => undefined)
      const seen = around?.machines.find((m) => m.x === i.machine!.x && m.y === i.machine!.y && m.z === i.machine!.z)
      const info = seen?.id !== undefined ? ctx.packdata?.items?.get(seen.id, seen.meta ?? 0) : undefined
      machineName = (info ? gameName(info) : undefined) ?? seen?.name
    }
    const dim = i.location !== undefined && i.dim === undefined ? await currentDim(ctx) : undefined
    const built = buildMethod(i, { ...env, fluids: ctx.packdata?.fluids, now: ctx.now(), ...(machineName ? { machineName } : {}), ...(dim !== undefined ? { dim } : {}) })
    if ('error' in built) return fail(built.error)
    const before = methods.get(built.entry.key)
    try {
      methods.set(built.entry)
    } catch (e) {
      return fail(errorText(e))
    }
    return `${before ? 'Changed in' : 'Recorded in'} the base's methods: ${methodLine(built.entry, env)}${before ? `\nIt replaces: ${methodLine(before, env)}` : ''}`
  },
}
