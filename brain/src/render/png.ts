// PNG encoding: writes an RGB canvas as a PNG file, using only the built-in zlib (for both compression and CRC).
// Decoding is in design/png.ts.

import zlib from 'node:zlib'

/** The 8 bytes at the start of every PNG file (the decoding side recognizes them too). */
export const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function chunk(type: string, body: Buffer): Buffer {
  const out = Buffer.alloc(body.length + 12)
  out.writeUInt32BE(body.length, 0)
  out.write(type, 4, 'latin1')
  body.copy(out, 8)
  out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
  return out
}

/**
 * An 8-bit true color PNG (without alpha). rgb is row by row, 3 bytes per pixel.
 * Every row uses "no filter": rough pictures are large areas of solid color and already compress very well.
 */
export function encodePng(image: { width: number; height: number; data: Uint8Array }): Buffer {
  const { width, height, data } = image
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new RangeError('a PNG needs a width and height of at least 1')
  if (data.length !== width * height * 3) throw new RangeError('the pixel data does not match the size of the image')
  const stride = width * 3 + 1
  const raw = Buffer.alloc(height * stride)
  for (let y = 0; y < height; y++) raw.set(data.subarray(y * width * 3, (y + 1) * width * 3), y * stride + 1)
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // color type: RGB
  return Buffer.concat([PNG_SIGNATURE, chunk('IHDR', header), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))])
}
