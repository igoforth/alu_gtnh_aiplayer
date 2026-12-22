// The brain's version. A packaged brain (`pnpm dist`) carries it in a VERSION file next to src/; a working tree
// has no such file and reports the development version.

import fs from 'node:fs'
import path from 'node:path'

export const DEVELOPMENT_VERSION = '0.1.0'
export const VERSION_FILE = path.join(import.meta.dirname, '..', 'VERSION')

export function brainVersion(file: string = VERSION_FILE): string {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return DEVELOPMENT_VERSION
  }
  return text.trim() || DEVELOPMENT_VERSION
}

export const VERSION = brainVersion()
