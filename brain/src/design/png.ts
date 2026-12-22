// i18n-domain: server
// PNG decoding: reads a PNG file into RGBA pixels, using only the built-in zlib.
// When an image is uploaded on the panel, the browser has already scaled it down and converted it to PNG, so the
// brain only needs to read PNG (it never deals with JPEG).
// Supported: grayscale, RGB, palette, grayscale + alpha, RGBA; bit depths 1/2/4/8/16 (the high 8 bits of 16).
// Interlacing (Adam7) isn't supported.

import zlib from 'node:zlib'
import { N_, TextError } from '../i18n/index.ts'
import type { Vars } from '../i18n/index.ts'
import { PNG_SIGNATURE } from '../render/png.ts'

export interface DecodedImage {
  width: number
  height: number
  /** Row by row from top to bottom, 4 bytes per pixel: red, green, blue, opacity (0–255). */
  rgba: Buffer
}

/** Not a PNG that can be read: the message is for the person who uploaded it. */
export class PngError extends TextError {
  constructor(key: string, vars?: Vars) {
    super(key, vars)
    this.name = 'PngError'
  }
}

/** For each color type: the number of samples per pixel and the allowed bit depths. */
const COLOR_TYPES: Record<number, { samples: number; depths: number[] }> = {
  0: { samples: 1, depths: [1, 2, 4, 8, 16] },
  2: { samples: 3, depths: [8, 16] },
  3: { samples: 1, depths: [1, 2, 4, 8] },
  4: { samples: 2, depths: [8, 16] },
  6: { samples: 4, depths: [8, 16] },
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c
}

/**
 * Decodes. maxPixels limits width × height: anything larger is refused without decompressing (so a small file can't
 * unpack into a huge amount of memory).
 */
