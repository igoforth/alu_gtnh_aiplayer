import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { BridgeError } from '../src/bridge/protocol.ts'
import type { BridgeErrorCode } from '../src/bridge/protocol.ts'
import type { ProviderConfig } from '../src/llm/index.ts'
import type { AssistantMessage, AssistantPart, OpaquePart, ToolCallPart, ToolResultPart, UserMessage, UserPart } from '../src/llm/types.ts'
import { loadPackData } from '../src/packdata/index.ts'
import type { PackData } from '../src/packdata/index.ts'
import { readBlueprintAnswer } from './mock-bridge.ts'
import type { MockBlueprint } from './mock-bridge.ts'

/**
 * Every tool a request gives the model, by name: those in its list (without find_tools and use_tool themselves) and
 * those named under their groups in find_tools' description, which it reaches by searching.
 */
export function reachable(tools: readonly { name: string; description: string }[]): string[] {
  const index = tools.find((tool) => tool.name === 'find_tools')?.description.split('Tools by group:\n')[1] ?? ''
  const found = index.split('\n').flatMap((line) => (line.split(': ')[1] ?? '').split(', ').filter((name) => name.length > 0))
  return [...tools.map((tool) => tool.name).filter((name) => name !== 'find_tools' && name !== 'use_tool'), ...found]
}

/**
 * What the helpers clean up after a test goes through here, last made first. test/setup.ts connects it to Vitest; a
 * script run with plain node (eval-talk-channels.ts) has no tests, and there nothing is cleaned up.
 */
export const testEnd: { register(clean: () => void | Promise<void>): void } = { register: () => {} }

/** Creates a temporary directory outside a test (for a whole describe); the caller deletes it with cleanup. */
export function sharedTmpDir(prefix = 'aiplayer-test-'): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) }
}

/** Creates a temporary data directory, deleted when the test ends. */
export function tmpDir(prefix?: string): ReturnType<typeof sharedTmpDir> {
  const tmp = sharedTmpDir(prefix)
  testEnd.register(tmp.cleanup)
  return tmp
}

/** loadPackData, with the recipe database closed when the test ends. */
export function openPackData(...args: Parameters<typeof loadPackData>): PackData {
  const packdata = loadPackData(...args)
  testEnd.register(() => packdata.recipes?.close())
  return packdata
}

/** What a probe gives while the condition doesn't hold yet. */
export type Pending<T> = T | undefined | false | null

/** Polls until a condition holds; on a timeout throws an error with the description. */
export async function waitFor<T>(
  what: string,
  probe: () => Pending<T> | Promise<Pending<T>>,
  timeoutMs = 5000,
  intervalMs = 10,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await probe()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, intervalMs))
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

/** A message to the model: texts, tool results and pictures, in this order. */
export function user(...parts: (string | UserPart)[]): UserMessage {
  return { role: 'user', content: parts.map((p) => (typeof p === 'string' ? { type: 'text', text: p } : p)) }
}

/** A message of the model: texts, tool calls and opaque blocks, in this order. */
export function assistant(...parts: (string | AssistantPart)[]): AssistantMessage {
  return { role: 'assistant', content: parts.map((p) => (typeof p === 'string' ? { type: 'text', text: p } : p)) }
}

export const toolCall = (id: string, name: string, input: ToolCallPart['input'] = {}): ToolCallPart => ({ type: 'tool_call', id, name, input })

export const toolResult = (toolCallId: string, content: string, extra: Partial<ToolResultPart> = {}): ToolResultPart => ({ type: 'tool_result', toolCallId, content, ...extra })

/** These fields of the value are deeply equal to the expected ones; a difference shows all of them. */
export function has<T extends object>(value: T | null | undefined, expected: { [K in keyof T]?: unknown }): void {
  assert.ok(value, 'there is no value to look at')
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((field) => [field, value[field as keyof T]])), expected)
}

/** A thinking block of an Anthropic model, as the adapter stores it. */
export const thinking = (text: string, signature: string): OpaquePart => ({ type: 'opaque', provider: 'anthropic-messages', data: { type: 'thinking', thinking: text, signature } })

export function openaiConfig(baseUrl: string, extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return { id: 'oa', label: 'mock openai', kind: 'openai-chat', baseUrl, apiKey: 'sk-test-openai-1234', model: 'gpt-mock', ...extra }
}

