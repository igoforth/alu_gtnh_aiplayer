// The pack's dataset by download (src/packdata/fetch.ts): the release server is one on 127.0.0.1 here, and the
// databases are a few bytes of zstd. Nothing leaves the machine.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import zlib from 'node:zlib'
import { describe, it } from 'vitest'
import { fetchPackData, packVersion, preparePackData, readAlmanacManifest } from '../src/packdata/fetch.ts'
import type { AlmanacManifest } from '../src/packdata/fetch.ts'
import { tmpDir } from './helpers.ts'

const BRAIN_ROOT = path.resolve(import.meta.dirname, '..')
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')

interface Server {
  origin: string
  requests: string[]
  files: Map<string, Buffer>
  delayMs: number
  /** Pins what the server holds for `version` right now. */
  pin(version: string, build?: string): AlmanacManifest
  stop(): Promise<void>
}

async function releaseServer(): Promise<Server> {
  const server: Server = {
    origin: '',
    requests: [],
    files: new Map(),
    delayMs: 0,
    pin: (version, build = 'b'.repeat(64)) => {
      const file = (kind: string) => {
        const name = `/data-${version}/gtnh-${version}.${kind}sqlite.zst`
        if (!server.files.has(name)) server.files.set(name, zlib.zstdCompressSync(Buffer.from(`${kind}database of ${version}`)))
        return { url: `${server.origin}${name}`, sha256: sha256(server.files.get(name)!) }
      }
      return { releases: { [version]: { build, data: file(''), images: file('images.') } } }
    },
    stop: () => new Promise((resolve) => listener.close(() => resolve())),
  }
  const listener = http.createServer((req, res) => {
    server.requests.push(req.url ?? '')
    const body = server.files.get(req.url ?? '')
    setTimeout(() => {
      if (!body) return void res.writeHead(404).end('no such file')
      res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': body.length }).end(body)
    }, server.delayMs)
  })
  await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve))
  server.origin = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`
  return server
}

async function setup(t: { onTestFinished: (fn: () => void | Promise<void>) => void }) {
  const tmp = tmpDir('aiplayer-almanac-')
  const server = await releaseServer()
  t.onTestFinished(async () => {
    await server.stop()
    tmp.cleanup()
  })
  const dir = path.join(tmp.dir, 'packdata')
  const lines: string[] = []
  const manifestFile = path.join(tmp.dir, 'almanac-data.json')
  const prepare = async (version: string | undefined, manifest: AlmanacManifest, waitMs?: number) => {
    fs.writeFileSync(manifestFile, JSON.stringify(manifest))
    const run = preparePackData({ dir, env: version === undefined ? {} : { AIPLAYER_PACK_VERSION: version }, manifestFile, log: (line) => void lines.push(line), ...(waitMs === undefined ? {} : { waitMs }) })
    await run.ready
    return run
  }
  const read = (name: string) => fs.readFileSync(path.join(dir, name), 'utf8')
  return { tmp, server, dir, lines, prepare, read }
}

describe('the dataset by download', () => {
  it('a directory without one gets the data and the images pinned for the pack version, checked and decompressed, with a line at the start and one at the end; the next start fetches nothing', async (t) => {
    const { server, dir, lines, prepare, read } = await setup(t)
    await prepare('2.9.3', server.pin('2.9.3', '76dd66f4fdfa3348'.padEnd(64, '0')))
    assert.equal(read('data.sqlite'), 'database of 2.9.3')
    assert.equal(read('images.sqlite'), 'images.database of 2.9.3')
    assert.deepEqual(server.requests, ['/data-2.9.3/gtnh-2.9.3.sqlite.zst', '/data-2.9.3/gtnh-2.9.3.images.sqlite.zst'])
    assert.deepEqual(fs.readdirSync(dir).sort(), ['almanac.json', 'data.sqlite', 'images.sqlite'], 'no lock or partial file is left')
    assert.equal(lines.length, 2)
    assert.match(lines[0]!, /^Downloading the GTNH 2\.9\.3 dataset \(build 76dd66f4fdfa3348\) from 127\.0\.0\.1:\d+ into .*: data\.sqlite and images\.sqlite\.$/)
    assert.match(lines[1]!, /^The GTNH 2\.9\.3 dataset is in .*: data\.sqlite 0\.0 MB \(0\.0 MB downloaded\), images\.sqlite 0\.0 MB \(0\.0 MB downloaded\), \d+\.\d s\.$/)

    await prepare('GTNH 2.9.3', server.pin('2.9.3', '76dd66f4fdfa3348'.padEnd(64, '0')))
    assert.equal(server.requests.length, 2)
    assert.equal(lines.length, 2)
  })

  it('a database as large as a real one in pieces is decompressed as it arrives', async (t) => {
    const { server, dir, prepare } = await setup(t)
    const big = Buffer.alloc(8 * 1024 * 1024)
    for (let i = 0; i < big.length; i += 4) big.writeUInt32LE((i * 2654435761) >>> 0, i)
    server.files.set('/data-2.9.3/gtnh-2.9.3.sqlite.zst', zlib.zstdCompressSync(big))
    await prepare('2.9.3', server.pin('2.9.3'))
    assert.equal(sha256(fs.readFileSync(path.join(dir, 'data.sqlite'))), sha256(big))
  })

  it('a file that is not the pinned one is not used, and the brain is told in one line and goes on', async (t) => {
    const { server, dir, lines, prepare } = await setup(t)
    const manifest = server.pin('2.9.3')
    server.files.set('/data-2.9.3/gtnh-2.9.3.sqlite.zst', zlib.zstdCompressSync(Buffer.from('another build')))
    await prepare('2.9.3', manifest)
    assert.deepEqual(fs.readdirSync(dir), [])
    assert.equal(lines.length, 2)
    assert.match(lines[1]!, /^Cannot download the GTNH 2\.9\.3 dataset: http:\/\/127\.0\.0\.1:\d+\/data-2\.9\.3\/gtnh-2\.9\.3\.sqlite\.zst: sha256 mismatch: the download is 0\.0 MB with [0-9a-f]{64}, and almanac-data\.json pins [0-9a-f]{64} \(the release may have been rebuilt since this brain was packed\)\. It was not used\. The brain goes on with what is in .* To place it by hand: download http\S+ and http\S+, decompress them \(zstd -d\) and save them there as data\.sqlite and images\.sqlite\.$/)

    // Not zstd at all, with the right hash and with a wrong one
    lines.length = 0
    server.files.set('/data-2.9.3/gtnh-2.9.3.sqlite.zst', Buffer.from('this is not zstd, however long it goes on '.repeat(50)))
    await prepare('2.9.3', manifest)
    assert.match(lines[1]!, /sha256 mismatch/)
    lines.length = 0
    await prepare('2.9.3', server.pin('2.9.3'))
    assert.match(lines[1]!, /^Cannot download the GTNH 2\.9\.3 dataset: http\S+: cannot decompress it: /)
    assert.deepEqual(fs.readdirSync(dir), [])
  })

  it('without a connection the brain goes on, and the data that did arrive stays when the images fail', async (t) => {
    const { server, dir, lines, prepare, read } = await setup(t)
    const manifest = server.pin('2.9.3')
    server.files.delete('/data-2.9.3/gtnh-2.9.3.images.sqlite.zst')
    await prepare('2.9.3', manifest)
    assert.equal(read('data.sqlite'), 'database of 2.9.3')
    assert.equal(fs.existsSync(path.join(dir, 'images.sqlite')), false)
    assert.match(lines.at(-1)!, /^Cannot download the GTNH 2\.9\.3 dataset: http\S+images\.sqlite\.zst: the server answered HTTP 404\./)

    // The next start asks for the images only
    server.requests.length = 0
    lines.length = 0
    server.pin('2.9.3')
    await prepare('2.9.3', manifest)
    assert.deepEqual(server.requests, ['/data-2.9.3/gtnh-2.9.3.images.sqlite.zst'])
    assert.match(lines[0]!, /: images\.sqlite\.$/)
    assert.equal(read('images.sqlite'), 'images.database of 2.9.3')

    await server.stop()
    fs.rmSync(dir, { recursive: true })
    lines.length = 0
    await prepare('2.9.3', manifest)
    assert.match(lines.at(-1)!, /^Cannot download the GTNH 2\.9\.3 dataset: http\S+: fetch failed: ECONNREFUSED/)
  })

  it('files someone placed are used as they are: a data.sqlite is never replaced, nor are images fetched beside it, and an export in files is left alone', async (t) => {
    const { server, dir, lines, prepare, read } = await setup(t)
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(dir, 'data.sqlite'), 'placed by hand')
    await prepare('2.9.3', server.pin('2.9.3'))
    assert.equal(read('data.sqlite'), 'placed by hand')
    assert.deepEqual(fs.readdirSync(dir), ['data.sqlite'])
    // Nor does a missing or unknown version get a line when there is a dataset
    await prepare(undefined, server.pin('2.9.3'))
    await prepare('3.0.0', server.pin('2.9.3'))
    assert.deepEqual(lines, [])
    assert.equal(server.requests.length, 0)

    fs.rmSync(path.join(dir, 'data.sqlite'))
    fs.writeFileSync(path.join(dir, 'meta.json'), '{}')
    await prepare('2.9.3', server.pin('2.9.3'))
    assert.deepEqual(fs.readdirSync(dir), ['meta.json'])
    assert.deepEqual(lines, [])
    assert.equal(server.requests.length, 0)
  })

  it('a dataset this code fetched is replaced when the pack version or the pin changes, unless someone changed the file since', async (t) => {
    const { server, lines, prepare, read, dir } = await setup(t)
    const both = { releases: { ...server.pin('2.9.2').releases, ...server.pin('2.9.3').releases } }
    await prepare('2.9.2', both)
    assert.equal(read('data.sqlite'), 'database of 2.9.2')
    await prepare('2.9.3', both)
    assert.equal(read('data.sqlite'), 'database of 2.9.3')
    assert.equal(read('images.sqlite'), 'images.database of 2.9.3')
    assert.equal(server.requests.length, 4)

    // The release was rebuilt and pinned again
    server.files.set('/data-2.9.3/gtnh-2.9.3.sqlite.zst', zlib.zstdCompressSync(Buffer.from('database of 2.9.3, rebuilt')))
    await prepare('2.9.3', server.pin('2.9.3', 'c'.repeat(64)))
    assert.equal(read('data.sqlite'), 'database of 2.9.3, rebuilt')
    assert.equal(server.requests.length, 5, 'the images did not change')

    // A version that is not pinned: the dataset stays, and a line says which it is
    lines.length = 0
    await prepare('3.0.0', both)
    assert.equal(lines.length, 1)
    assert.match(lines[0]!, /^No dataset is downloaded: this brain pins none for pack version 3\.0\.0 \(it has 2\.9\.2, 2\.9\.3\); the one in .* is for 2\.9\.3\. docs\/PACKDATA\.md says how to export one\.$/)

    fs.writeFileSync(path.join(dir, 'data.sqlite'), 'edited by hand')
    await prepare('2.9.2', both)
    assert.equal(read('data.sqlite'), 'edited by hand')
    assert.equal(server.requests.length, 5)
  })

  it('an unknown or unpinned pack version downloads nothing and says so in one line', async (t) => {
    const { server, dir, lines, prepare } = await setup(t)
    await prepare(undefined, server.pin('2.9.3'))
    await prepare('2.8.4', server.pin('2.9.3'))
    assert.equal(lines.length, 2)
    assert.match(lines[0]!, /^No dataset is downloaded: the server's pack version is not known \(AIPLAYER_PACK_VERSION is not set; the pinned versions are 2\.9\.3\)\. Put a data\.sqlite into .* by hand, or see docs\/PACKDATA\.md\.$/)
    assert.match(lines[1]!, /^No dataset is downloaded: this brain pins none for pack version 2\.8\.4 \(it has 2\.9\.3\)\. docs\/PACKDATA\.md says how to export one\.$/)
    assert.equal(server.requests.length, 0)
    assert.equal(fs.existsSync(dir), false)
    assert.equal(packVersion({ AIPLAYER_PACK_VERSION: ' GTNH 2.9.3 ' }), '2.9.3')
    assert.equal(packVersion({ AIPLAYER_PACK_VERSION: 'v2.9.0' }), '2.9.0')
    assert.equal(packVersion({ AIPLAYER_PACK_VERSION: '' }), undefined)
    assert.equal(packVersion({}), undefined)
  })

  it('the start waits only so long: the brain goes on, and the download finishes behind it', async (t) => {
    const { server, dir, lines, prepare, read } = await setup(t)
    server.delayMs = 400
    const run = await prepare('2.9.3', server.pin('2.9.3'), 50)
    assert.equal(fs.existsSync(path.join(dir, 'data.sqlite')), false)
    assert.match(lines.at(-1)!, /^The GTNH 2\.9\.3 dataset is still downloading after 0 s; the brain starts with what is in .* now and reads the dataset at its next start\.$/)
    await run.settled
    assert.equal(read('data.sqlite'), 'database of 2.9.3')
    assert.equal(read('images.sqlite'), 'images.database of 2.9.3')
  })

  it('several brains started together end with one dataset, downloaded once', async (t) => {
    const { tmp, server, dir } = await setup(t)
    server.delayMs = 300
    const manifestFile = path.join(tmp.dir, 'pins.json')
    fs.writeFileSync(manifestFile, JSON.stringify(server.pin('2.9.3')))
    const script = path.join(tmp.dir, 'prepare.mjs')
    fs.writeFileSync(
      script,
      [
        `const { preparePackData } = await import(${JSON.stringify(pathToFileURL(path.join(BRAIN_ROOT, 'src', 'packdata', 'fetch.ts')).href)})`,
        "await preparePackData({ dir: process.argv[3], env: { AIPLAYER_PACK_VERSION: '2.9.3' }, manifestFile: process.argv[2], log: (line) => console.error(line) }).ready",
        "const fs = await import('node:fs')",
        "console.log(fs.readFileSync(process.argv[3] + '/data.sqlite', 'utf8') + '|' + fs.readFileSync(process.argv[3] + '/images.sqlite', 'utf8'))",
      ].join('\n'),
    )
    const env = { ...process.env }
    delete env.NODE_USE_ENV_PROXY
    const runs = await Promise.all(
      Array.from({ length: 7 }, () =>
        new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
          const child = spawn(process.execPath, [script, manifestFile, dir], { env, stdio: ['ignore', 'pipe', 'pipe'] })
          let out = ''
          let err = ''
          child.stdout.on('data', (d: Buffer) => (out += d.toString()))
          child.stderr.on('data', (d: Buffer) => (err += d.toString()))
          child.on('exit', (code) => resolve({ code, out, err }))
        }),
      ),
    )
    for (const run of runs) {
      assert.equal(run.code, 0, run.err)
      assert.equal(run.out.trim(), 'database of 2.9.3|images.database of 2.9.3')
    }
    assert.equal(server.requests.length, 2, `one brain downloads and the others wait: ${server.requests.join(' ')}`)
    assert.equal(runs.filter((run) => run.err.includes('Downloading the GTNH 2.9.3 dataset')).length, 1)
    assert.deepEqual(fs.readdirSync(dir).sort(), ['almanac.json', 'data.sqlite', 'images.sqlite'])
  }, 60_000)

  it('the manifest in the tree pins the two files of every release by an https URL and a sha256', () => {
    const manifest = readAlmanacManifest()
    assert.ok(Object.keys(manifest.releases).includes('2.9.3'))
    for (const [version, release] of Object.entries(manifest.releases)) {
      assert.match(version, /^\d+\.\d+\.\d+/)
      assert.match(release.build, /^[0-9a-f]{16,64}$/)
      assert.equal(release.data.url, `https://github.com/igoforth/gtnh-almanac/releases/download/data-${version}/gtnh-${version}.sqlite.zst`)
      assert.equal(release.images.url, `https://github.com/igoforth/gtnh-almanac/releases/download/data-${version}/gtnh-${version}.images.sqlite.zst`)
      assert.notEqual(release.data.sha256, release.images.sha256)
    }
    assert.throws(() => readAlmanacManifest(path.join(BRAIN_ROOT, 'package.json')), /lists no releases/)
  })
})

describe('fetchPackData', () => {
  it('says which databases it fetched', async (t) => {
    const { server, dir } = await setup(t)
    const release = server.pin('2.9.3').releases['2.9.3']!
    assert.deepEqual(await fetchPackData({ dir, version: '2.9.3', release, log: () => {} }), ['data', 'images'])
    assert.deepEqual(await fetchPackData({ dir, version: '2.9.3', release, log: () => {} }), [])
  })
})