export function decodePng(bytes: Buffer, limits: { maxPixels: number } = { maxPixels: 4_000_000 }): DecodedImage {
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) throw new PngError(N_('This is not a PNG file'))
  let at = PNG_SIGNATURE.length
  let header: { width: number; height: number; depth: number; colorType: number } | undefined
  let palette: Buffer | undefined
  let transparency: Buffer | undefined
  const data: Buffer[] = []
  let ended = false
  while (!ended) {
    if (at + 12 > bytes.length) throw new PngError(N_('The PNG file is incomplete'))
    const length = bytes.readUInt32BE(at)
    const type = bytes.toString('latin1', at + 4, at + 8)
    const end = at + 8 + length
    if (end + 4 > bytes.length) throw new PngError(N_('The PNG file is incomplete'))
    const body = bytes.subarray(at + 8, end)
    if (zlib.crc32(bytes.subarray(at + 4, end)) !== bytes.readUInt32BE(end)) throw new PngError(N_('The PNG file is damaged (a checksum does not match)'))
    at = end + 4
    if (header === undefined && type !== 'IHDR') throw new PngError(N_('The PNG file has a bad header'))
    switch (type) {
      case 'IHDR': {
        if (length !== 13) throw new PngError(N_('The PNG file has a bad header'))
        header = { width: body.readUInt32BE(0), height: body.readUInt32BE(4), depth: body[8]!, colorType: body[9]! }
        const kind = COLOR_TYPES[header.colorType]
        if (!kind || !kind.depths.includes(header.depth) || body[10] !== 0 || body[11] !== 0) throw new PngError(N_('This kind of PNG cannot be read (unknown color format)'))
        if (body[12] !== 0) throw new PngError(N_('This PNG is interlaced and cannot be read: save it without interlacing and upload it again'))
        if (header.width === 0 || header.height === 0) throw new PngError(N_('This image has no size'))
        if (header.width * header.height > limits.maxPixels) throw new PngError(N_('This image has {{width}}×{{height}} pixels, which is too large'), { width: header.width, height: header.height })
        break
      }
      case 'PLTE':
        palette = body
        break
      case 'tRNS':
        transparency = body
        break
      case 'IDAT':
        data.push(body)
        break
      case 'IEND':
        ended = true
        break
      default:
        break // other chunks (time, comments, color space, …) aren't needed
    }
  }
  if (!header) throw new PngError(N_('The PNG file has a bad header'))
  const { width, height, depth, colorType } = header
  const samples = COLOR_TYPES[colorType]!.samples
  if (colorType === 3 && (!palette || palette.length < 3)) throw new PngError(N_('The PNG file is damaged (it has no palette)'))

  const rowBytes = Math.ceil((width * samples * depth) / 8)
  const expected = height * (rowBytes + 1)
  let raw: Buffer
  try {
    raw = zlib.inflateSync(Buffer.concat(data), { maxOutputLength: expected })
  } catch {
    throw new PngError(N_('The PNG file is damaged (its pixel data cannot be unpacked)'))
  }
  if (raw.length !== expected) throw new PngError(N_('The PNG file is damaged (its pixel data does not match its size)'))

  // Undo the filter row by row. bpp: bytes per pixel (less than one byte counts as one).
  const bpp = Math.max(1, (samples * depth) >> 3)
  const pixels = Buffer.alloc(height * rowBytes)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (rowBytes + 1)]!
    const src = y * (rowBytes + 1) + 1
    const dst = y * rowBytes
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= bpp ? pixels[dst + i - bpp]! : 0
      const up = y > 0 ? pixels[dst + i - rowBytes]! : 0
      const upLeft = y > 0 && i >= bpp ? pixels[dst + i - rowBytes - bpp]! : 0
      let predicted: number
      if (filter === 0) predicted = 0
      else if (filter === 1) predicted = left
      else if (filter === 2) predicted = up
      else if (filter === 3) predicted = (left + up) >> 1
      else if (filter === 4) predicted = paeth(left, up, upLeft)
      else throw new PngError(N_('The PNG file is damaged (unknown filter type)'))
      pixels[dst + i] = (raw[src + i]! + predicted) & 0xff
    }
  }

  /** The n-th sample of row y, raw (0..2^depth-1 for bit depths under 8; the high 8 bits for 16-bit). */
  const sample = (y: number, n: number): number => {
    const row = y * rowBytes
    if (depth === 8) return pixels[row + n]!
    if (depth === 16) return pixels[row + n * 2]!
    const bit = n * depth
    return (pixels[row + (bit >> 3)]! >> (8 - depth - (bit & 7))) & ((1 << depth) - 1)
  }
  /** Grayscale values with a bit depth under 8 are stretched to 0..255. */
  const scale = depth < 8 ? 255 / ((1 << depth) - 1) : 1
  // Grayscale and RGB can name one color as transparent (tRNS holds 16-bit values; for 16-bit images only the high 8
  // bits are compared here)
  const keyOf = (i: number): number | undefined => {
    if (!transparency || transparency.length < (i + 1) * 2) return undefined
    const v = transparency.readUInt16BE(i * 2)
    return depth === 16 ? v >> 8 : v
  }
  const grayKey = colorType === 0 ? keyOf(0) : undefined
  const rgbKey = colorType === 2 ? [keyOf(0), keyOf(1), keyOf(2)] : undefined

  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      let r: number
      let g: number
      let b: number
      let a = 255
      if (colorType === 0 || colorType === 4) {
        const v = sample(y, x * samples)
        r = g = b = Math.round(v * scale)
        if (colorType === 4) a = sample(y, x * samples + 1)
        else if (grayKey !== undefined && v === grayKey) a = 0
      } else if (colorType === 3) {
        const index = sample(y, x)
        if (index * 3 + 2 >= palette!.length) throw new PngError(N_('The PNG file is damaged (a color is not in the palette)'))
        r = palette![index * 3]!
        g = palette![index * 3 + 1]!
        b = palette![index * 3 + 2]!
        if (transparency && index < transparency.length) a = transparency[index]!
      } else {
        r = sample(y, x * samples)
        g = sample(y, x * samples + 1)
        b = sample(y, x * samples + 2)
        if (colorType === 6) a = sample(y, x * samples + 3)
        else if (rgbKey && r === rgbKey[0] && g === rgbKey[1] && b === rgbKey[2]) a = 0
      }
      rgba[o] = r
      rgba[o + 1] = g
      rgba[o + 2] = b
      rgba[o + 3] = a
    }
  }
  return { width, height, rgba }
}
