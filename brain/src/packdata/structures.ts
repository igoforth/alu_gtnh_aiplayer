// How multiblock machines are built (structures.jsonl, format in docs/PACKDATA.md): one line is the complete
// structure of a multiblock machine at some tier, that is, the structure preview in NEI (what players call the
// "projection"). The tier is how many "multiblock structure hologram projectors" are stacked.
// Structures are written the same way as the body's world.blocks: palette + runs, with index = (y*sz + z)*sx + x. In
// the data the controller always faces south.

import fs from 'node:fs'
import path from 'node:path'
import { isRecord, isWhole, stringsOf } from '../util.ts'

export interface StructurePart {
  id: string
  meta: number
  name?: string
}

/** A machine's structure at certain tiers (tiers with the same structure are merged into one line). */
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

const triple = (v: unknown): v is [number, number, number] => Array.isArray(v) && v.length === 3 && v.every(isWhole)

function part(v: unknown): StructurePart | undefined {
  if (!isRecord(v) || typeof v.id !== 'string') return undefined
  return { id: v.id, meta: isWhole(v.meta) ? v.meta : 0, ...(typeof v.name === 'string' ? { name: v.name } : {}) }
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

  private constructor(machines: Structure[]) {
    this.machines = machines
    for (const m of machines) this.byItem.set(`${m.id}/${m.meta}`, m)
  }

  /** Construct a StructureBook from pre-parsed machine structures (e.g., SQLite loader). */
  static fromMachines(machines: Structure[]): StructureBook {
    return new StructureBook(machines)
  }

  /**
   * Reads structures.jsonl in dir. Returns undefined when the file is missing; lines that can't be recognized are
   * skipped (bad is how many).
   */
  static load(dir: string): { book: StructureBook; rows: number; bad: number } | undefined {
    const file = path.join(dir, 'structures.jsonl')
    if (!fs.existsSync(file)) return undefined
    const machines = new Map<string, Structure>()
    let rows = 0
    let bad = 0
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (line.trim().length === 0) continue
      let raw: unknown
      try {
        raw = JSON.parse(line)
      } catch {
        bad++
        continue
      }
      if (!isRecord(raw) || typeof raw.id !== 'string' || !isWhole(raw.meta) || !triple(raw.size) || !triple(raw.controller) || !Array.isArray(raw.palette) || !Array.isArray(raw.runs) || !raw.runs.every(isWhole)) {
        bad++
        continue
      }
      const palette = raw.palette.map(part)
      const tiers = Array.isArray(raw.tiers) ? raw.tiers.filter(isWhole) : []
      if (palette.some((p) => p === undefined) || tiers.length === 0) {
        bad++
        continue
      }
      const key = `${raw.id}/${raw.meta}`
      let machine = machines.get(key)
      if (!machine) {
        machine = { id: raw.id, meta: raw.meta, name: typeof raw.name === 'string' ? raw.name : key, maxTier: 0, rows: [], info: [], structureInfo: [] }
        machines.set(key, machine)
      }
      // Only the machine's first line carries the description
      if (machine.info.length === 0) machine.info = stringsOf(raw.info)
      if (machine.structureInfo.length === 0) machine.structureInfo = stringsOf(raw.structureInfo)
      machine.maxTier = Math.max(machine.maxTier, isWhole(raw.maxTier) ? raw.maxTier : 0, ...tiers)
      const blocks = (Array.isArray(raw.blocks) ? raw.blocks : []).flatMap((b) => {
        const p = part(b)
        return p && isRecord(b) && isWhole(b.n) ? [{ ...p, n: b.n }] : []
      })
      machine.rows.push({ tiers, size: raw.size, controller: raw.controller, blocks, palette: palette as StructurePart[], runs: Int32Array.from(raw.runs as number[]) })
      rows++
    }
    for (const m of machines.values()) m.rows.sort((a, b) => a.tiers[0]! - b.tiers[0]!)
    return { book: new StructureBook([...machines.values()]), rows, bad }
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
