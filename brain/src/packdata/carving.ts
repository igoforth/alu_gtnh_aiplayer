// Groups of the chisel (Chisel) (carving.jsonl, format in docs/PACKDATA.md): one group per line, and the chisel turns
// any block of a group into any other of the same group, one for one, without other materials. The recipe book
// doesn't have these (the chisel isn't a recipe), while blueprints often ask for one particular pattern
// (chisel:nucrete/7).
// Some groups also accept an ore dictionary name: anything registered under it can be carved into this group too,
// even if it isn't in the group itself.

import fs from 'node:fs'
import path from 'node:path'
import { isRecord } from '../util.ts'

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

function parseGroup(raw: unknown): CarvingGroup | undefined {
  if (!isRecord(raw) || typeof raw.group !== 'string' || raw.group.length === 0 || !Array.isArray(raw.variants)) return undefined
  const variants: CarvingVariant[] = []
  for (const v of raw.variants) {
    if (!isRecord(v) || typeof v.id !== 'string' || v.id.length === 0) continue
    variants.push({ id: v.id, meta: typeof v.meta === 'number' && Number.isInteger(v.meta) ? v.meta : 0, ...(typeof v.name === 'string' && v.name.length > 0 ? { name: v.name } : {}) })
  }
  if (variants.length === 0) return undefined
  return { group: raw.group, ...(typeof raw.ore === 'string' && raw.ore.length > 0 ? { ore: raw.ore } : {}), variants }
}

const keyOf = (id: string, meta: number): string => `${id}/${meta}`

export class CarvingBook {
  readonly groups: readonly CarvingGroup[]
  private readonly byItem = new Map<string, CarvingGroup[]>()
  private readonly byOre = new Map<string, CarvingGroup[]>()

  constructor(groups: readonly CarvingGroup[]) {
    this.groups = groups
    for (const g of groups) {
      for (const v of g.variants) {
        const list = this.byItem.get(keyOf(v.id, v.meta))
        if (!list) this.byItem.set(keyOf(v.id, v.meta), [g])
        else if (!list.includes(g)) list.push(g)
      }
      if (g.ore !== undefined) {
        const list = this.byOre.get(g.ore)
        if (list) list.push(g)
        else this.byOre.set(g.ore, [g])
      }
    }
  }

  /** Reads carving.jsonl. Returns undefined when the file is missing. */
  static load(dir: string): { book: CarvingBook; bad: number } | undefined {
    let content: string
    try {
      content = fs.readFileSync(path.join(dir, 'carving.jsonl'), 'utf8')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw e
    }
    const groups: CarvingGroup[] = []
    let bad = 0
    for (const line of content.split('\n')) {
      if (line.trim().length === 0) continue
      let group: CarvingGroup | undefined
      try {
        group = parseGroup(JSON.parse(line))
      } catch {
        group = undefined
      }
      if (group) groups.push(group)
      else bad++
    }
    return groups.length > 0 ? { book: new CarvingBook(groups), bad } : undefined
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
