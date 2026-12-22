// Two things in the data directory that belong to "making its own designs":
//   drafts/<name>.json   blueprint drafts: buildings it designed by writing a program, not yet sent to the game
//   images/<name>.png    images the owner uploaded on the panel; the <name>.rgba next to each holds the decoded
//   pixels, which is what programs in the sandbox read
// i18n-domain: server

import fs from 'node:fs'
import path from 'node:path'
import { N_, TextError } from '../i18n/index.ts'
import type { Vars } from '../i18n/index.ts'
import { FILE_MODE, ensureDir, writeFileAtomic } from '../store/files.ts'
import { blockCount, parseDraft, storeDraft } from './draft.ts'
import type { Draft, StoredDraft } from './draft.ts'
import { PngError, decodePng } from './png.ts'
import type { DecodedImage } from './png.ts'

export const DRAFTS_MAX = 40
export const IMAGES_MAX = 30
export const IMAGE_NAME_MAX_CHARS = 40
/**
 * The longest side of an image. The panel already scales it down to this before uploading; pixel art needs nothing
 * larger.
 */
export const IMAGE_MAX_SIDE = 256
export const IMAGE_MAX_BYTES = 512 * 1024
/** At most this much of the program's source is kept in a draft. */
export const DRAFT_PROGRAM_MAX_CHARS = 20_000

/** Can't be saved, invalid name, or over a limit: the message is for the person at the panel (in their language). */
export class DesignStoreError extends TextError {
  constructor(key: string, vars?: Vars) {
    super(key, vars)
    this.name = 'DesignStoreError'
  }
}

export interface DraftSummary {
  name: string
  size: { x: number; y: number; z: number }
  /** Number of positions with a block. */
  blocks: number
  /** How many kinds of blocks are used. */
  kinds: number
  savedAt: number
}

export interface DraftRecord {
  draft: Draft
  savedAt: number
  /** The program that generated it. */
  program?: string
}

interface DraftFile extends StoredDraft {
  savedAt: number
  blocks: number
  program?: string
}

export class DraftStore {
  readonly dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  private file(name: string): string {
    return path.join(this.dir, `${name}.json`)
  }

  private read(file: string): DraftRecord | undefined {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>
      const record: DraftRecord = { draft: parseDraft(raw), savedAt: typeof raw.savedAt === 'number' ? raw.savedAt : 0 }
      if (typeof raw.program === 'string') record.program = raw.program
      return record
    } catch {
      return undefined // missing or broken: treat it as absent
    }
  }

  /** All drafts, newest first. */
  list(): DraftSummary[] {
    let names: string[]
    try {
      names = fs.readdirSync(this.dir)
    } catch {
      return []
    }
    const out: DraftSummary[] = []
    for (const entry of names) {
      if (!entry.endsWith('.json')) continue
      const record = this.read(path.join(this.dir, entry))
      // Ignore files whose name doesn't match the name inside (someone renamed them by hand)
      if (!record || `${record.draft.name}.json` !== entry) continue
      out.push({ name: record.draft.name, size: record.draft.size, blocks: blockCount(record.draft), kinds: record.draft.kinds.length, savedAt: record.savedAt })
    }
    return out.sort((a, b) => b.savedAt - a.savedAt || a.name.localeCompare(b.name))
  }

  get(name: string): DraftRecord | undefined {
    const record = this.read(this.file(name))
    return record && record.draft.name === name ? record : undefined
  }

  /**
   * Saves a draft, overwriting one of the same name. Throws a DesignStoreError when there are already DRAFTS_MAX
   * drafts and this is a new name.
   */
  save(draft: Draft, extra: { now: number; program?: string }): DraftSummary {
    const existing = this.list()
    if (!existing.some((d) => d.name === draft.name) && existing.length >= DRAFTS_MAX) {
      throw new DesignStoreError(N_('There are already {{max}} drafts: delete some you do not need first'), { max: DRAFTS_MAX })
    }
    const blocks = blockCount(draft)
    const file: DraftFile = { ...storeDraft(draft), savedAt: extra.now, blocks }
    if (extra.program !== undefined) file.program = extra.program.slice(0, DRAFT_PROGRAM_MAX_CHARS)
    ensureDir(this.dir)
    writeFileAtomic(this.file(draft.name), `${JSON.stringify(file)}\n`)
    return { name: draft.name, size: draft.size, blocks, kinds: draft.kinds.length, savedAt: extra.now }
  }

  remove(name: string): boolean {
    if (!this.get(name)) return false
    fs.rmSync(this.file(name), { force: true })
    return true
  }
}

export interface ImageInfo {
  name: string
  width: number
  height: number
  /** Size of the PNG file. */
  bytes: number
  uploadedAt: number
}

/**
 * An image's name is its file name (without the extension), and programs use it to refer to the image: letters,
 * digits, Chinese characters, underscores and hyphens, starting with a letter, digit or Chinese character.
 * Without dots, slashes and whitespace, a path built from it can't leave the image directory.
 */
export function isValidImageName(name: string): boolean {
  return name.length <= IMAGE_NAME_MAX_CHARS && /^[\p{L}\p{N}][\p{L}\p{N}_-]*$/u.test(name)
}

