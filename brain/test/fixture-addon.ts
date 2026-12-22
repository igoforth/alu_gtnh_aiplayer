// A registry on 127.0.0.1 with tarballs a few hundred bytes long that pass for the Agent SDK's packages, for the
// tests of the add-on (src/llm/addon.ts).

import { createHash } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import zlib from 'node:zlib'
import type { Addons } from '../src/llm/addon.ts'

export const VERSION = '9.8.7'
export const SDK = '@anthropic-ai/claude-agent-sdk'

export interface TarEntry {
  name: string
  data?: string | Buffer
  mode?: number
  /** '0' a file (the default), '5' a directory, '2' a symbolic link. */
  type?: string
  link?: string
}

/** A .tar.gz of the entries, in the plain ustar form npm packs. */
export function tarGz(entries: readonly TarEntry[]): Buffer {
  const blocks: Buffer[] = []
  for (const e of entries) {
    const data = Buffer.from(e.data ?? '')
    const header = Buffer.alloc(512)
    header.write(e.name, 0, 100)
    header.write(`${(e.mode ?? 0o644).toString(8).padStart(7, '0')}\0`, 100)
    header.write('0000000\0', 108)
    header.write('0000000\0', 116)
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write('00000000000\0', 136)
    header.write('        ', 148)
    header.write(e.type ?? '0', 156)
    if (e.link) header.write(e.link, 157, 100)
    header.write('ustar\0' + '00', 257)
    header.write(`${header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0')}\0 `, 148)
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return zlib.gzipSync(Buffer.concat(blocks))
}

export const integrity = (data: Buffer) => `sha512-${createHash('sha512').update(data).digest('base64')}`

/** A package that passes for the SDK: its query() answers with what it was given and where it was loaded from. */
export function fakeSdkTarball(mark = 'fake'): Buffer {
  return tarGz([
    { name: 'package/package.json', data: JSON.stringify({ name: SDK, version: VERSION, type: 'module', main: 'sdk.mjs' }) },
    { name: 'package/sdk.mjs', data: `export function query(params) { return { mark: ${JSON.stringify(mark)}, params, from: import.meta.url } }\n` },
    { name: 'package/LICENSE.md', data: 'test' },
  ])
}

export function fakePlatformTarball(platform: string): Buffer {
  return tarGz([
    { name: 'package/package.json', data: JSON.stringify({ name: `${SDK}-${platform}`, version: VERSION }) },
    { name: 'package/claude', data: '#!/bin/sh\necho fake claude\n', mode: 0o755 },
  ])
}

export interface FakeRegistry {
  origin: string
  requests: string[]
  files: Map<string, Buffer>
  /** Waits this long before answering, so that brains started together overlap. */
  delayMs: number
  addons(platform: string): Addons
  stop(): Promise<void>
}

/** A registry on 127.0.0.1 that serves the SDK and one platform package under the registry's own paths. */
export async function fakeRegistry(platform: string, tarballs: { sdk?: Buffer; platform?: Buffer } = {}): Promise<FakeRegistry> {
  const sdk = tarballs.sdk ?? fakeSdkTarball()
  const native = tarballs.platform ?? fakePlatformTarball(platform)
  const sdkPath = `/${SDK}/-/claude-agent-sdk-${VERSION}.tgz`
  const nativePath = `/${SDK}-${platform}/-/claude-agent-sdk-${platform}-${VERSION}.tgz`
  const registry: FakeRegistry = {
    origin: '',
    requests: [],
    files: new Map([[sdkPath, sdk], [nativePath, native]]),
    delayMs: 0,
    addons: (name) => ({
      'claude-agent-sdk': {
        version: VERSION,
        sdk: { name: SDK, url: `${registry.origin}${sdkPath}`, integrity: integrity(sdk) },
        platforms: { [name]: { name: `${SDK}-${name}`, url: `${registry.origin}${nativePath}`, integrity: integrity(native), os: name.split('-')[0]!, cpu: name.split('-')[1]! } },
      },
    }),
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  }
  const server = http.createServer((req, res) => {
    registry.requests.push(req.url ?? '')
    const body = registry.files.get(req.url ?? '')
    setTimeout(() => {
      if (!body) return void res.writeHead(404).end('no such package')
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length }).end(body)
    }, registry.delayMs)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  registry.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return registry
}
