// Composing the sprites of images.sqlite into the sheets and atlases the panel and the vision renderer read.

import zlib from 'node:zlib'
import { PNG_SIGNATURE } from '../render/png.ts'
import { pushTo } from '../util.ts'

/** Samples per pixel for each PNG color type: grey, color, palette index, and the first two again with alpha. */
const CHANNELS: Readonly<Record<number, number>> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }

/** What a byte is predicted to be from the ones left, above and above left of it: the nearest to left + up - corner. */
function paeth(left: number, up: number, corner: number): number {
  const toLeft = Math.abs(up - corner)
  const toUp = Math.abs(left - corner)
  const toCorner = Math.abs(left + up - 2 * corner)
  return toLeft <= toUp && toLeft <= toCorner ? left : toUp <= toCorner ? up : corner
}

function unfilter(raw: Buffer, rows: number, stride: number, pixelBytes: number): Uint8Array {
  const out = new Uint8Array(rows * stride)
  for (let y = 0; y < rows; y++) {
    const filter = raw[y * (stride + 1)]!
    if (filter > 4) throw new Error('unsupported PNG filter')
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x
      const left = x >= pixelBytes ? out[at - pixelBytes]! : 0
      const up = y > 0 ? out[at - stride]! : 0
      const corner = x >= pixelBytes && y > 0 ? out[at - stride - pixelBytes]! : 0
      const predicted = filter === 0 ? 0 : filter === 1 ? left : filter === 2 ? up : filter === 3 ? (left + up) >> 1 : paeth(left, up, corner)
      out[at] = raw[at + y + 1]! + predicted
    }
  }
  return out
}

/** The chunks of a PNG by type; those of the same type are joined. Checksums are not looked at. */
function chunksOf(png: Buffer): Map<string, Buffer> {
  const chunks = new Map<string, Buffer[]>()
  for (let at = 8; at + 8 <= png.length && !chunks.has('IEND'); at += 12 + png.readUInt32BE(at)) {
    pushTo(chunks, png.toString('latin1', at + 4, at + 8), png.subarray(at + 8, at + 8 + png.readUInt32BE(at)))
  }
  return new Map([...chunks].map(([type, parts]) => [type, Buffer.concat(parts)]))
}

/**
 * Decode the top `tileSize x tileSize` region (frame 0 for vertical animated strips)
 * of a non-interlaced PNG into an RGBA byte array.
 *
 * The sprites come from many mods and some are slightly broken (a wrong checksum, no IEND, a palette index past the
 * palette, bad data below the first tile). The game draws them, so only what the first tile needs is read and checked
 * here; an image someone uploads goes through the strict decoder in design/png.ts instead.
 */
export function decodePngTopTile(png: Buffer, tileSize: number): Uint8Array {
  if (!png.subarray(0, 8).equals(PNG_SIGNATURE)) throw new Error('not a PNG')
  const chunks = chunksOf(png)
  const none = Buffer.alloc(0)
  const header = chunks.get('IHDR') ?? none
  const [width, height, depth] = [header.readUInt32BE(0), header.readUInt32BE(4), header[8]!]
  const type = header[9]!
  const channels = CHANNELS[type]
  if (!channels || width === 0 || height === 0 || header[12] !== 0) throw new Error('unsupported kind of PNG')
  const stride = Math.ceil((width * channels * depth) / 8)
  const [columns, rows] = [Math.min(width, tileSize), Math.min(height, tileSize)]
  const raw = zlib.inflateSync(chunks.get('IDAT') ?? none)
  if (raw.length < rows * (stride + 1)) throw new Error('truncated PNG image data')
  const bytes = unfilter(raw, rows, stride, Math.max(1, (channels * depth) >> 3))
  const palette = chunks.get('PLTE') ?? none
  const alphas = chunks.get('tRNS') ?? none
  const scale = type === 0 && depth < 8 ? 255 / ((1 << depth) - 1) : 1
  // Of 16 bits the high byte is taken
  const sample = (row: number, index: number): number => {
    if (depth >= 8) return bytes[row + (index * depth) / 8]!
    const bit = index * depth
    return (bytes[row + (bit >> 3)]! >> (8 - depth - (bit & 7))) & ((1 << depth) - 1)
  }
  // Every pixel of every sprite comes through here: no function per color type and no array per pixel
  const out = new Uint8Array(tileSize * tileSize * 4)
  for (let y = 0; y < rows; y++) {
    const row = y * stride
    for (let x = 0; x < columns; x++) {
      const at = (y * tileSize + x) * 4
      const first = x * channels
      const value = sample(row, first)
      if (type === 3) {
        if (value * 3 + 2 >= palette.length) continue
        for (let i = 0; i < 3; i++) out[at + i] = palette[value * 3 + i]!
        out[at + 3] = alphas[value] ?? 255
        continue
      }
      const red = Math.round(value * scale)
      const green = channels < 3 ? red : sample(row, first + 1)
      const blue = channels < 3 ? red : sample(row, first + 2)
      out[at] = red
      out[at + 1] = green
      out[at + 2] = blue
      if (channels % 2 === 0) out[at + 3] = sample(row, first + channels - 1)
      else out[at + 3] = red === alphas[1] && (channels === 1 || (green === alphas[3] && blue === alphas[5])) ? 0 : 255
    }
  }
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
