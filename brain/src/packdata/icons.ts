// The atlas of item icons: several large images under icons/ in the packdata (icons-000.png …), each a grid with one
// item's icon per cell (rendered by the real client), plus a description file, icons.json. The panel's inventory uses
// it; the brain doesn't decode these images itself, it just hands the files to the panel unchanged and tells it the
// index of each item's icon.
//
// icons.json:
//   { "format": 1, "generatedAt": "…", "cell": 32, "columns": 64, "rows": 64, "count": 63676,
//     "itemsSha1": "…", "files": ["icons-000.png", …], "missing": [726, 727, 941], … }
// - Icon n belongs to the item on line n of items.jsonl (counted from 0).
// - One image is columns × rows cells: icon n is in image floor(n / (columns*rows)), at cell i = n % (columns*rows)
//   in it, whose top left corner is x = (i % columns) * cell, y = floor(i / columns) * cell.
// - missing: indices of icons that came out empty (things like "air" that can't be seen anyway); the panel draws a
//   substitute for them.
// - count should equal the number of lines in items.jsonl, and itemsSha1 is the SHA-1 of "<id>/<meta>\n" for every
//   line, concatenated: a mismatch means the atlas and the item table aren't from the same export and every icon
//   would be shifted, so it is treated as having no icons.
//
// Without this data (the directory is missing, a file is missing, or it doesn't match) undefined is returned and the
// panel draws a substitute (the block texture, or a color swatch with a letter).

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { listOf, number } from '../fields.ts'
import { counted, isRecord, isWhole } from '../util.ts'
import { attempt, readText } from './load.ts'
import { ANY_META } from './recipes.ts'
import { loadSqliteIconsFromDir } from './sqlite.ts'

export interface ItemIcons {
  /** The icons/ directory. */
  dir: string
  /** Side length of a cell (pixels). */
  cell: number
  /** Cells per row, and rows, in one image. */
  columns: number
  rows: number
  /** The file of each image (absolute paths), in order. */
  files: string[]
  /** How many icons in total (including those that came out empty). */
  count: number
  /**
   * The version of this atlas (time of generation). The panel includes it in the URL, so that after regeneration the
   * browser doesn't go on using the old one.
   */
  version: string
  /**
   * Modification time of icons.json when it was read (ms). If it changes later, the atlas was exported again while
   * the brain was running: the line numbers no longer match and it can't be used any more.
   */
  loadedMtimeMs?: number
  /** Backing manifest/database file checked by itemIconsStillValid (defaults to icons/icons.json). */
  sourceFile?: string
  /** Read sheet `n` PNG bytes directly (SQLite mode composes sheets on demand from images.sqlite). */
  readSheet?(n: number): Buffer | undefined
  /** Close any backing database handle held by this icon source. */
  close?(): void
  /**
   * The index of an item's icon; undefined when there is none.
   * When id/meta isn't found (see "Item icons" in docs/PACKDATA.md): use the line with meta 0 of this id (tools and
   * armor with durability, where meta is the durability worn off), failing that the line for any meta (32767),
   * failing that the first line of this id.
   * Items told apart only by attached data (Tinkers' tools, GregTech tools) get the look of the one this id has in
   * the item table, so the colors are off when the material differs.
   */
  indexOf(id: string, meta?: number): number | undefined
  /** Which icon a fluid has, by its registry name; absent when this source has only item icons. */
  indexOfFluid?(fluid: string): number | undefined
}

/** Which item each line of items.jsonl is, by line number (counted from 0, blank lines not counted). */
export interface ItemLines {
  /** "id/meta" → line number (the first when the same id/meta appears twice). */
  byKey: Map<string, number>
  /** id → the number of its first line. */
  first: Map<string, number>
  count: number
  /** SHA-1 of "<id>/<meta>\n" for every line, concatenated. */
  sha1: string
}

export function itemLines(itemsJsonl: string): ItemLines {
  const byKey = new Map<string, number>()
  const first = new Map<string, number>()
  const hash = crypto.createHash('sha1')
  let n = 0
  for (const line of itemsJsonl.split('\n')) {
    if (line.trim().length === 0) continue
    const at = n++
    let id = ''
    let meta = 0
    try {
      const row: unknown = JSON.parse(line)
      if (isRecord(row)) {
        if (typeof row.id === 'string') id = row.id
        if (typeof row.meta === 'number') meta = row.meta
      }
    } catch {
      /* A bad line takes up a line number too */
    }
    hash.update(`${id}/${meta}\n`)
    if (id.length === 0) continue
    const key = `${id}/${meta}`
    if (!byKey.has(key)) byKey.set(key, at)
    if (!first.has(id)) first.set(id, at)
  }
  return { byKey, first, count: n, sha1: hash.digest('hex') }
}

/** A reader for the sizes a picture index gives: whole numbers from 1 to a maximum, or an Error that names the file. */
export const sizesOf =
  (file: string, raw: Record<string, unknown>) =>
  (what: string, max: number): number => {
    const v = raw[what]
    if (!isWhole(v) || v < 1 || v > max) throw new Error(`the ${what} of ${file} is wrong`)
    return v
  }

