// How a thing is written for the tools, in two strengths.
//
// A "query" (thingAsked, stockAsked) is for looking things up: an item id ("mod:name/meta"), an item's or a fluid's
// name, a fluid's internal name; recognized by find_recipes' own resolver, so every tool reads a query the same way,
// and a name that fits several things is answered with the list to choose from.
//
// An exact item (itemFilter, itemKind) is for the tools that act: the id as find_item shows it, with its meta
// whenever the id has items under other metas, and nothing looked up by name.

import type { FluidInfo, ItemTable, PackData } from '../packdata/index.ts'
import { formsOf, namer, resolveAsked } from './recipe-book.ts'
import type { AskedAs } from './recipe-book.ts'
import { anyMetaKey, itemKey } from './format.ts'
import { fail } from './types.ts'
import type { ToolResult } from './types.ts'

/** How many of an id's metas a refusal names. */
const METAS_NAMED = 6

/** An item id as it is written: alone, with its meta, or with a star for any meta of it. */
export interface WrittenId {
  id: string
  meta?: number
  /** Written "mod:name/*": any meta of the id. */
  any?: true
}

/** Reads "mod:name", "mod:name/meta" or "mod:name/*"; undefined when the text is not an item id. */
export function writtenId(text: string): WrittenId | undefined {
  const t = text.trim()
  // An item id can contain spaces and bars; what follows the last slash is the meta
  const cut = /^(\S.*:.*\S)\/(\d+|\*)$/.exec(t)
  if (cut) return cut[2] === '*' ? { id: cut[1]!, any: true } : { id: cut[1]!, meta: Number(cut[2]) }
  return /^[^\s:]+:\S*[^\s/]$/.test(t) ? { id: t } : undefined
}

/** A filter as the body takes it ({id, meta}, or {id} alone for any meta), written the one way. */
export const filterWritten = (item: { id: string; meta?: number | undefined }): string => (item.meta === undefined ? anyMetaKey(item.id) : itemKey({ id: item.id, meta: item.meta }))

/**
 * An exact item id for a tool that acts. The meta is part of the id whenever the item table has that id under a meta
 * other than 0: a bare id is then refused, with a few of its metas. Without an item table a bare id passes.
 * where: the parameter the text came from, for the sentence.
 */
function exactId(items: ItemTable | undefined, text: unknown, where: string): WrittenId | { error: string } {
  if (typeof text !== 'string' || text.trim().length === 0) return { error: `${where} is an item id: "mod:name/meta" (find_item gives it).` }
  const written = writtenId(text)
  if (!written) return { error: `${where}: "${text.trim()}" is not an item id. Write "mod:name/meta" as find_item gives it; a name is not looked up here.` }
  if (written.meta !== undefined || written.any) return written
  const metas = items?.metasOf(written.id) ?? []
  if (metas.every((m) => m === 0)) return written
  const named = metas.slice(0, METAS_NAMED).join(', ')
  return { error: `${where}: "${written.id}" needs its meta: that id has ${metas.length} item(s), under meta ${named}${metas.length > METAS_NAMED ? ', …' : ''}. Write "${written.id}/<meta>" (find_item gives the meta), or "${written.id}/*" where any of them will do.` }
}

/**
 * An exact item as a filter for the body: {id, meta} for "mod:name/meta", a bare id being meta 0 (the body counts
 * every damageable item, a tool at any wear, as meta 0); {id} alone, which the body reads as any meta of the id, for
 * "mod:name/*".
 */
export function itemFilter(items: ItemTable | undefined, text: unknown, where: string): { id: string; meta?: number } | { error: string } {
  const written = exactId(items, text, where)
  if ('error' in written) return written
  return written.any ? { id: written.id } : { id: written.id, meta: written.meta ?? 0 }
}

/** An exact item of one kind: {id, meta}, a bare id being meta 0. "mod:name/*" is refused: one kind is needed here. */
export function itemKind(items: ItemTable | undefined, text: unknown, where: string): { id: string; meta: number } | { error: string } {
  const written = exactId(items, text, where)
  if ('error' in written) return written
  if (written.any) return { error: `${where}: "${written.id}/*" is any meta of the id, and one kind is needed here: write "${written.id}/<meta>".` }
  return { id: written.id, meta: written.meta ?? 0 }
}

/**
 * A list of {id, count?} entries as filters for the body, the other fields of each entry kept; the first entry that
 * is not an exact id is the refusal.
 */
