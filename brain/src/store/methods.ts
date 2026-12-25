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

import path from 'node:path'
import { flag, listOf, needed, number, oneOf, record, string, text, withDefault, words } from '../fields.ts'
import { fileStamp, readNumbered, writeJsonAtomic } from './files.ts'
import { defined, isRecord, stringsOf, trimmedText } from '../util.ts'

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

const readPos: (raw: unknown) => MethodPos | undefined = record({ x: needed(number), y: needed(number), z: needed(number) })
const readPairs = listOf((p): [string, number] | undefined => (Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'number' ? [p[0], p[1]] : undefined))
const upTo = (max: number) => (raw: unknown): string => trimmedText(raw, max)
const name = (raw: unknown): string | undefined => (text(raw) ? trimmedText(raw, 200) : undefined)

const readCommon = record({ key: needed(string), by: (raw): MethodBy => (raw === 'owner' ? 'owner' : 'self'), at: withDefault(number, 0), why: upTo(METHOD_WHY_MAX_CHARS) })

const readRecipe: (raw: unknown) => RecipeMark | undefined = record({
  ref: needed(number),
  way: needed(string),
  wayName: upTo(200),
  in: readPairs,
  out: readPairs,
  fin: readPairs,
  fout: readPairs,
  text: upTo(2000),
})

/** What each kind of entry holds besides what they have in common. */
const KINDS: { [K in Method['kind']]: (raw: unknown) => Omit<Extract<Method, { kind: K }>, keyof Common> | undefined } = {
  part: record({ kind: needed(oneOf('part')), prefix: needed(string), way: needed(string), material: text, from: text }),
  thing: record({ kind: needed(oneOf('thing')), thing: needed(string), name: upTo(200), recipe: needed(readRecipe) }),
  ready: record({ kind: needed(oneOf('ready')), match: needed(oneOf('prefix', 'ore', 'item')), text: needed(string), meta: number, name }),
  same: record({ kind: needed(oneOf('same')), use: needed(string), over: needed(string), noTools: flag }),
  order: record({ kind: needed(oneOf('order')), ways: needed((raw) => (Array.isArray(raw) ? stringsOf(raw).filter((way) => way.trim().length > 0) : undefined)) }),
  machine: record({
    kind: needed(oneOf('machine')),
    x: needed(number),
    y: needed(number),
    z: needed(number),
    does: needed((raw) => (typeof raw === 'string' ? trimmedText(raw, METHOD_TEXT_MAX_CHARS) : undefined)),
    dim: number,
    name,
    feed: readPos,
    collect: readPos,
    keep: words(METHOD_TEXT_MAX_CHARS),
  }),
  location: record({
    kind: needed(oneOf('location')),
    name: needed(words(METHOD_NAME_MAX_CHARS)),
    x: needed(number),
    y: needed(number),
    z: needed(number),
    dim: needed(number),
    to: readPos,
    what: upTo(METHOD_TEXT_MAX_CHARS),
  }),
  setup: record({ kind: needed(oneOf('setup')), name: needed(words(METHOD_NAME_MAX_CHARS)), text: needed(words(SETUP_TEXT_MAX_CHARS)) }),
}

/**
 * Reads back one entry from the file; unrecognizable ones are dropped (a file broken by hand-editing doesn't keep the
 * process from starting).
 */
function parse(raw: unknown): Method | undefined {
  const common = readCommon(raw)
  const kind = isRecord(raw) && typeof raw.kind === 'string' && Object.hasOwn(KINDS, raw.kind) ? (raw.kind as Method['kind']) : undefined
  const own = kind && KINDS[kind](raw)
  // These are kept under the key their content gives, whatever the file says
  const key = own && (own.kind === 'order' ? ORDER_KEY : own.kind === 'location' ? locationKey(own.name) : own.kind === 'setup' ? setupKey(own.name) : undefined)
  return common && own ? ({ ...common, ...own, ...defined({ key }) } as Method) : undefined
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

  private refresh(): void {
    const stamp = fileStamp(this.file)
    if (stamp === this.stamp) return
    this.stamp = stamp
    this.entries = new Map(readNumbered(this.file, 'entries', parse).items.map((entry) => [entry.key, entry]))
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
    this.stamp = fileStamp(this.file)
  }
}
