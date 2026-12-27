// Item icons: the pictures images.sqlite holds of every item (rendered by the real client) and fluid. The panel's
// inventory draws them. They are handed out as sheets, each a grid with one icon per cell, put together from the
// database when the panel asks for one:
// - one sheet is columns × rows cells: icon n is in sheet floor(n / (columns*rows)), at cell i = n % (columns*rows)
//   in it, whose top left corner is x = (i % columns) * cell, y = floor(i / columns) * cell.
//
// Without this data undefined is returned and the panel draws a substitute (the block texture, or a color swatch with
// a letter).

import fs from 'node:fs'
import path from 'node:path'
import { loadSqliteIconsFromDir } from './sqlite.ts'

export interface ItemIcons {
  /** Side length of a cell (pixels). */
  cell: number
  /** Cells per row, and rows, in one sheet. */
  columns: number
  rows: number
  /** How many sheets there are. */
  sheets: number
  /** How many icons in total. */
  count: number
  /**
   * What tells this set of icons from another. The panel includes it in the URL, so that with a new dataset the
   * browser doesn't go on using the old one.
   */
  version: string
  /** The images.sqlite the icons come from. */
  sourceFile: string
  /**
   * Modification time of sourceFile when it was opened (ms). If it changes later, the dataset was replaced while the
   * brain was running: the indices no longer match and it can't be used any more.
   */
  loadedMtimeMs?: number
  /** Sheet `n` as a PNG; undefined when there is no such sheet. */
  readSheet(n: number): Buffer | undefined
  /** Closes the database behind these icons, when they hold one of their own. */
  close?(): void
  /**
   * The index of an item's icon; undefined when there is none.
   * When id/meta isn't found: the icon with meta 0 of this id (tools and armor with durability, where meta is the
   * durability worn off), failing that the one for any meta (32767), failing that the first of this id.
   * Items told apart only by attached data (Tinkers' tools, GregTech tools) get the look of one stack of that id, so
   * the colors are off when the material differs.
   */
  indexOf(id: string, meta?: number): number | undefined
  /** Which icon a fluid has, by its registry name. */
  indexOfFluid(fluid: string): number | undefined
}

/**
 * Opens images.sqlite under the packdata directory for its item icons. Returns undefined when it is missing, can't be
 * read or has none, with the reason going to log.
 */
export function loadItemIcons(packdataDir: string, log: (message: string) => void = () => {}): ItemIcons | undefined {
  if (fs.existsSync(path.join(packdataDir, 'images.sqlite'))) return loadSqliteIconsFromDir(packdataDir, log)
  log(`No item icons (${packdataDir} has no images.sqlite); the panel's inventory draws items another way (block textures, or a colored square with a letter).`)
  return undefined
}

/**
 * Whether these icons are still the ones that were read: images.sqlite hasn't been replaced. With another dataset the
 * "which item has which index" in memory no longer matches the pictures on disk; no icon is better than a wrong one.
 * Only the file's modification time is checked, nothing is reread.
 */
export function itemIconsStillValid(icons: ItemIcons): boolean {
  if (icons.loadedMtimeMs === undefined) return true
  try {
    return fs.statSync(icons.sourceFile).mtimeMs === icons.loadedMtimeMs
  } catch {
    return false
  }
}
