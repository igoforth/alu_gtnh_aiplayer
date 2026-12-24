// Composing the sprites of images.sqlite into the sheets and atlases the panel and the vision renderer read.

import zlib from 'node:zlib'
import { decodePng } from '../design/png.ts'
import { PNG_SIGNATURE } from '../render/png.ts'

/**
 * Decode the top `tileSize x tileSize` region (frame 0 for vertical animated strips)
 * of a non-interlaced PNG into an RGBA byte array.
 */
export function decodePngTopTile(png: Buffer, tileSize: number): Uint8Array {
  const { width, height, rgba } = decodePng(png, { maxPixels: 16_000_000 })
  const out = new Uint8Array(tileSize * tileSize * 4)
  copyRows(out, tileSize, 0, 0, rgba, width, Math.min(width, tileSize), Math.min(height, tileSize))
  return out
}

/** Copies the top left `columns x rows` pixels of an RGBA image to (x, y) of another. */
function copyRows(to: Uint8Array, toWidth: number, x: number, y: number, from: Uint8Array, fromWidth: number, columns: number, rows: number): void {
  for (let row = 0; row < rows; row++) {
    to.set(from.subarray(row * fromWidth * 4, (row * fromWidth + columns) * 4), ((y + row) * toWidth + x) * 4)
  }
}

function pngChunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(data.length + 12)
  out.writeUInt32BE(data.length, 0)
  out.write(type, 4, 'latin1')
  data.copy(out, 8)
  out.writeUInt32BE(zlib.crc32(out.subarray(4, data.length + 8)), data.length + 8)
  return out
}

/** Encode an RGBA byte buffer (width * height * 4) as a standard 8-bit RGBA PNG. */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const rowBytes = width * 4
  const raw = Buffer.alloc(height * (rowBytes + 1))
  for (let y = 0; y < height; y++) raw.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), y * (rowBytes + 1) + 1)
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 6 // RGBA
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', header), pngChunk('IDAT', zlib.deflateSync(raw, { level: 3 })), pngChunk('IEND', Buffer.alloc(0))])
}

/** Compose square PNG tiles (taking frame 0 of vertical strips) into a single RGBA atlas PNG. */
export function composeAtlasPng(tiles: readonly (Buffer | null | undefined)[], tileSize: number, columns: number, rows: number): Buffer {
  const width = columns * tileSize
  const rgba = new Uint8Array(width * rows * tileSize * 4)
  tiles.forEach((png, i) => {
    if (!png) return
    try {
      copyRows(rgba, width, (i % columns) * tileSize, Math.floor(i / columns) * tileSize, decodePngTopTile(png, tileSize), tileSize, tileSize, tileSize)
    } catch {
      /* A picture that cannot be read leaves its cell empty */
    }
  })
  return encodeRgbaPng(width, rows * tileSize, rgba)
}
