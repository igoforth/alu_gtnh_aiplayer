// How chisel groups are described when looking up how to make or use something (the data is in packdata/carving.ts).
// The chisel isn't a recipe: the recipe book doesn't say where "Structural Concrete /7" comes from, while blueprints
// often ask for exactly one particular pattern. Here it is listed as one more way, stating the facts: which group the
// block is in, what else is in the group, whether the group accepts an ore dictionary name, and how the chisel is
// used. Nothing is ranked or recommended, and things the data doesn't have, such as durability, are stated as
// missing.

import { _, N_, t } from '../i18n/agent.ts'
import type { CarvingBook, CarvingMatch, CarvingVariant } from '../packdata/index.ts'
import type { Namer } from './recipe-book.ts'

/** How the way argument of find_recipes / find_uses refers to the chisel. */
export const CHISEL_WAY = N_('chisel')
export const isChiselWay = (asked: string): boolean => /凿|chisel/i.test(asked)

/** How many block ids of a group the summary lists at most (the metas of one id are merged into one line). */
const IDS_SHOWN = 8

/** How the chisel is used: it is a tool held in the hand, not a machine. */
export const chiselHow = (): string =>
  _('A chisel is a hand tool, not a machine and not a recipe: held and right-clicked it opens its own screen (open_screen with "item": the chisel), the blocks go in, and the variant wanted is clicked there (screens manual). Chisels are items: find_item "chisel".')
/** One for one, and the chisel isn't consumed; the data doesn't have durability. */
export const CHISEL_COST = 'one block gives one block, nothing else is used up; what a conversion costs the chisel in durability is not in the data'

/** Writes a list of metas as ranges: 0–6, 8–15. */
function metaRanges(metas: readonly number[]): string {
  const sorted = [...new Set(metas)].sort((a, b) => a - b)
  const parts: string[] = []
  for (let i = 0; i < sorted.length; ) {
    let j = i
    while (j + 1 < sorted.length && sorted[j + 1] === sorted[j]! + 1) j++
    parts.push(j === i ? String(sorted[i]) : `${sorted[i]}–${sorted[j]}`)
    i = j + 1
  }
  return parts.join(', ')
}

/** Compresses a group of blocks into a few lines: the metas of the same id together, with their names. */
export function variantLines(variants: readonly CarvingVariant[], nm: Namer, max = IDS_SHOWN): string[] {
  const byId = new Map<string, CarvingVariant[]>()
  for (const v of variants) {
    const list = byId.get(v.id)
    if (list) list.push(v)
    else byId.set(v.id, [v])
  }
  const lines: string[] = []
  const ids = [...byId.entries()]
  for (const [id, list] of ids.slice(0, max)) {
    const names = [...new Set(list.map((v) => nm.own(v.id, v.meta, v.name)))]
    const named = names.length === 1 ? `"${names[0]}"` : `"${names[0]}", "${names[1]}"${names.length > 2 ? ` and ${names.length - 2} more name(s)` : ''}`
    lines.push(`${id}/${metaRanges(list.map((v) => v.meta))} ${named}`)
  }
  if (ids.length > max) lines.push(`… and ${ids.length - max} more block id(s) with ${ids.slice(max).reduce((n, [, list]) => n + list.length, 0)} block(s)`)
  return lines
}

const isSame = (v: CarvingVariant, item: { id: string; meta: number }): boolean => v.id === item.id && v.meta === item.meta

/**
 * Which chisel groups a thing relates to. With mode made, only groups it is a member of count (only then can it be
 * carved).
 */
export function chiselMatches(carving: CarvingBook | undefined, item: { id: string; meta: number; ores?: readonly string[] }, mode: 'made' | 'uses'): CarvingMatch[] {
  if (!carving) return []
  const all = carving.groupsOf(item.id, item.meta, item.ores ?? [])
  return mode === 'made' ? all.filter((m) => m.member) : all
}

/** Data for programs: all blocks of each group, nothing left out. */
export function chiselData(matches: readonly CarvingMatch[], nm: Namer): Record<string, unknown>[] {
  return matches.map((m) => ({
    group: m.group.group,
    ...(m.group.ore !== undefined ? { ore: m.group.ore } : {}),
    member: m.member,
    variants: m.group.variants.map((v) => ({ id: v.id, meta: v.meta, name: nm.own(v.id, v.meta, v.name) })),
  }))
}

/**
 * The part in the summary. made: where this thing comes from (carved from another one of the group); uses: what it
 * can be carved into.
 * label is like "Structural Concrete [chisel:nucrete/7]".
 */
export function chiselSummary(matches: readonly CarvingMatch[], item: { id: string; meta: number }, label: string, nm: Namer, mode: 'made' | 'uses'): string[] {
  const lines: string[] = []
  for (const m of matches) {
    const g = m.group
    const others = g.variants.filter((v) => !isSame(v, item))
    if (mode === 'made') {
      lines.push(_('Chisel — {{label}} is one of the {{count}} blocks of chisel group "{{group}}": a chisel turns any block of the group into any other block of the same group ({{cost}}).', { label, count: g.variants.length, group: g.group, cost: CHISEL_COST }))
      lines.push(`   It can be chiselled from any of the other ${others.length}: ${variantLines(others, nm).join('; ')}.`)
      if (g.ore !== undefined) lines.push(`   The group also takes anything under the ore name ${g.ore}: such a block can be chiselled into ${label} too.`)
    } else if (m.member) {
      lines.push(_('Chisel — {{label}} is one of the {{count}} blocks of chisel group "{{group}}": a chisel turns it into any of the other {{others}} ({{cost}}): {{variants}}.', { label, count: g.variants.length, group: g.group, others: others.length, cost: CHISEL_COST, variants: variantLines(others, nm).join('; ') }))
    } else {
      lines.push(_('Chisel — {{label}} carries the ore name {{ore}}, which chisel group "{{group}}" ({{count}} blocks) takes: a chisel turns it into any block of that group ({{cost}}): {{variants}}.', { label, ore: g.ore ?? '', group: g.group, count: g.variants.length, cost: CHISEL_COST, variants: variantLines(g.variants, nm).join('; ') }))
    }
  }
  if (lines.length > 0) lines.push(`   ${chiselHow()} Every block of the group with its id and meta: way "${t(CHISEL_WAY)}"; in a program, data.chisel of this result, or data.chiselGroupsOf(id, meta).`)
  return lines
}

/** When way is "chisel": all blocks of each group, one per line. */
export function chiselDetail(matches: readonly CarvingMatch[], item: { id: string; meta: number }, label: string, nm: Namer): string {
  const lines: string[] = []
  for (const m of matches) {
    const g = m.group
    const relation = m.member ? `${label} is one of them` : `${label} is not one of them but carries the ore name ${g.ore}, which the group takes`
    lines.push(`Chisel group "${g.group}": ${g.variants.length} blocks; ${relation}. A chisel turns any block of the group into any other (${CHISEL_COST}).${m.member && g.ore !== undefined ? ` The group also takes anything under the ore name ${g.ore}.` : ''}`)
    for (const v of g.variants) lines.push(`- ${nm.own(v.id, v.meta, v.name)} [${v.id}/${v.meta}]${isSame(v, item) ? '  ← this one' : ''}`)
  }
  lines.push(chiselHow())
  return lines.join('\n')
}
