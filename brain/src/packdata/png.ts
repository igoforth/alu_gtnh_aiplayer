// Minimal pure-Node PNG decoder/encoder for composing sprites/atlases from images.sqlite.
// Uses only built-in node:zlib (no external dependencies).

import zlib from 'node:zlib'

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

const CRC_TABLE = new Uint32Array(256)
for (let i = 0; i < 256; i++) {
  let c = i
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
  CRC_TABLE[i] = c >>> 0
}

function crc32(parts: readonly Buffer[]): number {
  let crc = 0xffffffff
  for (const buf of parts) {
    for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]!) & 0xff]! ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.allocUnsafe(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const crc = Buffer.allocUnsafe(4)
  crc.writeUInt32BE(crc32([tag, data]), 0)
  return Buffer.concat([len, tag, data, crc])
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

function unfilter(raw: Buffer, height: number, stride: number, bpp: number): Uint8Array {
  const out = new Uint8Array(height * stride)
  let src = 0
  for (let y = 0; y < height; y++) {
    const filter = raw[src++]!
    const rowOff = y * stride
    const prevOff = (y - 1) * stride
    for (let x = 0; x < stride; x++) {
      const v = raw[src++]!
      const a = x >= bpp ? out[rowOff + x - bpp]! : 0
      const b = y > 0 ? out[prevOff + x]! : 0
      const c = y > 0 && x >= bpp ? out[prevOff + x - bpp]! : 0
      let r: number
      switch (filter) {
        case 0: r = v; break
        case 1: r = v + a; break
        case 2: r = v + b; break
        case 3: r = v + ((a + b) >> 1); break
        case 4: r = v + paeth(a, b, c); break
        default: throw new Error(`Unsupported PNG filter ${filter}`)
      }
      out[rowOff + x] = r & 0xff
    }
  }
  return out
}

function sampleBits(row: Uint8Array, rowOff: number, x: number, bitDepth: number): number {
  if (bitDepth === 8) return row[rowOff + x]!
  if (bitDepth === 16) return row[rowOff + x * 2]!
  const perByte = 8 / bitDepth
  const byte = row[rowOff + Math.floor(x / perByte)]!
  const shift = (perByte - 1 - (x % perByte)) * bitDepth
  return (byte >> shift) & ((1 << bitDepth) - 1)
}

/**
 * Decode the top `tileSize x tileSize` region (frame 0 for vertical animated strips)
 * of a non-interlaced PNG into an RGBA byte array.
 */
export function decodePngTopTile(png: Buffer, tileSize: number): Uint8Array {
  if (png.length < 8 || !png.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature')
  }
  let width = 0
  let height = 0
  let bitDepth = 0
  let colorType = 0
  let interlace = 0
  let palette: Buffer | undefined
  let trns: Buffer | undefined
  const idat: Buffer[] = []
  let pos = 8
  while (pos + 8 <= png.length) {
    const len = png.readUInt32BE(pos)
    const type = png.toString('ascii', pos + 4, pos + 8)
    const data = png.subarray(pos + 8, pos + 8 + len)
    pos += 12 + len
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      bitDepth = data[8]!
      colorType = data[9]!
      interlace = data[12]!
    } else if (type === 'PLTE') {
      palette = data
    } else if (type === 'tRNS') {
      trns = data
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  if (width <= 0 || height <= 0 || interlace !== 0) {
    throw new Error(`Unsupported PNG dimensions or interlacing (${width}x${height}, interlace=${interlace})`)
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 || colorType === 3 ? 1 : 0
  if (channels === 0) throw new Error(`Unsupported PNG color type ${colorType}`)
  const stride = Math.ceil((width * channels * bitDepth) / 8)
  const bpp = Math.max(1, Math.ceil((channels * bitDepth) / 8))
  const rowsNeeded = Math.min(height, tileSize)
  const inflated = zlib.inflateSync(Buffer.concat(idat))
  if (inflated.length < rowsNeeded * (stride + 1)) throw new Error('Truncated PNG image data')
  const pixels = unfilter(inflated, rowsNeeded, stride, bpp)

  const out = new Uint8Array(tileSize * tileSize * 4)
  const copyW = Math.min(width, tileSize)
  const scale = bitDepth < 8 ? 255 / ((1 << bitDepth) - 1) : 1
  for (let y = 0; y < rowsNeeded; y++) {
    const rowOff = y * stride
    const dstRow = y * tileSize * 4
    for (let x = 0; x < copyW; x++) {
      const dst = dstRow + x * 4
      if (colorType === 6) {
        const s = bitDepth === 16 ? rowOff + x * 8 : rowOff + x * 4
        const step = bitDepth === 16 ? 2 : 1
        out[dst] = pixels[s]!
        out[dst + 1] = pixels[s + step]!
        out[dst + 2] = pixels[s + step * 2]!
        out[dst + 3] = pixels[s + step * 3]!
      } else if (colorType === 2) {
        const s = bitDepth === 16 ? rowOff + x * 6 : rowOff + x * 3
        const step = bitDepth === 16 ? 2 : 1
        const r = pixels[s]!
        const g = pixels[s + step]!
        const b = pixels[s + step * 2]!
        const transparent = trns && trns.length >= 6 && r === trns[1] && g === trns[3] && b === trns[5]
        out[dst] = r
        out[dst + 1] = g
        out[dst + 2] = b
        out[dst + 3] = transparent ? 0 : 255
      } else if (colorType === 3) {
        const idx = sampleBits(pixels, rowOff, x, bitDepth)
        const p = idx * 3
        if (palette && p + 2 < palette.length) {
          out[dst] = palette[p]!
          out[dst + 1] = palette[p + 1]!
          out[dst + 2] = palette[p + 2]!
          out[dst + 3] = trns && idx < trns.length ? trns[idx]! : 255
        }
      } else if (colorType === 4) {
        const s = bitDepth === 16 ? rowOff + x * 4 : rowOff + x * 2
        const step = bitDepth === 16 ? 2 : 1
        const g = pixels[s]!
        out[dst] = g
        out[dst + 1] = g
        out[dst + 2] = g
        out[dst + 3] = pixels[s + step]!
      } else {
        const g = Math.round(sampleBits(pixels, rowOff, x, bitDepth) * scale)
        out[dst] = g
        out[dst + 1] = g
        out[dst + 2] = g
        out[dst + 3] = trns && trns.length >= 2 && g === trns[1] ? 0 : 255
      }
    }
  }
  return out
}

/** Encode an RGBA byte buffer (width * height * 4) as a standard 8-bit RGBA PNG. */
export function encodeRgbaPng(width: number, height: number, rgba: Uint8Array): Buffer {
  const rowBytes = width * 4
  const raw = Buffer.allocUnsafe(height * (rowBytes + 1))
  for (let y = 0; y < height; y++) {
    const dst = y * (rowBytes + 1)
    raw[dst] = 0
    raw.set(rgba.subarray(y * rowBytes, (y + 1) * rowBytes), dst + 1)
  }
  const ihdr = Buffer.allocUnsafe(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 6 // RGBA
  ihdr[10] = 0 // deflate
  ihdr[11] = 0 // adaptive filter
  ihdr[12] = 0 // no interlace
  const deflated = zlib.deflateSync(raw, { level: 3 })
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', deflated), pngChunk('IEND', Buffer.alloc(0))])
}

/** Compose square PNG tiles (taking frame 0 of vertical strips) into a single RGBA atlas PNG. */
export function composeAtlasPng(tiles: readonly (Buffer | null | undefined)[], tileSize: number, columns: number, rows: number): Buffer {
  const width = columns * tileSize
  const height = rows * tileSize
  const rgba = new Uint8Array(width * height * 4)
  const stride = width * 4
  const tileRowBytes = tileSize * 4
  for (let i = 0; i < tiles.length; i++) {
    const png = tiles[i]
    if (!png) continue
    let tile: Uint8Array
    try {
      tile = decodePngTopTile(png, tileSize)
    } catch {
      continue
    }
    const baseX = (i % columns) * tileSize * 4
    const baseY = Math.floor(i / columns) * tileSize
    for (let y = 0; y < tileSize; y++) {
      const dst = (baseY + y) * stride + baseX
      rgba.set(tile.subarray(y * tileRowBytes, (y + 1) * tileRowBytes), dst)
    }
  }
  return encodeRgbaPng(width, height, rgba)
}
