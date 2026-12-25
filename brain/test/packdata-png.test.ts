import assert from 'node:assert/strict'
import zlib from 'node:zlib'
import { describe, it } from 'vitest'
import { PNG_SIGNATURE } from '../src/render/png.ts'
import { composeAtlasPng, decodePngTopTile } from '../src/packdata/png.ts'

const TILE = 16
const RED = [200, 10, 20, 255]
const CLEAR = [0, 0, 0, 0]

function chunk(type: string, data: Buffer, checksum?: number): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data])
  const out = Buffer.alloc(data.length + 12)
  out.writeUInt32BE(data.length, 0)
  body.copy(out, 4)
  out.writeUInt32BE(checksum ?? zlib.crc32(body), data.length + 8)
  return out
}

/** A palette sprite of two frames, one above the other, all in the palette's only color. */
function sprite(opts: { checksum?: number; end?: boolean; row?: (y: number) => { filter: number; index: number } } = {}): Buffer {
  const header = Buffer.from([0, 0, 0, TILE, 0, 0, 0, TILE * 2, 8, 3, 0, 0, 0])
  const rows = Array.from({ length: TILE * 2 }, (_, y) => {
    const { filter, index } = opts.row?.(y) ?? { filter: 0, index: 0 }
    return Buffer.from([filter, ...Array.from({ length: TILE }, () => index)])
  })
  return Buffer.concat([
    PNG_SIGNATURE,
    chunk('IHDR', header),
    chunk('PLTE', Buffer.from(RED.slice(0, 3)), opts.checksum),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    ...(opts.end === false ? [] : [chunk('IEND', Buffer.alloc(0))]),
  ])
}

const pixel = (rgba: Uint8Array, width: number, x: number, y: number) => [...rgba.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)]

describe('sprites of the pack that are slightly broken', () => {
  it.each([
    ['sound', sprite(), RED],
    ['a chunk with a wrong checksum', sprite({ checksum: 1 }), RED],
    ['no IEND', sprite({ end: false }), RED],
    ['bad data below the first tile', sprite({ row: (y) => ({ filter: y < TILE ? 0 : 9, index: 0 }) }), RED],
    ['a palette index past the palette in its last row', sprite({ row: (y) => ({ filter: 0, index: y === TILE - 1 ? 7 : 0 }) }), RED],
  ])('%s: the first tile is drawn, in its own cell', (_what, png, color) => {
    const width = TILE * 2
    const atlas = decodePngTopTile(composeAtlasPng([undefined, png], TILE, 2, 1), width)
    assert.deepEqual(pixel(atlas, width, TILE, 0), color)
    assert.deepEqual(pixel(atlas, width, width - 1, TILE - 2), color)
    assert.deepEqual(pixel(atlas, width, 0, 0), CLEAR)
  })

  it('a pixel whose palette index has no color is clear, and a sprite that cannot be read leaves only its own cell empty', () => {
    const index7 = sprite({ row: () => ({ filter: 0, index: 7 }) })
    assert.deepEqual(pixel(decodePngTopTile(index7, TILE), TILE, 0, 0), CLEAR)
    const atlas = decodePngTopTile(composeAtlasPng([Buffer.from('not a picture'), sprite()], TILE, 2, 1), TILE * 2)
    assert.deepEqual(pixel(atlas, TILE * 2, 0, 0), CLEAR)
    assert.deepEqual(pixel(atlas, TILE * 2, TILE, 0), RED)
  })
})
