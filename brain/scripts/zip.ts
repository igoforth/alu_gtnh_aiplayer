// A zip archive whose bytes depend only on its entries: they are written sorted by path, all with the same fixed
// time and mode, and with no directory entries or extra fields. Enough of the format for the packaged brain
// (scripts/dist.ts): deflate or stored, no zip64, no encryption.

import zlib from 'node:zlib'

export interface ZipEntry {
  /** Forward slashes, relative, no `.` or `..` segments. */
  path: string
  data: Buffer
}

const LOCAL_HEADER = 0x04034b50
const CENTRAL_HEADER = 0x02014b50
const END_OF_CENTRAL = 0x06054b50
const STORED = 0
const DEFLATED = 8
/** Bit 11: the name is UTF-8. */
const FLAG_UTF8 = 0x0800
/** 1980-01-01 00:00:00, the earliest time the format can say. */
const FIXED_DOS_TIME = 0
const FIXED_DOS_DATE = 0x0021
/** Made on Unix, format 2.0; a regular file, rw-r--r--. */
const MADE_BY = (3 << 8) | 20
const FILE_MODE = (0o100644 << 16) >>> 0
const FIELD_MAX = 0xffffffff
const COUNT_MAX = 0xffff

export function comparePaths(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a), Buffer.from(b))
}

function checkPath(p: string): void {
  if (p === '' || p.startsWith('/') || p.includes('\\') || p.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error(`zip: not a plain relative path: ${JSON.stringify(p)}`)
  }
}

export function writeZip(entries: readonly ZipEntry[]): Buffer {
  const sorted = [...entries].sort((a, b) => comparePaths(a.path, b.path))
  if (sorted.length > COUNT_MAX) throw new Error(`zip: ${sorted.length} entries are more than the format holds without zip64`)
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  let previous: string | undefined
  for (const entry of sorted) {
    checkPath(entry.path)
    if (entry.path === previous) throw new Error(`zip: ${entry.path} is there twice`)
    previous = entry.path
    const name = Buffer.from(entry.path)
    const deflated = zlib.deflateRawSync(entry.data, { level: 9 })
    const method = deflated.length < entry.data.length ? DEFLATED : STORED
    const body = method === DEFLATED ? deflated : entry.data
    const crc = zlib.crc32(entry.data)
    if (entry.data.length > FIELD_MAX || offset > FIELD_MAX) throw new Error('zip: too large without zip64')

    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_HEADER, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(FLAG_UTF8, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(FIXED_DOS_TIME, 10)
    local.writeUInt16LE(FIXED_DOS_DATE, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(entry.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    local.writeUInt16LE(0, 28)

    const record = Buffer.alloc(46)
    record.writeUInt32LE(CENTRAL_HEADER, 0)
    record.writeUInt16LE(MADE_BY, 4)
    record.writeUInt16LE(20, 6)
    record.writeUInt16LE(FLAG_UTF8, 8)
    record.writeUInt16LE(method, 10)
    record.writeUInt16LE(FIXED_DOS_TIME, 12)
    record.writeUInt16LE(FIXED_DOS_DATE, 14)
    record.writeUInt32LE(crc, 16)
    record.writeUInt32LE(body.length, 20)
    record.writeUInt32LE(entry.data.length, 24)
    record.writeUInt16LE(name.length, 28)
    record.writeUInt32LE(FILE_MODE, 38)
    record.writeUInt32LE(offset, 42)

    parts.push(local, name, body)
    central.push(record, name)
    offset += local.length + name.length + body.length
  }
  const directory = Buffer.concat(central)
  if (offset > FIELD_MAX) throw new Error('zip: too large without zip64')
  const end = Buffer.alloc(22)
  end.writeUInt32LE(END_OF_CENTRAL, 0)
  end.writeUInt16LE(sorted.length, 8)
  end.writeUInt16LE(sorted.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, directory, end])
}

/** Reads an archive that writeZip made (or any plain one without zip64), checking every entry's CRC. */
export function readZip(zip: Buffer): ZipEntry[] {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]))
  if (end < 0) throw new Error('zip: no end record')
  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  const entries: ZipEntry[] = []
  for (let n = 0; n < count; n++) {
    if (zip.readUInt32LE(at) !== CENTRAL_HEADER) throw new Error('zip: bad directory record')
    const method = zip.readUInt16LE(at + 10)
    const crc = zip.readUInt32LE(at + 16)
    const packed = zip.readUInt32LE(at + 20)
    const size = zip.readUInt32LE(at + 24)
    const nameLength = zip.readUInt16LE(at + 28)
    const skip = zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
    const local = zip.readUInt32LE(at + 42)
    const entryPath = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8')
    at += 46 + nameLength + skip
    if (entryPath.endsWith('/')) continue
    checkPath(entryPath)
    if (zip.readUInt32LE(local) !== LOCAL_HEADER) throw new Error(`zip: bad header for ${entryPath}`)
    const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const body = zip.subarray(start, start + packed)
    if (method !== STORED && method !== DEFLATED) throw new Error(`zip: ${entryPath} uses a method that is not supported (${method})`)
    const data = method === DEFLATED ? zlib.inflateRawSync(body, { maxOutputLength: Math.max(size, 1) }) : Buffer.from(body)
    if (data.length !== size || zlib.crc32(data) !== crc) throw new Error(`zip: ${entryPath} is damaged`)
    entries.push({ path: entryPath, data })
  }
  return entries
}
