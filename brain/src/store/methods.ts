// "Base methods": what a squad knows about its base in one world. Records of how this base makes things, taught by the
// owner or decided by the bot itself, and where things are and how they are arranged. They are structured, saved to
// disk (methods.json in the squad's folder of the loaded world, store/world.ts), grow over time, and survive restarts
// and history compaction.
// total_materials follows them when breaking down materials; the places it would look anyway (looking up how to make
// something, looking at machines) include the relevant entry too.
//
// There are eight kinds of entries:
//   part     how a kind of part is made: by ore dictionary prefix (plate, stick, …, optionally limited to a material)
//   → which method, from which stock (plate ← bending machine, from ingot).
//   ready    treated as ready-made and not broken down further: an ore dictionary prefix (ingot), an ore dictionary
//   name (ingotSteel) or one specific item. When working out "how many resources does the whole line take" from zero,
//   it stops at ingots and dusts.
//   same     a conditional preference: which method to use when two methods make the same thing from the same
//   materials (tools don't count as materials); "only when that one needs no tools" can be added.
//            ("Motors take the same materials in the assembler and at the crafting table, and the assembler also uses
//            power, so just make them by hand")
//   thing    which recipe to use for one specific thing. Numbers change when the recipe book is exported again, so
//   what is stored are features it can be recognized by (method + ingredients + products + fluids), matched back to
//   the current number on use; one that can't be matched is truthfully reported as no longer valid.
//   order    which of several methods comes first when there is no more specific rule (there is only one such entry).
//   machine  what a certain machine (by coordinates) is dedicated to, where its input and output containers are, and
//   what about it must not be touched.
//   location a named spot in this world: its position and dimension (or a box, for an area) and one line on what is
//   there or what it is for. It is knowledge only: it makes no home and no map waypoint.
//   setup    how one part of the base is arranged and run: short free text naming the locations it involves, what
//   feeds what, the settings that matter.
// A machine entry stays a kind of its own beside locations: it is keyed by the block's position and is shown by the
// tools that look at that block, while a location is keyed by its name and may be an area. Looking for what is near a
// position finds both.
// Each entry has: who decided it (the owner said so / the bot decided itself), when, and why (one sentence).
//
// This file only stores and looks up by key; whether an entry is right (whether the method is known, whether the
// recipe can make the thing) is checked beforehand by whoever writes it (tools/methods.ts).

import fs from 'node:fs'
import path from 'node:path'
import { readJson, writeJsonAtomic } from './files.ts'
import { isRecord, trimmedText } from '../util.ts'

export type MethodBy = 'owner' | 'self'
export const METHODS_MAX = 600
export const METHOD_WHY_MAX_CHARS = 200
export const METHOD_TEXT_MAX_CHARS = 300
export const METHOD_NAME_MAX_CHARS = 60
export const SETUP_TEXT_MAX_CHARS = 1500

interface Common {
  /**
   * The key of this entry: part:plate, part:plate:Steel, thing:<the thing's key>, order, machine:x,y,z,
   * location:<name>, setup:<name>. Writing the same key changes the entry.
   */
  key: string
  by: MethodBy
  /** When it was decided (epoch ms). */
  at: number
  why: string
}

export interface PartMethod extends Common {
  kind: 'part'
  /** Ore dictionary prefix: plate, stick, screw, … */
  prefix: string
  /**
   * Applies only to this material (what follows the prefix in the ore dictionary name, such as Steel); absent means
   * the whole kind.
   */
  material?: string
  /** Which method: the name of a recipe page (such as the bending machine's). All pages of that name count. */
  way: string
  /** From which stock: another ore dictionary prefix (ingot). Absent means the recipe listed first for this method. */
  from?: string
}

/** Things treated as ready-made and not broken down further. */
export interface ReadyMethod extends Common {
  kind: 'ready'
  /**
   * How to match: prefix, an ore dictionary prefix (ingot covers ingotSteel, ingotCopper, …); ore, one ore dictionary
   * name; item, one item (any meta when absent).
   */
  match: 'prefix' | 'ore' | 'item'
  /** The prefix, the ore dictionary name, or the item's id. */
  text: string
  meta?: number
  /** What the item is called (its display name when this was written). */
  name?: string
}

/** Which of two methods to use when both take the same materials. */
export interface SameMethod extends Common {
  kind: 'same'
  /** Use this one (the name of a recipe page). */
  use: string
  /** Not this one. */
  over: string
  /** Applies only when the recipe of the use method needs no tools. */
  noTools?: true
}

/** The features of a recipe: it can be recognized even after its number changed. */
export interface RecipeMark {
  /** The number when this was written (tried first). */
  ref: number
  /** The recipe page's internal name and its name. */
  way: string
  wayName: string
  /** Ingredients and products: [the thing as written, amount], sorted. Fluids are [registry name, mB]. */
  in: [string, number][]
  out: [string, number][]
  fin: [string, number][]
  fout: [string, number][]
  /**
   * What it looked like when this was written (one line for people to read; once it is no longer valid, this sentence
   * is all that is left to see).
   */
  text: string
}