export function anthropicConfig(baseUrl: string, extra: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id: 'an',
    label: 'mock anthropic',
    kind: 'anthropic-messages',
    baseUrl,
    apiKey: 'sk-ant-test-5678',
    model: 'claude-mock',
    ...extra,
  }
}

/** Finds a port nobody is listening on right now (for testing "can't connect"). */
export async function freePort(): Promise<number> {
  const net = await import('node:net')
  return new Promise((resolve, reject) => {
    const s = net.createServer()
    s.once('error', reject)
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port
      s.close(() => resolve(port))
    })
  })
}

/**
 * Makes a Schematica .schematic file (gzipped NBT): a width×height×length box with each cell decided by blockAt.
 * blockAt returns the block's registry name or [registry name, meta]; undefined is air.
 * As in a real file, Blocks has numeric ids, SchematicaMapping says which number is which block, and cells are
 * ordered x + (y * length + z) * width.
 */
export function makeSchematic(
  size: { width: number; height: number; length: number },
  blockAt: (x: number, y: number, z: number) => string | [string, number] | undefined,
): Buffer {
  const volume = size.width * size.height * size.length
  const blocks = Buffer.alloc(volume)
  const data = Buffer.alloc(volume)
  const ids = new Map<string, number>([['minecraft:air', 0]])
  for (let y = 0; y < size.height; y++) {
    for (let z = 0; z < size.length; z++) {
      for (let x = 0; x < size.width; x++) {
        const block = blockAt(x, y, z)
        if (block === undefined) continue
        const [name, meta] = typeof block === 'string' ? [block, 0] : block
        if (!ids.has(name)) ids.set(name, ids.size)
        const i = x + (y * size.length + z) * size.width
        blocks[i] = ids.get(name)!
        data[i] = meta
      }
    }
  }
  const parts: Buffer[] = []
  const named = (type: number, name: string) => {
    const head = Buffer.alloc(3)
    head.writeUInt8(type, 0)
    head.writeUInt16BE(Buffer.byteLength(name), 1)
    parts.push(head, Buffer.from(name))
  }
  const short = (name: string, value: number) => {
    named(2, name)
    const b = Buffer.alloc(2)
    b.writeInt16BE(value)
    parts.push(b)
  }
  const bytes = (name: string, value: Buffer) => {
    named(7, name)
    const b = Buffer.alloc(4)
    b.writeInt32BE(value.length)
    parts.push(b, value)
  }
  named(10, 'Schematic')
  short('Width', size.width)
  short('Height', size.height)
  short('Length', size.length)
  named(8, 'Materials')
  parts.push(Buffer.from([0, 5]), Buffer.from('Alpha'))
  bytes('Blocks', blocks)
  bytes('Data', data)
  named(10, 'SchematicaMapping')
  for (const [name, id] of ids) short(name, id)
  parts.push(Buffer.from([0]))
  parts.push(Buffer.from([0]))
  return zlib.gzipSync(Buffer.concat(parts))
}

/** Makes a zip file (deflate, UTF-8 file names). Entries are written in the given order. */
export function makeZip(entries: readonly { name: string; data: Buffer | string }[]): Buffer {
  const locals: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const name = Buffer.from(entry.name)
    const raw = typeof entry.data === 'string' ? Buffer.from(entry.data) : entry.data
    const packed = zlib.deflateRawSync(raw)
    // The 26 bytes from "version needed" to "extra field length" are the same in both headers
    const common = Buffer.alloc(26)
    common.writeUInt16LE(20, 0)
    common.writeUInt16LE(0x0800, 2)
    common.writeUInt16LE(8, 4)
    common.writeUInt16LE(0, 6)
    common.writeUInt16LE(0x21, 8)
    common.writeUInt32LE(zlib.crc32(raw), 10)
    common.writeUInt32LE(packed.length, 14)
    common.writeUInt32LE(raw.length, 18)
    common.writeUInt16LE(name.length, 22)
    common.writeUInt16LE(0, 24)
    const local = Buffer.alloc(4)
    local.writeUInt32LE(0x04034b50)
    locals.push(local, common, name, packed)
    const head = Buffer.alloc(6)
    head.writeUInt32LE(0x02014b50, 0)
    head.writeUInt16LE(20, 4)
    const tail = Buffer.alloc(14)
    tail.writeUInt32LE(offset, 10)
    central.push(head, common, tail, name)
    offset += 4 + common.length + name.length + packed.length
  }
  const directory = Buffer.concat(central)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(directory.length, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, directory, end])
}

