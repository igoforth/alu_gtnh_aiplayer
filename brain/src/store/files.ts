// Common parts of writing to disk: directories 700, files 600, and writes go to a temporary file first and are then
// renamed.

import fs from 'node:fs'
import path from 'node:path'
import { fields, finite, listOf, withDefault } from '../fields.ts'
import { isRecord } from '../util.ts'

export const DIR_MODE = 0o700
export const FILE_MODE = 0o600

/** Creates a directory and tightens its mode to 700 (existing directories are changed too). */
export function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: DIR_MODE })
  try {
    fs.chmodSync(dir, DIR_MODE)
  } catch {
    /* Can't be changed when we aren't the owner; left to the user */
  }
}

/**
 * Writes a temporary file, flushes it to disk and then renames it. Without the flush the rename could reach the disk
 * before the data, and after a power failure or a VM being shut off an empty file would remain, which readJson would
 * move away as broken and treat as empty (config and keys would be gone).
 */
export function writeFileAtomic(file: string, content: string | Uint8Array): void {
  ensureDir(path.dirname(file))
  const tmp = `${file}.${process.pid}.${Date.now().toString(36)}.tmp`
  try {
    const fd = fs.openSync(tmp, 'w', FILE_MODE)
    try {
      fs.writeFileSync(fd, content)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.chmodSync(tmp, FILE_MODE)
    fs.renameSync(tmp, file)
  } catch (e) {
    fs.rmSync(tmp, { force: true })
    throw e
  }
}

export function writeJsonAtomic(file: string, data: unknown): void {
  writeFileAtomic(file, `${JSON.stringify(data, null, 2)}\n`)
}

/**
 * Reads JSON; returns undefined when the file doesn't exist. When the content is broken, the bad file is renamed and
 * kept and undefined is returned, so the process can still start.
 */
export function readJson(file: string): unknown {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
  try {
    return JSON.parse(text)
  } catch {
    const backup = `${file}.corrupt-${Date.now()}`
    try {
      fs.renameSync(file, backup)
      console.error(`[store] ${file} is not valid JSON: renamed it to ${backup} and treating it as empty`)
    } catch {
      /* ignore */
    }
    return undefined
  }
}

/** What a file looks like now: it differs once another process has written it; an empty string when there is no file. */
export function fileStamp(file: string): string {
  const s = fs.statSync(file, { throwIfNoEntry: false })
  return s ? `${s.ino} ${s.mtimeMs} ${s.size}` : ''
}

/** The entries of `key` in a JSON file that a reader recognizes, and the next number the file gives out (1 when it has none). */
export function readNumbered<T>(file: string, key: string, read: (raw: unknown) => T | undefined): { items: T[]; nextId: number } {
  const raw = readJson(file)
  return fields({ items: listOf(read), nextId: withDefault(finite, 1) })(isRecord(raw) ? { items: raw[key], nextId: raw.nextId } : {})
}

export function appendLine(file: string, line: string): void {
  ensureDir(path.dirname(file))
  const existed = fs.existsSync(file)
  fs.appendFileSync(file, `${line}\n`, { mode: FILE_MODE })
  if (!existed) fs.chmodSync(file, FILE_MODE)
}
