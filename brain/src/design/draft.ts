// Blueprint drafts: buildings it designed by writing a program, not yet sent to the game. A draft is just a box in
// which every position is either empty or one kind of block (registry name + meta).
// Drafts are kept in the brain's data directory; only once the owner has looked and agreed is one converted to
// .schematic and sent to the body (see schematic.ts).
//
// The program runs in the sandbox and what it hands over can't be trusted: parseDraft treats it as arbitrary JSON and
// checks every item, and only what passes is a Draft.

import { isRecord } from '../util.ts'
import { kindKey } from '../render/looks.ts'

/** A kind of block. */
export interface DraftKind {
  id: string
  /** 0–15. */
  meta: number
}

export interface Draft {
  name: string
  /**
   * x runs west to east (east is positive), y is height, z runs north to south (south is positive). They map one to
   * one to Schematica's Width / Height / Length.
   */
  size: { x: number; y: number; z: number }
  /** A number n in a cell (n ≥ 1) means kinds[n - 1]. */
  kinds: DraftKind[]
  /** One number per cell: cells[x + (y * size.z + z) * size.x]; 0 is empty. Same order as in a .schematic file. */
  cells: Uint16Array
}

/** The form used for saving and transfer: cells are compressed to "index, run length, index, run length, …". */
export interface StoredDraft {
  name: string
  size: { x: number; y: number; z: number }
  /** "registry name" or "registry name/meta". */
  kinds: string[]
  runs: number[]
}

export const DRAFT_NAME_MAX_CHARS = 60
/** The world is only 256 high; 256 along x and z is already as wide as four 64×64 blueprint tasks. */
export const DRAFT_MAX_SIDE = 256
export const DRAFT_MAX_CELLS = 2_000_000
/** In a .schematic, a block (regardless of meta) takes one 12-bit numeric id, with 0 reserved for air. */
export const DRAFT_MAX_BLOCK_IDS = 4095
export const DRAFT_MAX_KINDS = 8000

/** The draft is invalid: the message is for the model that wrote the program (English) and tells it what is wrong. */
export class DraftError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DraftError'
  }
}

/**
 * A draft's name is also the blueprint's name once published and the name of the saved file: it can't contain a path
 * or characters Windows forbids in file names, and can't start with a dot.
 * The same rules as the panel's and the body's for blueprint names.
 */
