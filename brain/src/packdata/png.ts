// Composing the sprites of images.sqlite into the sheets and atlases the panel and the vision renderer read.

import zlib from 'node:zlib'
import { PNG_SIGNATURE } from '../render/png.ts'
import { pushTo } from '../util.ts'

type Rgba = readonly [red: number, green: number, blue: number, alpha: number]
/** What a pixel is made from: its samples (as stored below 8 bits, the high byte of 16) and the chunks beside them. */
interface PixelSource {
  sample(channel: number): number
  /** From a grey sample to 0-255. */
  scale: number
  palette: Buffer
  alphas: Buffer
}

/** For each PNG color type: its samples per pixel, and how they make a color. */
const COLOR_TYPES: Readonly<Record<number, { channels: number; color(from: PixelSource): Rgba }>> = {
  0: {
    channels: 1,
    color: ({ sample, scale, alphas }) => {
      const grey = Math.round(sample(0) * scale)
      return [grey, grey, grey, grey === alphas[1] ? 0 : 255]
    },
  },
  2: {
    channels: 3,
    color: ({ sample, alphas }) => {
      const [red, green, blue] = [sample(0), sample(1), sample(2)]
      return [red, green, blue, red === alphas[1] && green === alphas[3] && blue === alphas[5] ? 0 : 255]
    },
  },
  3: {
    channels: 1,
    color: ({ sample, palette, alphas }) => {
      const index = sample(0)
      const at = index * 3
      return at + 2 < palette.length ? [palette[at]!, palette[at + 1]!, palette[at + 2]!, alphas[index] ?? 255] : [0, 0, 0, 0]
    },
  },
  4: { channels: 2, color: ({ sample }) => [sample(0), sample(0), sample(0), sample(1)] },
  6: { channels: 4, color: ({ sample }) => [sample(0), sample(1), sample(2), sample(3)] },
}

/** What a filter type predicts for a byte from the ones left, above and above left of it. */
const FILTERS: readonly ((left: number, up: number, corner: number) => number)[] = [
  () => 0,
  (left) => left,
  (_left, up) => up,
  (left, up) => (left + up) >> 1,
  (left, up, corner) => {
    const [toLeft, toUp, toCorner] = [Math.abs(up - corner), Math.abs(left - corner), Math.abs(left + up - 2 * corner)]
    return toLeft <= toUp && toLeft <= toCorner ? left : toUp <= toCorner ? up : corner
  },
]

function unfilter(raw: Buffer, rows: number, stride: number, pixelBytes: number): Uint8Array {
  const out = new Uint8Array(rows * stride)
  for (let y = 0; y < rows; y++) {
    const predict = FILTERS[raw[y * (stride + 1)]!]
    if (!predict) throw new Error('unsupported PNG filter')
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x
      const left = x >= pixelBytes
      out[at] = raw[at + y + 1]! + predict(left ? out[at - pixelBytes]! : 0, y > 0 ? out[at - stride]! : 0, left && y > 0 ? out[at - stride - pixelBytes]! : 0)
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
  const type = COLOR_TYPES[header[9]!]
  if (!type || width === 0 || height === 0 || header[12] !== 0) throw new Error('unsupported kind of PNG')
  const stride = Math.ceil((width * type.channels * depth) / 8)
  const [columns, rows] = [Math.min(width, tileSize), Math.min(height, tileSize)]
  const raw = zlib.inflateSync(chunks.get('IDAT') ?? none)
  if (raw.length < rows * (stride + 1)) throw new Error('truncated PNG image data')
  const bytes = unfilter(raw, rows, stride, Math.max(1, (type.channels * depth) >> 3))
  let row = 0
  let first = 0
  const pixel: PixelSource = {
    sample: (channel) => {
      const bit = (first + channel) * depth
      const byte = bytes[row + (bit >> 3)]!
      return depth < 8 ? (byte >> (8 - depth - (bit & 7))) & ((1 << depth) - 1) : byte
    },
    scale: depth < 8 ? 255 / ((1 << depth) - 1) : 1,
    palette: chunks.get('PLTE') ?? none,
    alphas: chunks.get('tRNS') ?? none,
  }
  const out = new Uint8Array(tileSize * tileSize * 4)
  for (let y = 0; y < rows; y++) {
    row = y * stride
    for (let x = 0; x < columns; x++) {
      first = x * type.channels
      out.set(type.color(pixel), (y * tileSize + x) * 4)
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