const RAW_MAGIC = 'RGBA'

export class ImageStore {
  readonly dir: string

  constructor(dir: string) {
    this.dir = dir
  }

  private pngFile(name: string): string {
    return path.join(this.dir, `${name}.png`)
  }

  private rawFile(name: string): string {
    return path.join(this.dir, `${name}.rgba`)
  }

  /**
   * Saves the decoded pixels: 4 bytes "RGBA", width and height in 4 bytes each (big-endian), then the pixels.
   * Programs in the sandbox read this and needn't decode the PNG.
   */
  private writeRaw(name: string, image: DecodedImage): void {
    const head = Buffer.alloc(12)
    head.write(RAW_MAGIC, 0, 'latin1')
    head.writeUInt32BE(image.width, 4)
    head.writeUInt32BE(image.height, 8)
    const tmp = `${this.rawFile(name)}.${process.pid}.tmp`
    fs.writeFileSync(tmp, Buffer.concat([head, image.rgba]), { mode: FILE_MODE })
    fs.renameSync(tmp, this.rawFile(name))
  }

  /**
   * All images, newest first. Also fills in missing pixel files along the way (for example when someone copied a PNG
   * straight into the directory).
   */
  list(): ImageInfo[] {
    let names: string[]
    try {
      names = fs.readdirSync(this.dir)
    } catch {
      return []
    }
    const out: ImageInfo[] = []
    for (const entry of names) {
      if (!entry.endsWith('.png')) continue
      const name = entry.slice(0, -'.png'.length)
      if (!isValidImageName(name)) continue
      try {
        const stat = fs.statSync(this.pngFile(name))
        if (stat.size > IMAGE_MAX_BYTES) continue
        const png = fs.readFileSync(this.pngFile(name))
        // Width and height are right in the file header: after the 8-byte signature and the 8-byte chunk header
        if (png.length < 24) continue
        let width = png.readUInt32BE(16)
        let height = png.readUInt32BE(20)
        if (width > IMAGE_MAX_SIDE || height > IMAGE_MAX_SIDE) continue
        if (!fs.existsSync(this.rawFile(name))) {
          const image = decodePng(png, { maxPixels: IMAGE_MAX_SIDE * IMAGE_MAX_SIDE })
          this.writeRaw(name, image)
          width = image.width
          height = image.height
        }
        out.push({ name, width, height, bytes: stat.size, uploadedAt: Math.round(stat.mtimeMs) })
      } catch {
        /* Images that can't be read aren't listed */
      }
    }
    return out.sort((a, b) => b.uploadedAt - a.uploadedAt || a.name.localeCompare(b.name))
  }

  /**
   * Saves an image (overwriting one of the same name). Throws a DesignStoreError when it isn't a readable PNG, is too
   * large, has an invalid name, or the store is full.
   */
  save(name: string, png: Buffer): ImageInfo {
    if (!isValidImageName(name)) {
      throw new DesignStoreError(N_('An image name can only have letters, digits, Chinese characters, underscores and hyphens, starts with a letter, a digit or a Chinese character, and is at most {{max}} characters long'), { max: IMAGE_NAME_MAX_CHARS })
    }
    if (png.length > IMAGE_MAX_BYTES) throw new DesignStoreError(N_('This image is {{size}} KiB; the most is {{max}} KiB'), { size: Math.ceil(png.length / 1024), max: IMAGE_MAX_BYTES / 1024 })
    let image: DecodedImage
    try {
      image = decodePng(png, { maxPixels: IMAGE_MAX_SIDE * IMAGE_MAX_SIDE })
    } catch (e) {
      if (e instanceof PngError) throw new DesignStoreError(e.key, e.vars)
      throw new DesignStoreError(N_('This image cannot be read'))
    }
    if (image.width > IMAGE_MAX_SIDE || image.height > IMAGE_MAX_SIDE) {
      throw new DesignStoreError(N_('This image is {{width}}×{{height}}; each side can be at most {{max}} pixels'), { width: image.width, height: image.height, max: IMAGE_MAX_SIDE })
    }
    const existing = this.list()
    if (!existing.some((i) => i.name === name) && existing.length >= IMAGES_MAX) throw new DesignStoreError(N_('There are already {{count}} images: delete a few you do not need first'), { count: IMAGES_MAX })
    ensureDir(this.dir)
    const tmp = `${this.pngFile(name)}.${process.pid}.tmp`
    fs.writeFileSync(tmp, png, { mode: FILE_MODE })
    fs.renameSync(tmp, this.pngFile(name))
    this.writeRaw(name, image)
    return { name, width: image.width, height: image.height, bytes: png.length, uploadedAt: Math.round(fs.statSync(this.pngFile(name)).mtimeMs) }
  }

  /** The original image (the contents of the PNG file). */
  png(name: string): Buffer | undefined {
    if (!isValidImageName(name)) return undefined
    try {
      return fs.readFileSync(this.pngFile(name))
    } catch {
      return undefined
    }
  }

  remove(name: string): boolean {
    if (!isValidImageName(name) || !fs.existsSync(this.pngFile(name))) return false
    fs.rmSync(this.pngFile(name), { force: true })
    fs.rmSync(this.rawFile(name), { force: true })
    return true
  }
}
