// Groups of the chisel (Chisel) (carving.jsonl, format in docs/PACKDATA.md): one group per line, and the chisel turns
// any block of a group into any other of the same group, one for one, without other materials. The recipe book
// doesn't have these (the chisel isn't a recipe), while blueprints often ask for one particular pattern
// (chisel:nucrete/7).
// Some groups also accept an ore dictionary name: anything registered under it can be carved into this group too,
// even if it isn't in the group itself.

import path from 'node:path'
import { fields, listOf, text, withDefault } from '../fields.ts'
import { isRecord, isWhole, pushTo } from '../util.ts'
import { readJsonLines } from './load.ts'

export interface CarvingVariant {
  id: string
  meta: number
  name?: string
}

export interface CarvingGroup {
  group: string
  /** The ore dictionary name this group accepts: anything under it can be carved into this group too. */
  ore?: string
  variants: CarvingVariant[]
}

/**
 * How a thing relates to a group: member means it is one of the group; otherwise it only carries the ore dictionary
 * name the group accepts (and can be carved into any of the group).
 */
export interface CarvingMatch {
  group: CarvingGroup
  member: boolean
}

const readGroup = fields({
  group: withDefault(text, ''),
  ore: text,
  variants: listOf((v): CarvingVariant | undefined => (isRecord(v) && text(v.id) ? readVariant(v) : undefined)),
})
const readVariant = fields({ id: withDefault(text, ''), meta: (v) => (isWhole(v) ? v : 0), name: text })

function parseGroup(raw: unknown): CarvingGroup | undefined {
  const group = readGroup(raw)
  return group.group && group.variants.length > 0 ? group : undefined
}

const keyOf = (id: string, meta: number): string => `${id}/${meta}`

export class CarvingBook {
  readonly groups: readonly CarvingGroup[]
  private readonly byItem = new Map<string, CarvingGroup[]>()
  private readonly byOre = new Map<string, CarvingGroup[]>()

  constructor(groups: readonly CarvingGroup[]) {
    this.groups = groups
    for (const g of groups) {
      for (const key of new Set(g.variants.map((v) => keyOf(v.id, v.meta)))) pushTo(this.byItem, key, g)
      if (g.ore !== undefined) pushTo(this.byOre, g.ore, g)
    }
  }

  /** Reads carving.jsonl. Returns undefined when the file is missing. */
  static load(dir: string): { book: CarvingBook; bad: number } | undefined {
    const read = readJsonLines(path.join(dir, 'carving.jsonl'), parseGroup)
    return read && read.rows.length > 0 ? { book: new CarvingBook(read.rows), bad: read.bad } : undefined
  }

  /** How many kinds of blocks in total (one that is in two groups counts twice). */
  get variants(): number {
    return this.groups.reduce((n, g) => n + g.variants.length, 0)
  }

  /**
   * Which groups a thing relates to: it is one of the group, or it carries an ore dictionary name the group accepts
   * (ores are its ore dictionary names).
   * A thing can be in more than one group.
   */
  groupsOf(id: string, meta: number, ores: readonly string[] = []): CarvingMatch[] {
    const out: CarvingMatch[] = (this.byItem.get(keyOf(id, meta)) ?? []).map((group) => ({ group, member: true }))
    for (const ore of ores) {
      for (const group of this.byOre.get(ore) ?? []) if (!out.some((m) => m.group === group)) out.push({ group, member: false })
    }
    return out
  }

  /**
   * Whether the chisel can turn from into to: to is one of some group, and from is in that group too or carries the
   * ore dictionary name it accepts.
   */
  between(from: { id: string; meta: number; ores?: readonly string[] }, to: { id: string; meta: number }): CarvingGroup | undefined {
    const targets = this.byItem.get(keyOf(to.id, to.meta)) ?? []
    return this.groupsOf(from.id, from.meta, from.ores ?? []).find((m) => targets.includes(m.group))?.group
  }
}
