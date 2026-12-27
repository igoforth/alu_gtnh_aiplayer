// How multiblock machines are built (the structures of data.sqlite): one row is the complete structure of a
// multiblock machine at some tiers, that is, the structure preview in NEI (what players call the "projection"). The
// tier is how many "multiblock structure hologram projectors" are stacked.
// Structures are written the same way as the body's world.blocks: palette + runs, with index = (y*sz + z)*sx + x. In
// the data the controller always faces south.

/**
 * A block of a structure, as the item it is placed from. name and en are the item table's (name in the pack's
 * language, en the English one where it differs); a part the table does not name has neither.
 */
export interface StructurePart {
  id: string
  meta: number
  name?: string
  en?: string
}

/** A machine's structure at certain tiers (tiers with the same structure share one row). */
export interface StructureRow {
  tiers: number[]
  /** Number of blocks along x, y and z. */
  size: [number, number, number]
  /** Position of the controller in this box (counted from 0); the controller faces south (+z). */
  controller: [number, number, number]
  /** The material list. */
  blocks: (StructurePart & { n: number })[]
  /**
   * palette[0] is air. The meta of machine parts (hatches of all kinds, the controller) is the one they have as
   * items.
   */
  palette: StructurePart[]
  /** "Palette index, run length" alternating. */
  runs: Int32Array
}

export interface Structure {
  /** The controller as an item. */
  id: string
  meta: number
  name: string
  maxTier: number
  rows: StructureRow[]
  /** The controller's description, and the structure description shown when holding Shift (in the pack's language). */
  info: string[]
  structureInfo: string[]
}

/** Expands a line's runs into one palette index per position. */
export function structureCells(row: StructureRow): Uint16Array {
  const cells = new Uint16Array(row.size[0] * row.size[1] * row.size[2])
  let at = 0
  for (let i = 0; i + 1 < row.runs.length && at < cells.length; i += 2) {
    const count = Math.min(row.runs[i + 1]!, cells.length - at)
    if (row.runs[i] !== 0) cells.fill(row.runs[i]!, at, at + count)
    at += count
  }
  return cells
}

export class StructureBook {
  readonly machines: Structure[]
  private readonly byItem = new Map<string, Structure>()

  constructor(machines: Structure[]) {
    this.machines = machines
    for (const m of machines) this.byItem.set(`${m.id}/${m.meta}`, m)
  }

  get(id: string, meta: number): Structure | undefined {
    return this.byItem.get(`${id}/${meta}`)
  }

  /** Machines whose name is exactly the query first, then those whose name contains it (ignoring case). */
  search(query: string): Structure[] {
    const q = query.trim().toLowerCase()
    if (q.length === 0) return []
    const exact = this.machines.filter((m) => m.name.toLowerCase() === q)
    const partial = this.machines.filter((m) => m.name.toLowerCase() !== q && m.name.toLowerCase().includes(q))
    return [...exact, ...partial]
  }

  /** Which line this tier uses. */
  static rowOf(machine: Structure, tier: number): StructureRow | undefined {
    return machine.rows.find((r) => r.tiers.includes(tier))
  }

  /** Which tiers this machine has. */
  static tiersOf(machine: Structure): number[] {
    return [...new Set(machine.rows.flatMap((r) => r.tiers))].sort((a, b) => a - b)
  }
}