export interface ThingMethod extends Common {
  kind: 'thing'
  /** Which thing (TreeThing.key in material-tree.ts): ore:plateSteel, id/meta, fluid:registry name. */
  thing: string
  /** What it is called (its display name when this was written). */
  name: string
  recipe: RecipeMark
}

export interface OrderMethod extends Common {
  kind: 'order'
  /** Names of methods, the preferred ones first. */
  ways: string[]
}

export interface MethodPos {
  x: number
  y: number
  z: number
}

export interface MachineMethod extends Common, MethodPos {
  kind: 'machine'
  dim?: number
  /** What this machine is called (as seen when this was written). */
  name?: string
  /** What it is dedicated to. */
  does: string
  /** The input container and the output container. */
  feed?: MethodPos
  collect?: MethodPos
  /** What about it must not be touched. */
  keep?: string
}

/** A named spot in this world. */
export interface LocationMethod extends Common, MethodPos {
  kind: 'location'
  name: string
  dim: number
  /** The opposite corner, when the location is an area and not one block. */
  to?: MethodPos
  /** What is there, or what it is for: one line. */
  what: string
}

/** How one part of the base is arranged and run. */
export interface SetupMethod extends Common {
  kind: 'setup'
  name: string
  text: string
}

export type Method = PartMethod | ReadyMethod | SameMethod | ThingMethod | OrderMethod | MachineMethod | LocationMethod | SetupMethod

export const partKey = (prefix: string, material?: string): string => (material ? `part:${prefix}:${material}` : `part:${prefix}`)
export const thingKey = (thing: string): string => `thing:${thing}`
export const ORDER_KEY = 'order'
export const machineKey = (p: MethodPos): string => `machine:${p.x},${p.y},${p.z}`
export const readyKey = (text: string, meta?: number): string => `ready:${text}${meta !== undefined ? `/${meta}` : ''}`
/** Names are told apart without regard to case or surrounding space. */
const nameKey = (name: string): string => name.trim().replace(/\s+/g, ' ').toLowerCase()
export const locationKey = (name: string): string => `location:${nameKey(name)}`
export const setupKey = (name: string): string => `setup:${nameKey(name)}`
export const sameKey = (use: string, over: string): string => `same:${use}>${over}`

const KIND_ORDER: Record<Method['kind'], number> = { part: 0, ready: 1, same: 2, order: 3, thing: 4, machine: 5, location: 6, setup: 7 }

const pos = (v: unknown): MethodPos | undefined => (isRecord(v) && typeof v.x === 'number' && typeof v.y === 'number' && typeof v.z === 'number' ? { x: v.x, y: v.y, z: v.z } : undefined)
const pairs = (v: unknown): [string, number][] => (Array.isArray(v) ? v.filter((p): p is [string, number] => Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'number').map((p) => [p[0], p[1]]) : [])

/**
 * Reads back one entry from the file; unrecognizable ones are dropped (a file broken by hand-editing doesn't keep the
 * process from starting).
 */
function parse(raw: unknown): Method | undefined {
  if (!isRecord(raw) || typeof raw.key !== 'string') return undefined
  const common: Common = { key: raw.key, by: raw.by === 'owner' ? 'owner' : 'self', at: typeof raw.at === 'number' ? raw.at : 0, why: trimmedText(raw.why, METHOD_WHY_MAX_CHARS) }
  if (raw.kind === 'part' && typeof raw.prefix === 'string' && typeof raw.way === 'string') {
    return { ...common, kind: 'part', prefix: raw.prefix, way: raw.way, ...(typeof raw.material === 'string' && raw.material ? { material: raw.material } : {}), ...(typeof raw.from === 'string' && raw.from ? { from: raw.from } : {}) }
  }
  if (raw.kind === 'thing' && typeof raw.thing === 'string' && isRecord(raw.recipe) && typeof raw.recipe.ref === 'number' && typeof raw.recipe.way === 'string') {
    const r = raw.recipe
    return {
      ...common,
      kind: 'thing',
      thing: raw.thing,
      name: trimmedText(raw.name, 200),
      recipe: { ref: r.ref as number, way: r.way as string, wayName: trimmedText(r.wayName, 200), in: pairs(r.in), out: pairs(r.out), fin: pairs(r.fin), fout: pairs(r.fout), text: trimmedText(r.text, 2000) },
    }
  }
  if (raw.kind === 'ready' && typeof raw.text === 'string' && (raw.match === 'prefix' || raw.match === 'ore' || raw.match === 'item')) {
    return { ...common, kind: 'ready', match: raw.match, text: raw.text, ...(typeof raw.meta === 'number' ? { meta: raw.meta } : {}), ...(typeof raw.name === 'string' && raw.name ? { name: trimmedText(raw.name, 200) } : {}) }
  }
  if (raw.kind === 'same' && typeof raw.use === 'string' && typeof raw.over === 'string') return { ...common, kind: 'same', use: raw.use, over: raw.over, ...(raw.noTools === true ? { noTools: true as const } : {}) }
  if (raw.kind === 'order' && Array.isArray(raw.ways)) return { ...common, kind: 'order', key: ORDER_KEY, ways: raw.ways.filter((w): w is string => typeof w === 'string' && w.trim().length > 0) }
  const at = pos(raw)
  if (raw.kind === 'machine' && at && typeof raw.does === 'string') {
    const feed = pos(raw.feed)
    const collect = pos(raw.collect)
    return {
      ...common,
      kind: 'machine',
      ...at,
      does: trimmedText(raw.does, METHOD_TEXT_MAX_CHARS),
      ...(typeof raw.dim === 'number' ? { dim: raw.dim } : {}),
      ...(typeof raw.name === 'string' && raw.name ? { name: trimmedText(raw.name, 200) } : {}),
      ...(feed ? { feed } : {}),
      ...(collect ? { collect } : {}),
      ...(trimmedText(raw.keep, METHOD_TEXT_MAX_CHARS) ? { keep: trimmedText(raw.keep, METHOD_TEXT_MAX_CHARS) } : {}),
    }
  }
  const name = trimmedText(raw.name, METHOD_NAME_MAX_CHARS)
  if (raw.kind === 'location' && at && name && typeof raw.dim === 'number') {
    const to = pos(raw.to)
    return { ...common, kind: 'location', key: locationKey(name), name, ...at, dim: raw.dim, ...(to ? { to } : {}), what: trimmedText(raw.what, METHOD_TEXT_MAX_CHARS) }
  }
  if (raw.kind === 'setup' && name && typeof raw.text === 'string' && raw.text.trim()) return { ...common, kind: 'setup', key: setupKey(name), name, text: trimmedText(raw.text, SETUP_TEXT_MAX_CHARS) }
  return undefined
}