/**
 * Contents of icons.json + the lines of the item table → the atlas. Throws an Error (with a message for people to
 * read) when they don't match.
 */
export function parseItemIcons(raw: unknown, dir: string, lines: ItemLines): ItemIcons {
  if (!isRecord(raw)) throw new Error('icons.json is not a JSON object')
  if (raw.format !== undefined && raw.format !== 1) throw new Error(`icons.json is in format version ${String(raw.format)}, but this brain reads only version 1`)
  const size = sizesOf('icons.json', raw)
  const cell = size('cell', 256)
  const columns = size('columns', 1024)
  const rows = size('rows', 1024)
  const count = size('count', 16 * 1024 * 1024)
  if (!Array.isArray(raw.files) || raw.files.length === 0) throw new Error('icons.json has no files')
  const files = raw.files.map((name): string => {
    // Only plain file names directly in the icons/ directory are accepted
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+\.png$/.test(name) || name.startsWith('.')) throw new Error(`the files of icons.json have a name that is not understood: ${String(name).slice(0, 60)}`)
    return path.join(dir, name)
  })
  if (count > files.length * columns * rows) throw new Error(`icons.json says there are ${count} icons, more than ${counted(files.length, 'sheet holds', 'sheets hold')}`)
  if (count !== lines.count) throw new Error(`the atlas has ${count} icons and the item table (items.jsonl) ${lines.count} lines: they are not from the same export`)
  if (typeof raw.itemsSha1 === 'string' && raw.itemsSha1.length > 0 && raw.itemsSha1.toLowerCase() !== lines.sha1) throw new Error('the atlas does not match the item table (items.jsonl): itemsSha1 differs, so they are not from the same export')
  const missing = new Set<number>(listOf(number)(raw.missing))
  // When rendering ran out of time: nothing from this index on was drawn
  const cutShort = isWhole(raw.cutShort) && raw.cutShort >= 0 ? raw.cutShort : count
  const drawn = (n: number | undefined): number | undefined => (n === undefined || n >= count || n >= cutShort || missing.has(n) ? undefined : n)

  return {
    dir,
    cell,
    columns,
    rows,
    files,
    count,
    version: typeof raw.generatedAt === 'string' ? raw.generatedAt : String(count),
    // For tools and armor with durability, meta is the durability worn off, and the table only has the line with
    // meta 0
    indexOf: (id, meta = 0) =>
      drawn(lines.byKey.get(`${id}/${meta}`)) ?? drawn(lines.byKey.get(`${id}/0`)) ?? drawn(lines.byKey.get(`${id}/${ANY_META}`)) ?? drawn(lines.first.get(id)),
  }
}

/**
 * Reads icons/ under the packdata directory. Returns undefined when it is missing, can't be read or doesn't match the
 * item table, with the reason going to log. The images themselves aren't read, only checked for existence.
 */
export function loadItemIcons(packdataDir: string, log: (message: string) => void = () => {}): ItemIcons | undefined {
  if (fs.existsSync(path.join(packdataDir, 'images.sqlite'))) {
    return loadSqliteIconsFromDir(packdataDir, log)
  }
  const fallback = "the panel's inventory draws items another way (block textures, or a colored square with a letter)"
  const dir = path.join(packdataDir, 'icons')
  return attempt(log, (error) => `The item icons cannot be used (${error}); ${fallback}.`, () => {
    const manifest = readText(path.join(dir, 'icons.json'))
    if (manifest === undefined) return `No item icons (icons/icons.json); ${fallback}.`
    const items = readText(path.join(packdataDir, 'items.jsonl'))
    if (items === undefined) return `There are item icons but no item table (items.jsonl), so which icon is which item is not known; ${fallback}.`
    const icons = parseItemIcons(JSON.parse(manifest), dir, itemLines(items))
    icons.loadedMtimeMs = fs.statSync(path.join(dir, 'icons.json')).mtimeMs
    const gone = icons.files.filter((file) => !fs.existsSync(file))
    if (gone.length > 0) return `The item icons lack ${counted(gone.length, 'sheet')} (the first is ${path.basename(gone[0]!)}); ${fallback}.`
    log(`Item icons: ${icons.count} (${icons.cell} pixels each, ${counted(icons.files.length, 'sheet')}).`)
    return icons
  })
}

/**
 * Whether this atlas is still the one that was read: icons.json hasn't been replaced. Atlases are exported as a
 * complete set, and the number and order of lines in the item table change a little every time, so after a
 * replacement the "which item has which index" in memory no longer matches the images on disk; no icon is better than
 * a wrong one. Only the file's modification time is checked, nothing is reread.
 */
export function itemIconsStillValid(icons: ItemIcons): boolean {
  if (icons.loadedMtimeMs === undefined) return true
  try {
    const file = icons.sourceFile ?? path.join(icons.dir, 'icons.json')
    return fs.statSync(file).mtimeMs === icons.loadedMtimeMs
  } catch {
    return false
  }
}