export function isValidDraftName(name: string): boolean {
  return (
    name.length > 0 &&
    name.length <= DRAFT_NAME_MAX_CHARS &&
    name === name.trim() &&
    !name.startsWith('.') &&
    !name.includes('..') &&
    !/[/\\:*?"<>|\u0000-\u001f]/.test(name)
  )
}

/** "minecraft:wool/14" → { id, meta }. Returns undefined when written wrongly. */
export function parseKind(text: string): DraftKind | undefined {
  const m = /^([^/\s][^/]*:[^/]*[^/\s])(?:\/(\d{1,2}))?$/.exec(text)
  if (!m || m[1]!.length > 200 || /[\u0000-\u001f]/.test(m[1]!)) return undefined
  const meta = m[2] === undefined ? 0 : Number(m[2])
  return meta <= 15 ? { id: m[1]!, meta } : undefined
}

/**
 * { id, meta } → "minecraft:wool/14"; meta 0 is left out (the same function the drawing side uses to identify
 * blocks).
 */
export { kindKey }

function side(v: unknown, axis: string, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new DraftError(`the ${axis} size must be a whole number of at least 1`)
  if (v > max) throw new DraftError(`the ${axis} size is ${v}; the most a blueprint can be is ${max}`)
  return v
}

/**
 * Checks an untrusted draft (handed over by a program in the sandbox, or read back from disk). Throws a DraftError
 * when it is invalid.
 */
export function parseDraft(raw: unknown): Draft {
  if (!isRecord(raw)) throw new DraftError('the draft is not an object')
  const name = typeof raw.name === 'string' ? raw.name : ''
  if (!isValidDraftName(name)) {
    throw new DraftError(
      `"${name.slice(0, 80)}" cannot be a draft name: 1 to ${DRAFT_NAME_MAX_CHARS} characters, not starting with a dot, without / \\ : * ? " < > | or line breaks`,
    )
  }
  const s = isRecord(raw.size) ? raw.size : {}
  const size = { x: side(s.x, 'x', DRAFT_MAX_SIDE), y: side(s.y, 'y', DRAFT_MAX_SIDE), z: side(s.z, 'z', DRAFT_MAX_SIDE) }
  const volume = size.x * size.y * size.z
  if (volume > DRAFT_MAX_CELLS) throw new DraftError(`the blueprint has ${volume} cells; the most is ${DRAFT_MAX_CELLS}`)

  if (!Array.isArray(raw.kinds) || raw.kinds.length > DRAFT_MAX_KINDS) throw new DraftError(`the draft uses too many kinds of block (at most ${DRAFT_MAX_KINDS})`)
  const kinds: DraftKind[] = []
  const seen = new Set<string>()
  for (const text of raw.kinds) {
    const kind = typeof text === 'string' ? parseKind(text) : undefined
    if (!kind) throw new DraftError(`${JSON.stringify(text).slice(0, 80)} is not a block: write a registry name such as "minecraft:planks", or "minecraft:wool/14" for meta 14 (meta is 0 to 15)`)
    if (seen.has(kindKey(kind))) throw new DraftError(`the draft lists the block ${kindKey(kind)} twice`)
    seen.add(kindKey(kind))
    kinds.push(kind)
  }
  if (new Set(kinds.map((k) => k.id)).size > DRAFT_MAX_BLOCK_IDS) throw new DraftError(`the draft uses more than ${DRAFT_MAX_BLOCK_IDS} different blocks`)

  if (!Array.isArray(raw.runs) || raw.runs.length % 2 !== 0) throw new DraftError('the cells of the draft are missing')
  const cells = new Uint16Array(volume)
  let at = 0
  for (let i = 0; i < raw.runs.length; i += 2) {
    const index: unknown = raw.runs[i]
    const count: unknown = raw.runs[i + 1]
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index > kinds.length) throw new DraftError('a cell of the draft names a block the draft does not list')
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 1 || at + count > volume) throw new DraftError('the cells of the draft do not match its size')
    if (index !== 0) cells.fill(index, at, at + count)
    at += count
  }
  if (at !== volume) throw new DraftError('the cells of the draft do not match its size')
  return compact({ name, size, kinds, cells })
}

/**
 * Removes kinds of blocks no position uses (the program may have placed them and covered them all later) and treats
 * air as empty. Indices are renumbered accordingly.
 */
function compact(draft: Draft): Draft {
  const used = new Uint32Array(draft.kinds.length + 1)
  for (const cell of draft.cells) used[cell]!++
  const remap = new Uint16Array(draft.kinds.length + 1)
  const kinds: DraftKind[] = []
  draft.kinds.forEach((kind, i) => {
    if (used[i + 1] === 0 || kind.id === 'minecraft:air') return
    kinds.push(kind)
    remap[i + 1] = kinds.length
  })
  if (kinds.length === draft.kinds.length) return draft
  const cells = new Uint16Array(draft.cells.length)
  for (let i = 0; i < cells.length; i++) cells[i] = remap[draft.cells[i]!]!
  return { ...draft, kinds, cells }
}

export function storeDraft(draft: Draft): StoredDraft {
  const runs: number[] = []
  const cells = draft.cells
  for (let i = 0; i < cells.length; ) {
    let j = i + 1
    while (j < cells.length && cells[j] === cells[i]) j++
    runs.push(cells[i]!, j - i)
    i = j
  }
  return { name: draft.name, size: { ...draft.size }, kinds: draft.kinds.map(kindKey), runs }
}

/** How many positions in the draft have a block. */
export function blockCount(draft: Draft): number {
  let n = 0
  for (const cell of draft.cells) if (cell !== 0) n++
  return n
}

export interface Material extends DraftKind {
  count: number
}

/** The material list: how many of each kind of block, most numerous first. */
export function materialsOf(draft: Draft): Material[] {
  const counts = new Uint32Array(draft.kinds.length + 1)
  for (const cell of draft.cells) counts[cell]!++
  return draft.kinds
    .map((kind, i) => ({ ...kind, count: counts[i + 1]! }))
    .filter((m) => m.count > 0)
    .sort((a, b) => b.count - a.count || kindKey(a).localeCompare(kindKey(b)))
}

/** The index at (x, y, z) in the draft (0 is empty). */
export function cellAt(draft: Draft, x: number, y: number, z: number): number {
  return draft.cells[x + (y * draft.size.z + z) * draft.size.x]!
}