/**
 * How far a position is from an entry that has a place, in blocks (0 inside an area); undefined for an entry without
 * a place, or one known to be in another dimension. A machine recorded without a dimension counts as being in any.
 */
export function distanceTo(m: Method, p: MethodPos, dim?: number): number | undefined {
  if (m.kind !== 'location' && m.kind !== 'machine') return undefined
  if (dim !== undefined && m.dim !== undefined && m.dim !== dim) return undefined
  const far = m.kind === 'location' && m.to ? m.to : m
  const axis = (a: number, b: number, v: number): number => Math.max(Math.min(a, b) - v, 0, v - Math.max(a, b))
  return Math.hypot(axis(m.x, far.x, p.x), axis(m.y, far.y, p.y), axis(m.z, far.z, p.z))
}

/** The file may be shared by the brains of a squad: it is read again whenever another process has written it. */
export class MethodStore {
  private readonly file: string
  private entries = new Map<string, Method>()
  /** The file's state when it was last read or written here. */
  private stamp = ''

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'methods.json')
    this.refresh()
  }

  private fileStamp(): string {
    const s = fs.statSync(this.file, { throwIfNoEntry: false })
    return s ? `${s.ino} ${s.mtimeMs} ${s.size}` : ''
  }

  private refresh(): void {
    const stamp = this.fileStamp()
    if (stamp === this.stamp) return
    this.stamp = stamp
    this.entries = new Map()
    const raw = readJson(this.file)
    if (isRecord(raw) && Array.isArray(raw.entries)) {
      for (const item of raw.entries) {
        const entry = parse(item)
        if (entry) this.entries.set(entry.key, entry)
      }
    }
  }

  /**
   * All entries: kinds of parts, treated as ready-made, preferences for the same materials, the overall order,
   * specific things, machines, locations, setups; within each kind, the ones recorded first come first.
   */
  list(): Method[] {
    this.refresh()
    return this.sorted()
  }

  private sorted(): Method[] {
    return [...this.entries.values()].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.at - b.at || a.key.localeCompare(b.key))
  }

  get(key: string): Method | undefined {
    this.refresh()
    return this.entries.get(key)
  }

  /**
   * Records an entry, replacing an old one with the same key. Throws when it is full (METHODS_MAX) and this isn't a
   * change to an old one.
   */
  set(entry: Method): void {
    this.refresh()
    if (!this.entries.has(entry.key) && this.entries.size >= METHODS_MAX) throw new Error(`the base's methods are full (${METHODS_MAX} entries): remove one that is no longer true first`)
    this.entries.set(entry.key, entry)
    this.save()
  }

  remove(key: string): boolean {
    this.refresh()
    if (!this.entries.delete(key)) return false
    this.save()
    return true
  }

  thingFor(thing: string): ThingMethod | undefined {
    const entry = this.get(thingKey(thing))
    return entry?.kind === 'thing' ? entry : undefined
  }

  order(): OrderMethod | undefined {
    const entry = this.get(ORDER_KEY)
    return entry?.kind === 'order' ? entry : undefined
  }

  machineAt(p: MethodPos): MachineMethod | undefined {
    const entry = this.get(machineKey(p))
    return entry?.kind === 'machine' ? entry : undefined
  }

  private save(): void {
    writeJsonAtomic(this.file, { version: 1, entries: this.sorted() })
    this.stamp = this.fileStamp()
  }
}