/**
 * Writes RGBA pixels (row by row, 4 bytes per pixel) as a PNG: 8-bit RGBA, no filter. Tests use it to make "images
 * uploaded by the owner".
 */
export function encodePng(image: { width: number; height: number; rgba: Buffer }): Buffer {
  const { width, height, rgba } = image
  const raw = Buffer.alloc(height * (width * 4 + 1))
  for (let y = 0; y < height; y++) rgba.copy(raw, y * (width * 4 + 1) + 1, y * width * 4, (y + 1) * width * 4)
  const chunk = (type: string, body: Buffer): Buffer => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(body.length, 0)
    head.write(type, 4, 'latin1')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), body])))
    return Buffer.concat([head, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  return Buffer.concat([signature, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}

/**
 * Acts as the body's world.blocks: the world has only the blocks listed in blocks ("x,y,z" → "registry name" or
 * "registry name/meta"; "?" is a chunk that isn't loaded), and everything else is air.
 * The answer follows the protocol: lowest corner, blocks per side, palette (number 0 is air), and a sequence of
 * "index, run length" (x fastest, then z, then y).
 */
export function worldBlocksAnswer(p: Record<string, unknown>, blocks: Readonly<Record<string, string>>): Record<string, unknown> {
  const n = (key: string): number => Number(p[key])
  const [x1, y1, z1] = [Math.min(n('x1'), n('x2')), Math.min(n('y1'), n('y2')), Math.min(n('z1'), n('z2'))]
  const [sx, sy, sz] = [Math.abs(n('x2') - n('x1')) + 1, Math.abs(n('y2') - n('y1')) + 1, Math.abs(n('z2') - n('z1')) + 1]
  const palette: { id: string; meta?: number }[] = [{ id: 'minecraft:air', meta: 0 }]
  const index = new Map<string, number>()
  const runs: number[] = []
  let unloaded = 0
  for (let y = y1; y < y1 + sy; y++) {
    for (let z = z1; z < z1 + sz; z++) {
      for (let x = x1; x < x1 + sx; x++) {
        const key = blocks[`${x},${y},${z}`]
        let at = 0
        if (key !== undefined) {
          if (key === '?') unloaded++
          at = index.get(key) ?? -1
          if (at < 0) {
            const [id, meta] = key.split('/')
            at = palette.push(key === '?' ? { id: '?' } : { id: id!, meta: Number(meta ?? 0) }) - 1
            index.set(key, at)
          }
        }
        if (runs.length > 0 && runs[runs.length - 2] === at) runs[runs.length - 1]!++
        else runs.push(at, 1)
      }
    }
  }
  return { x: x1, y: y1, z: z1, sx, sy, sz, palette, runs, unloaded }
}

/**
 * A fake blueprint (mock-bridge's MockBlueprint): kinds[0] is empty, and at(x, y, z) says which of kinds each cell
 * is.
 */
export function mockBlueprint(name: string, size: { x: number; y: number; z: number }, kinds: MockBlueprint['kinds'], at: (x: number, y: number, z: number) => number): MockBlueprint {
  const cells = new Uint16Array(size.x * size.y * size.z)
  for (let y = 0; y < size.y; y++) for (let z = 0; z < size.z; z++) for (let x = 0; x < size.x; x++) cells[x + (y * size.z + z) * size.x] = at(x, y, z)
  return { name, size, kinds: [{ id: 'minecraft:air', meta: 0, name: 'Air' }, ...kinds], cells }
}

/**
 * Acts as the body's blueprint.read (for agent-harness's FakeGame): answers as mock-bridge does (like the real body,
 * at most 262144 blocks at a time,
 * and too_large beyond), and errors from the body (no such blueprint, wrong from/to, too large) become the
 * BridgeError the brain receives.
 */
export function blueprintReadAnswer(blueprints: Readonly<Record<string, MockBlueprint>>): (p: Record<string, unknown>) => unknown {
  return (p) => {
    const name = String(p.name)
    const plan = blueprints[name]
    if (!plan) throw new BridgeError('bad_request', `there is no blueprint named "${name}"; blueprint.list shows the ones there are`)
    try {
      return readBlueprintAnswer(plan, p)
    } catch (e) {
      const code = (e as { code?: unknown }).code
      if (e instanceof Error && typeof code === 'string') throw new BridgeError(code as BridgeErrorCode, e.message)
      throw e
    }
  }
}
