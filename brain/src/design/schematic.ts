// Draft → Schematica's .schematic file (gzip-compressed NBT), which is what the body's blueprint.put takes.
// The format follows how mod/src/main/java/alu/aiplayer/world/Blueprint.java reads it:
//   Width / Height / Length: the size along x / y / z;
//   Blocks: one byte per position, the low 8 bits of the block's numeric id; positions are ordered x + (y * Length +
//   z) * Width;
//   AddBlocks: only when numeric ids exceed 255, half a byte per position (bits 9–12 of the id), with even positions
//   in the high half (Schematica's convention);
//   Data: the meta of each position;
//   SchematicaMapping: registry name → the numeric id used in this file. The body identifies blocks by name, so the
//   numeric ids are made up here: air is 0 and the rest count up from 1.

import zlib from 'node:zlib'
import type { Draft } from './draft.ts'

/** The file size limit for blueprint.put set by the protocol. */
export const SCHEMATIC_MAX_BYTES = 2 * 1024 * 1024

const TAG_SHORT = 2
const TAG_BYTE_ARRAY = 7
const TAG_STRING = 8
const TAG_LIST = 9
const TAG_COMPOUND = 10

function named(type: number, name: string, payload: Buffer): Buffer {
  const text = Buffer.from(name, 'utf8')
  const head = Buffer.alloc(3)
  head.writeUInt8(type, 0)
  head.writeUInt16BE(text.length, 1)
  return Buffer.concat([head, text, payload])
}

function short(name: string, value: number): Buffer {
  const b = Buffer.alloc(2)
  b.writeInt16BE(value)
  return named(TAG_SHORT, name, b)
}

function text(name: string, value: string): Buffer {
  const bytes = Buffer.from(value, 'utf8')
  const length = Buffer.alloc(2)
  length.writeUInt16BE(bytes.length)
  return named(TAG_STRING, name, Buffer.concat([length, bytes]))
}

function byteArray(name: string, value: Uint8Array): Buffer {
  const length = Buffer.alloc(4)
  length.writeInt32BE(value.length)
  return named(TAG_BYTE_ARRAY, name, Buffer.concat([length, value]))
}

function emptyCompoundList(name: string): Buffer {
  const payload = Buffer.alloc(5)
  payload.writeUInt8(TAG_COMPOUND, 0)
  return named(TAG_LIST, name, payload)
}

function compound(name: string, children: Buffer[]): Buffer {
  return named(TAG_COMPOUND, name, Buffer.concat([...children, Buffer.from([0])]))
}

/** Writes a draft as the bytes of a .schematic file. */
export function toSchematic(draft: Draft): Buffer {
  const { x: sx, y: sy, z: sz } = draft.size
  const volume = sx * sy * sz
  // Different metas of one block share a numeric id
  const numericId = new Map<string, number>([['minecraft:air', 0]])
  const idOfKind = draft.kinds.map((kind) => {
    let n = numericId.get(kind.id)
    if (n === undefined) {
      n = numericId.size
      numericId.set(kind.id, n)
    }
    return n
  })
  const blocks = new Uint8Array(volume)
  const data = new Uint8Array(volume)
  const wide = numericId.size > 256
  const add = new Uint8Array(wide ? (volume + 1) >> 1 : 0)
  for (let i = 0; i < volume; i++) {
    const cell = draft.cells[i]!
    if (cell === 0) continue
    const id = idOfKind[cell - 1]!
    blocks[i] = id & 0xff
    data[i] = draft.kinds[cell - 1]!.meta
    if (wide) add[i >> 1]! |= (i & 1) === 0 ? (id >> 8) << 4 : id >> 8
  }
  const root = compound('Schematic', [
    short('Width', sx),
    short('Height', sy),
    short('Length', sz),
    text('Materials', 'Alpha'),
    byteArray('Blocks', blocks),
    byteArray('Data', data),
    ...(wide ? [byteArray('AddBlocks', add)] : []),
    emptyCompoundList('Entities'),
    emptyCompoundList('TileEntities'),
    compound('SchematicaMapping', [...numericId].map(([name, id]) => short(name, id))),
  ])
  return zlib.gzipSync(root)
}
