// Reading the flat packdata files.

import fs from 'node:fs'
import { errorText } from '../util.ts'

/** Returns undefined when the file doesn't exist; other read errors are thrown as usual. */
export function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (e) {
    if (['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) return undefined
    throw e
  }
}

/**
 * A file with one JSON value per line: the lines that could be recognized, and the number of those that couldn't.
 * Undefined when the file doesn't exist.
 */
export function readJsonLines<T>(file: string, parse: (raw: unknown) => T | undefined): { rows: T[]; bad: number } | undefined {
  const content = readText(file)
  if (content === undefined) return undefined
  const rows: T[] = []
  let bad = 0
  for (const line of content.split('\n')) {
    if (line.trim().length === 0) continue
    let row: T | undefined
    try {
      row = parse(JSON.parse(line))
    } catch {
      row = undefined
    }
    if (row === undefined) bad++
    else rows.push(row)
  }
  return { rows, bad }
}

export type Log = (message: string) => void

/**
 * Loads one part of the packdata. `load` gives the part, or why there is none; a part that can't be read is worded
 * by `unreadable`. The reason goes to log and the part counts as absent.
 */
export function attempt<T extends object>(log: Log, unreadable: (error: string) => string, load: () => T | string | undefined): T | undefined {
  try {
    const loaded = load()
    if (typeof loaded !== 'string') return loaded
    log(loaded)
  } catch (e) {
    log(unreadable(errorText(e)))
  }
  return undefined
}