export function itemFilters<T extends { id?: unknown }>(items: ItemTable | undefined, list: readonly T[], where: string): (Omit<T, 'id'> & { id: string; meta?: number })[] | ToolResult {
  const out: (Omit<T, 'id'> & { id: string; meta?: number })[] = []
  for (const [n, entry] of list.entries()) {
    const filter = itemFilter(items, entry?.id, `${where}[${n}].id`)
    if ('error' in filter) return fail(filter.error)
    const { id: _id, ...rest } = entry
    out.push({ ...rest, ...filter })
  }
  return out
}

/** What a query names, for a tool about one thing. */
export type Thing = { kind: 'item'; id: string; meta: number; label: string } | { kind: 'fluid'; fluid: FluidInfo; label: string }

/**
 * The one item or fluid a query names: an id (with /meta, or alone for meta 0), a name, or a fluid's internal name.
 * A name that fits several things, or nothing, is a refusal that lists what there is.
 */
export function thingAsked(packdata: PackData | undefined, query: string, as: AskedAs = { where: 'query', fluids: true }): Thing | ToolResult {
  const text = query.trim()
  if (text.length === 0) return fail(`Give "${as.where}": ${formsOf(as)}.`)
  if (!packdata?.recipes) {
    // No local tables: only an id can be told apart
    const written = writtenId(text)
    if (!written || written.any) return fail(`Without the local item table a thing is asked by its id: "${as.where}" as "mod:name/meta", not "${text}".`)
    const meta = written.meta ?? 0
    return { kind: 'item', id: written.id, meta, label: `${written.id}/${meta}` }
  }
  const named = resolveAsked(packdata, packdata.recipes, text, namer(packdata.items, packdata.fluids), { ...as, recipes: false })
  if ('content' in named) return named
  if (named.kind === 'recipe') return fail(`"${as.where}" takes ${formsOf(as)}.`)
  return named.kind === 'item' ? { kind: 'item', id: named.id, meta: named.meta, label: named.label } : { kind: 'fluid', fluid: named.fluid, label: named.label }
}

/** What a query names in storage: an item (one meta, or any), or every item under an ore-dictionary name. */
export type Stocked = { id: string; meta?: number } | { ore: string }

/**
 * A query for things kept in containers. An item id is exact, as for the tools that act ("mod:name/meta", or
 * "mod:name/*" for any meta); an ore-dictionary name is written as it is ("plateSteel") and stands for every item
 * under it; anything else is an item's name.
 */
export function stockAsked(packdata: PackData | undefined, query: unknown, where: string): Stocked | ToolResult {
  const text = typeof query === 'string' ? query.trim() : ''
  const as: AskedAs = { where, ores: true }
  if (text.length === 0) return fail(`Give "${where}": ${formsOf(as)}.`)
  const items = packdata?.items
  if (writtenId(text)) {
    const filter = itemFilter(items, text, where)
    return 'error' in filter ? fail(filter.error) : filter
  }
  if (items ? items.withOre(text).length > 0 : /^[A-Za-z][A-Za-z0-9_.]*$/.test(text)) return { ore: text }
  const asItem = thingAsked(packdata, text, as)
  // What names no item may name a fluid: said for what it is
  const thing = 'content' in asItem ? thingAsked(packdata, text, { ...as, fluids: true }) : asItem
  if ('content' in thing) return asItem as ToolResult
  if (thing.kind === 'fluid') return fail(`${where}: ${thing.label} is a fluid, and containers are searched for items.`)
  return { id: thing.id, meta: thing.meta }
}

/**
 * The fluid a query names, as its internal name. Without the local tables the text is taken as the internal name
 * itself, which is how the body knows a fluid.
 */
export function fluidAsked(packdata: PackData | undefined, query: string, where = 'query'): string | ToolResult {
  const text = query.trim()
  if (!packdata?.recipes) return text.length > 0 ? text : fail(`Give "${where}": a fluid, by its internal name.`)
  const asFluid = thingAsked(packdata, text, { where, items: false, fluids: true })
  // What names no fluid may name an item: said for what it is
  const thing = 'content' in asFluid ? thingAsked(packdata, text, { where, fluids: true }) : asFluid
  if ('content' in thing) return asFluid as ToolResult
  return thing.kind === 'fluid' ? thing.fluid.fluid : fail(`"${where}": ${thing.label} is an item, and a fluid is asked for here: give its name, or its internal name (find_item shows it in brackets).`)
}
