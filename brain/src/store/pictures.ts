// A copy of the images it looked at (rough pictures from tool results, images the owner uploaded, …) is kept for the
// panel's conversation log, so the owner can see what it was looking at.
// Rough pictures also keep the box they were drawn from (which block is at each position), from which the panel makes
// a 3D preview that can be dragged around.
// Only the most recent ones are kept and old ones are deleted automatically; when the log points to a deleted image,
// the panel shows "image cleaned up".

import fs from 'node:fs'
import path from 'node:path'
import { FILE_MODE, ensureDir } from './files.ts'

export const PICTURES_KEPT = 80
export type PictureMediaType = 'image/png' | 'image/jpeg'

/** Also recognizes a JPEG saved with the legacy .png extension. */
export function pictureMediaType(bytes: Buffer): PictureMediaType {
  return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? 'image/jpeg' : 'image/png'
}

const ID = /^[a-z0-9]{1,24}-[a-z0-9]{1,12}$/

export class PictureStore {
  readonly dir: string
  private seq = 0

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, 'pictures')
    ensureDir(this.dir)
    this.prune()
  }

  /**
   * Saves the original PNG/JPEG returned by a tool and returns its id (the panel fetches it with
   * /api/pictures/file?id=).
   * blocks is the box the picture was drawn from (StoredBlocks in render/scene.ts); if given it is saved along, and
   * the panel fetches it with /api/pictures/model?id=.
   */
  save(bytes: Buffer, blocks?: unknown, mediaType: PictureMediaType = pictureMediaType(bytes)): string {
    // Time first and a fixed-width sequence number: sorting by name is sorting by time. The two random digits at the
    // end only prevent a clash within the same millisecond after a restart
    const id = `${Date.now().toString(36).padStart(9, '0')}-${(this.seq++ % 1679616).toString(36).padStart(4, '0')}${Math.floor(Math.random() * 1296).toString(36).padStart(2, '0')}`
    const extension = mediaType === 'image/jpeg' ? 'jpg' : 'png'
    fs.writeFileSync(path.join(this.dir, `${id}.${extension}`), bytes, { mode: FILE_MODE })
    if (blocks !== undefined) fs.writeFileSync(path.join(this.dir, `${id}.json`), JSON.stringify(blocks), { mode: FILE_MODE })
    this.prune()
    return id
  }

  /** The box of this picture (only when one was given on saving). One that can't be read counts as absent. */
  blocks(id: string): unknown {
    if (!ID.test(id)) return undefined
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, `${id}.json`), 'utf8'))
    } catch {
      return undefined
    }
  }

  get(id: string): Buffer | undefined {
    if (!ID.test(id)) return undefined
    for (const extension of ['png', 'jpg']) {
      try { return fs.readFileSync(path.join(this.dir, `${id}.${extension}`)) } catch { /* try the other supported format */ }
    }
    return undefined
  }

  /**
   * Keeps only the newest PICTURES_KEPT. ids start with the time and have a fixed width, so sorting by name is
   * sorting by time.
   */
  private prune(): void {
    let files: string[]
    try {
      files = fs.readdirSync(this.dir).filter((f) => /\.(png|jpg)$/.test(f))
    } catch {
      return
    }
    if (files.length <= PICTURES_KEPT) return
    files.sort()
    for (const f of files.slice(0, files.length - PICTURES_KEPT)) {
      fs.rmSync(path.join(this.dir, f), { force: true })
      fs.rmSync(path.join(this.dir, `${f.slice(0, -4)}.json`), { force: true })
    }
  }
}
