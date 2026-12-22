// The Agent SDK as an add-on (src/llm/addon.ts, src/llm/agent-sdk.ts): fetched from a registry that is a server on
// 127.0.0.1 here, with tarballs a few hundred bytes long. Nothing leaves the machine.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import zlib from 'node:zlib'
import { describe, it } from 'vitest'
import { AddonError, addonPlatform, addonsDir, ensureAgentSdk, extractTarGz, installedAgentSdk, readAddons } from '../src/llm/addon.ts'
import type { Addons } from '../src/llm/addon.ts'
import { loadSdkQuery } from '../src/llm/agent-sdk.ts'
import type { QueryFn } from '../src/llm/claude-code.ts'
import { SDK, VERSION, fakePlatformTarball, fakeRegistry, integrity, tarGz } from './fixture-addon.ts'
import { tmpDir } from './helpers.ts'

const BRAIN_ROOT = path.resolve(import.meta.dirname, '..')

const PLATFORM = 'linux-x64'
const leftovers = (dir: string) => fs.readdirSync(dir).filter((name) => name.startsWith('.'))

async function setup(t: { onTestFinished: (fn: () => void | Promise<void>) => void }, tarballs: { sdk?: Buffer; platform?: Buffer } = {}) {
  const tmp = tmpDir('aiplayer-addon-')
  const registry = await fakeRegistry(PLATFORM, tarballs)
  t.onTestFinished(async () => {
    await registry.stop()
    tmp.cleanup()
  })
  const dir = path.join(tmp.dir, 'addons')
  const lines: string[] = []
  return { tmp, registry, dir, lines, opts: { addons: registry.addons(PLATFORM), dir, platform: PLATFORM, log: (line: string) => void lines.push(line) } }
}

describe('the Agent SDK add-on', () => {
  it('is downloaded, checked and unpacked into one tree, with a line when it starts and one when it is ready; the next load only looks at the tree', async (t) => {
    const { registry, dir, lines, opts } = await setup(t)
    const installed = await ensureAgentSdk(opts)
    const tree = path.join(dir, `claude-agent-sdk-${VERSION}-${PLATFORM}`)
    assert.deepEqual(installed, {
      dir: tree,
      entry: path.join(tree, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs'),
      executable: path.join(tree, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${PLATFORM}`, 'claude'),
      version: VERSION,
      platform: PLATFORM,
    })
    assert.equal(fs.readFileSync(installed.executable, 'utf8'), '#!/bin/sh\necho fake claude\n')
    assert.equal(fs.statSync(installed.executable).mode & 0o111, 0o111, 'the executable can be run')
    assert.equal(fs.statSync(installed.entry).mode & 0o111, 0)
    const marker = JSON.parse(fs.readFileSync(path.join(tree, 'installed.json'), 'utf8')) as { sdk: { integrity: string }; executable: { integrity: string } }
    assert.equal(marker.sdk.integrity, opts.addons['claude-agent-sdk'].sdk.integrity)
    assert.equal(marker.executable.integrity, opts.addons['claude-agent-sdk'].platforms[PLATFORM]!.integrity)
    assert.deepEqual(registry.requests, [`/${SDK}/-/claude-agent-sdk-${VERSION}.tgz`, `/${SDK}-${PLATFORM}/-/claude-agent-sdk-${PLATFORM}-${VERSION}.tgz`])
    assert.deepEqual(fs.readdirSync(dir), [`claude-agent-sdk-${VERSION}-${PLATFORM}`], 'no lock, work directory or tarball is left')
    assert.equal(lines.length, 2)
    assert.match(lines[0]!, /^downloading the Claude Agent SDK 9\.8\.7 for linux-x64 from 127\.0\.0\.1:\d+ into /)
    assert.match(lines[1]!, /^the Claude Agent SDK 9\.8\.7 for linux-x64 is ready in .*: downloaded 0\.0 MB \(0\.0 MB \+ 0\.0 MB\), 0\.0 MB unpacked, \d+\.\d s$/)

    assert.deepEqual(await ensureAgentSdk(opts), installed)
    assert.equal(registry.requests.length, 2)
    assert.equal(lines.length, 2)
  })

  it('callers in one process share one download', async (t) => {
    const { registry, opts } = await setup(t)
    registry.delayMs = 100
    const [a, b, c] = await Promise.all([ensureAgentSdk(opts), ensureAgentSdk(opts), ensureAgentSdk(opts)])
    assert.deepEqual(a, b)
    assert.deepEqual(a, c)
    assert.equal(registry.requests.length, 2)
  })

  it('a tree that is cut short or made from other tarballs is not used, and is replaced', async (t) => {
    const { registry, dir, opts } = await setup(t)
    const installed = await ensureAgentSdk(opts)
    fs.writeFileSync(installed.executable, 'cut')
    assert.equal(installedAgentSdk(opts), undefined)
    assert.deepEqual(await ensureAgentSdk(opts), installed)
    assert.equal(fs.readFileSync(installed.executable, 'utf8'), '#!/bin/sh\necho fake claude\n')
    assert.equal(registry.requests.length, 4)

    const marker = path.join(installed.dir, 'installed.json')
    fs.writeFileSync(marker, fs.readFileSync(marker, 'utf8').replace(opts.addons['claude-agent-sdk'].sdk.integrity, integrity(Buffer.from('other'))))
    assert.equal(installedAgentSdk(opts), undefined)
    fs.rmSync(marker)
    assert.equal(installedAgentSdk(opts), undefined, 'a tree without its marker is not a tree')
    await ensureAgentSdk(opts)
    assert.ok(installedAgentSdk(opts))
    assert.deepEqual(leftovers(dir), [])
  })

  it('a tarball that is not the pinned one is named and not unpacked', async (t) => {
    const { registry, dir, opts } = await setup(t)
    const nativePath = `/${SDK}-${PLATFORM}/-/claude-agent-sdk-${PLATFORM}-${VERSION}.tgz`
    registry.files.set(nativePath, fakePlatformTarball('other'))
    await assert.rejects(ensureAgentSdk(opts), (e: Error) => {
      assert.ok(e instanceof AddonError)
      assert.match(e.message, /^integrity mismatch for claude-agent-sdk-linux-x64-9\.8\.7\.tgz downloaded from http:\/\/127\.0\.0\.1:\d+\/@anthropic-ai\/claude-agent-sdk-linux-x64\/-\/claude-agent-sdk-linux-x64-9\.8\.7\.tgz: it is 0\.0 MB with sha512-\S+, and addons\.json pins sha512-\S+\. It was not used$/)
      return true
    })
    assert.deepEqual(fs.readdirSync(dir), [])
  })

  it('an entry that would be written outside the tree refuses the whole archive', async (t) => {
    for (const [name, entry] of [
      ['parent', { name: 'package/../../evil.txt', data: 'x' }],
      ['absolute', { name: '/tmp/evil.txt', data: 'x' }],
      ['backslash', { name: 'package\\..\\..\\evil.txt', data: 'x' }],
      ['drive', { name: 'C:/evil.txt', data: 'x' }],
      ['link', { name: 'package/claude', type: '2', link: '/bin/sh' }],
    ] as const) {
      const { tmp, dir, opts } = await setup(t, { platform: tarGz([{ name: 'package/package.json', data: '{}' }, entry, { name: 'package/claude', data: 'x' }]) })
      await assert.rejects(ensureAgentSdk(opts), (e: Error) => {
        assert.ok(e instanceof AddonError, name)
        assert.match(e.message, name === 'link' ? /is refused: the entry "package\/claude" is a link or a device/ : /is refused: the entry .* would be written outside the directory it is unpacked into/, name)
        return true
      })
      assert.deepEqual(fs.readdirSync(dir), [], name)
      assert.deepEqual(fs.readdirSync(tmp.dir), ['addons'], name)
    }
  })

  it('unpacks long names, directories and empty files, and says when an archive is cut short', async (t) => {
    const tmp = tmpDir('aiplayer-addon-')
    t.onTestFinished(tmp.cleanup)
    const long = `package/${'d'.repeat(60)}/${'e'.repeat(60)}/file.txt`
    const pax = `path=${long}\n`
    const record = `${pax.length + 4} ${pax}`
    assert.equal(Buffer.byteLength(record), pax.length + 4)
    const big = Buffer.alloc(200_000, 'abc')
    const archive = path.join(tmp.dir, 'a.tgz')
    fs.writeFileSync(archive, tarGz([
      { name: 'package/', type: '5' },
      { name: 'package/sub/', type: '5' },
      { name: 'package/sub/empty', data: '' },
      { name: 'PaxHeader/x', type: 'x', data: record },
      { name: 'package/short', data: 'long one' },
      { name: 'package/big.bin', data: big },
    ]))
    const dest = path.join(tmp.dir, 'out')
    fs.mkdirSync(dest)
    assert.deepEqual(await extractTarGz(archive, dest), { files: 3, bytes: 8 + big.length })
    assert.equal(fs.readFileSync(path.join(dest, 'sub', 'empty'), 'utf8'), '')
    assert.equal(fs.readFileSync(path.join(dest, 'd'.repeat(60), 'e'.repeat(60), 'file.txt'), 'utf8'), 'long one')
    assert.deepEqual(fs.readFileSync(path.join(dest, 'big.bin')), big)

    const cut = path.join(tmp.dir, 'cut.tgz')
    const whole = zlib.gunzipSync(fs.readFileSync(archive))
    fs.writeFileSync(cut, zlib.gzipSync(whole.subarray(0, whole.length - 3000)))
    fs.mkdirSync(path.join(tmp.dir, 'out2'))
    await assert.rejects(extractTarGz(cut, path.join(tmp.dir, 'out2')), /cut\.tgz is damaged: it ends in the middle of an entry/)
    fs.writeFileSync(cut, 'not gzip at all')
    await assert.rejects(extractTarGz(cut, path.join(tmp.dir, 'out2')), /cut\.tgz cannot be unpacked: /)
  })

  it('several brains started together end with one good tree, downloaded once', async (t) => {
    const { tmp, registry, dir, opts } = await setup(t)
    registry.delayMs = 300
    const addonsFile = path.join(tmp.dir, 'addons.json')
    fs.writeFileSync(addonsFile, JSON.stringify(opts.addons))
    const script = path.join(tmp.dir, 'install.mjs')
    fs.writeFileSync(
      script,
      [
        `const { ensureAgentSdk, readAddons } = await import(${JSON.stringify(pathToFileURL(path.join(BRAIN_ROOT, 'src', 'llm', 'addon.ts')).href)})`,
        `const installed = await ensureAgentSdk({ addons: readAddons(process.argv[2]), dir: process.argv[3], platform: ${JSON.stringify(PLATFORM)}, log: (line) => console.error(line) })`,
        'const sdk = await import(new URL(`file://${installed.entry}`).href)',
        'console.log(JSON.stringify({ installed, mark: sdk.query({}).mark }))',
      ].join('\n'),
    )
    const env = { ...process.env }
    delete env.NODE_USE_ENV_PROXY
    const runs = await Promise.all(
      Array.from({ length: 7 }, () =>
        new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
          const child = spawn(process.execPath, [script, addonsFile, dir], { env, stdio: ['ignore', 'pipe', 'pipe'] })
          let out = ''
          let err = ''
          child.stdout.on('data', (d: Buffer) => (out += d.toString()))
          child.stderr.on('data', (d: Buffer) => (err += d.toString()))
          child.on('exit', (code) => resolve({ code, out, err }))
        }),
      ),
    )
    const tree = path.join(dir, `claude-agent-sdk-${VERSION}-${PLATFORM}`)
    for (const run of runs) {
      assert.equal(run.code, 0, run.err)
      const said = JSON.parse(run.out) as { installed: { dir: string }; mark: string }
      assert.equal(said.installed.dir, tree)
      assert.equal(said.mark, 'fake')
    }
    assert.equal(registry.requests.length, 2, `one brain downloads and the others wait: ${registry.requests.join(' ')}`)
    assert.equal(runs.filter((run) => run.err.includes('downloading the Claude Agent SDK')).length, 1)
    assert.deepEqual(fs.readdirSync(dir), [`claude-agent-sdk-${VERSION}-${PLATFORM}`])
    assert.ok(installedAgentSdk(opts))
  }, 60_000)

  it('a lock left by a brain that died is taken over', async (t) => {
    const { dir, opts } = await setup(t)
    fs.mkdirSync(dir, { recursive: true })
    const lock = path.join(dir, `.claude-agent-sdk-${VERSION}-${PLATFORM}.lock`)
    fs.writeFileSync(lock, '1\n')
    const old = new Date(Date.now() - 120_000)
    fs.utimesSync(lock, old, old)
    const abandoned = path.join(dir, `.claude-agent-sdk-${VERSION}-${PLATFORM}.1-abcd.tmp`)
    fs.mkdirSync(abandoned)
    const longAgo = new Date(Date.now() - 2 * 3_600_000)
    fs.utimesSync(abandoned, longAgo, longAgo)
    await ensureAgentSdk(opts)
    assert.deepEqual(fs.readdirSync(dir), [`claude-agent-sdk-${VERSION}-${PLATFORM}`])
  })

  it('without a connection it says which two files to put where, and uses them once they are there', async (t) => {
    const { registry, dir, lines, opts } = await setup(t)
    const sdkUrl = opts.addons['claude-agent-sdk'].sdk.url
    const nativeUrl = opts.addons['claude-agent-sdk'].platforms[PLATFORM]!.url
    const files = new Map(registry.files)
    await registry.stop()
    await assert.rejects(ensureAgentSdk(opts), (e: Error) => {
      assert.ok(e instanceof AddonError)
      assert.ok(e.message.startsWith(`cannot download the Claude Agent SDK, which Claude Code needs: ${sdkUrl}: fetch failed: ECONNREFUSED`), e.message)
      assert.ok(e.message.includes(`download these two files elsewhere and put them, under these names, into ${dir}: ${sdkUrl} (as claude-agent-sdk-${VERSION}.tgz) and ${nativeUrl} (as claude-agent-sdk-${PLATFORM}-${VERSION}.tgz).`), e.message)
      return true
    })
    assert.deepEqual(fs.readdirSync(dir), [])

    const sdkFile = path.join(dir, `claude-agent-sdk-${VERSION}.tgz`)
    const nativeFile = path.join(dir, `claude-agent-sdk-${PLATFORM}-${VERSION}.tgz`)
    fs.writeFileSync(sdkFile, files.get(new URL(sdkUrl).pathname)!)
    fs.writeFileSync(nativeFile, 'the wrong file')
    await assert.rejects(ensureAgentSdk(opts), (e: Error) => {
      assert.ok(e.message.startsWith(`integrity mismatch for ${nativeFile}: it is 0.0 MB with sha512-`), e.message)
      assert.match(e.message, /Replace the file with that download, or delete it so that the brain downloads it$/)
      return true
    })
    assert.equal(fs.readFileSync(nativeFile, 'utf8'), 'the wrong file', 'a file placed by hand is left alone')

    fs.writeFileSync(nativeFile, files.get(new URL(nativeUrl).pathname)!)
    lines.length = 0
    const installed = await ensureAgentSdk(opts)
    assert.equal(fs.readFileSync(installed.executable, 'utf8'), '#!/bin/sh\necho fake claude\n')
    assert.equal(lines.length, 1)
    assert.match(lines[0]!, /is ready in .*: taken from the two tarballs in /)
    assert.deepEqual(fs.readdirSync(dir).sort(), [`claude-agent-sdk-${VERSION}`, `claude-agent-sdk-${PLATFORM}-${VERSION}.tgz`, `claude-agent-sdk-${VERSION}.tgz`].map((n) => (n === `claude-agent-sdk-${VERSION}` ? `${n}-${PLATFORM}` : n)).sort())
  })

  it('a platform without a Claude Code build is said to be one, and nothing is fetched', async (t) => {
    const { registry, dir, opts } = await setup(t)
    await assert.rejects(ensureAgentSdk({ ...opts, platform: 'freebsd-x64' }), (e: Error) => {
      assert.ok(e instanceof AddonError)
      assert.equal(e.message, 'the Claude Agent SDK 9.8.7 has no Claude Code build for this platform (freebsd-x64); it has them for linux-x64. Claude Code cannot be used from this machine; choose a provider with an API key instead')
      return true
    })
    assert.equal(registry.requests.length, 0)
    assert.equal(fs.existsSync(dir), false)
  })

  it('names platforms the way the SDK names its packages, and finds the add-on directory', () => {
    assert.equal(addonPlatform({ platform: 'linux', arch: 'x64', musl: false }), 'linux-x64')
    assert.equal(addonPlatform({ platform: 'linux', arch: 'arm64', musl: true }), 'linux-arm64-musl')
    assert.equal(addonPlatform({ platform: 'win32', arch: 'x64', musl: true }), 'win32-x64')
    assert.equal(addonPlatform({ platform: 'darwin', arch: 'arm64' }), 'darwin-arm64')
    assert.equal(addonPlatform(), `${process.platform}-${process.arch}${process.platform === 'linux' && (process.report.getReport() as unknown as { header: { glibcVersionRuntime?: string } }).header.glibcVersionRuntime === undefined ? '-musl' : ''}`)
    const absolute = path.resolve('/srv/game/aiplayer/runtime/addons')
    assert.equal(addonsDir({ AIPLAYER_ADDONS_DIR: absolute }), absolute)
    assert.equal(addonsDir({ AIPLAYER_DATA_DIR: path.resolve('/srv/data') }), path.resolve('/srv/data', 'addons'))
    assert.equal(addonsDir({}), path.join(BRAIN_ROOT, 'data', 'addons'))
    assert.throws(() => addonsDir({ AIPLAYER_ADDONS_DIR: 'relative/addons' }), /AIPLAYER_ADDONS_DIR must be an absolute path/)
  })

  it('reads addons.json and refuses one that pins nothing', (t) => {
    const tmp = tmpDir('aiplayer-addon-')
    t.onTestFinished(tmp.cleanup)
    const file = path.join(tmp.dir, 'addons.json')
    const good: Addons = {
      'claude-agent-sdk': {
        version: VERSION,
        sdk: { name: SDK, url: `https://registry.npmjs.org/${SDK}/-/claude-agent-sdk-${VERSION}.tgz`, integrity: integrity(Buffer.from('a')) },
        platforms: { 'linux-x64-musl': { name: `${SDK}-linux-x64-musl`, url: `https://registry.npmjs.org/${SDK}-linux-x64-musl/-/claude-agent-sdk-linux-x64-musl-${VERSION}.tgz`, integrity: integrity(Buffer.from('b')), os: 'linux', cpu: 'x64', libc: 'musl' } },
      },
    }
    fs.writeFileSync(file, JSON.stringify(good))
    assert.deepEqual(readAddons(file), good)
    const broken = (change: (a: Addons['claude-agent-sdk']) => void, message: RegExp) => {
      const copy = structuredClone(good)
      change(copy['claude-agent-sdk'])
      fs.writeFileSync(file, JSON.stringify(copy))
      assert.throws(() => readAddons(file), message)
    }
    broken((a) => void (a.sdk.integrity = 'sha1-abc'), /the SDK package is not pinned by a sha512 integrity/)
    broken((a) => void (a.sdk.url = 'file:///etc/passwd'), /the SDK package has no usable url/)
    broken((a) => void (a.platforms['linux-x64-musl']!.url = 'https://registry.npmjs.org/x/'), /does not end in a \.tgz file name/)
    broken((a) => void (a.version = '../1'), /does not describe the Claude Agent SDK/)
    assert.throws(() => readAddons(path.join(tmp.dir, 'none.json')), /cannot read .*none\.json/)
  })
})

describe('loading the Agent SDK', () => {
  const never: typeof fetch = () => Promise.reject(new Error('nothing may be fetched'))
  const notInstalled = () => Promise.reject(Object.assign(new Error(`Cannot find package '${SDK}' imported from /brain/src/llm/agent-sdk.ts`), { code: 'ERR_MODULE_NOT_FOUND' }))

  it('takes the installed package when there is one, and leaves the add-on alone', async (t) => {
    if (!fs.existsSync(path.join(BRAIN_ROOT, 'node_modules', SDK, 'package.json'))) return t.skip('the Agent SDK is not installed')
    const { tmp, registry, dir, opts } = await setup(t)
    const addonsFile = path.join(tmp.dir, 'addons.json')
    fs.writeFileSync(addonsFile, JSON.stringify(opts.addons))
    const real = await import('@anthropic-ai/claude-agent-sdk')
    assert.equal(await loadSdkQuery({ addonsFile, env: { AIPLAYER_ADDONS_DIR: dir }, platform: PLATFORM, fetch: never }), real.query)
    assert.equal(registry.requests.length, 0)
    assert.equal(fs.existsSync(dir), false)
  })

  it("without one it installs the add-on and loads the SDK from it; query() starts the add-on's executable unless the options name another", async (t) => {
    const { tmp, dir, lines, opts } = await setup(t)
    const addonsFile = path.join(tmp.dir, 'addons.json')
    fs.writeFileSync(addonsFile, JSON.stringify(opts.addons))
    const query = (await loadSdkQuery({ importInstalled: notInstalled, addonsFile, env: { AIPLAYER_ADDONS_DIR: dir }, platform: PLATFORM, log: (line) => void lines.push(line) })) as unknown as (
      params: Parameters<QueryFn>[0],
    ) => { mark: string; from: string; params: Parameters<QueryFn>[0] }
    const tree = path.join(dir, `claude-agent-sdk-${VERSION}-${PLATFORM}`)
    const started = query({ prompt: 'hello', options: { model: 'sonnet' } })
    assert.equal(started.mark, 'fake')
    assert.equal(started.from, pathToFileURL(path.join(tree, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs')).href)
    assert.deepEqual(started.params, { prompt: 'hello', options: { model: 'sonnet', pathToClaudeCodeExecutable: path.join(tree, 'node_modules', '@anthropic-ai', `claude-agent-sdk-${PLATFORM}`, 'claude') } })
    assert.equal(query({ prompt: 'hello', options: { pathToClaudeCodeExecutable: '/opt/claude' } }).params.options?.pathToClaudeCodeExecutable, '/opt/claude')
    assert.equal(lines.length, 2)
  })

  it('a working tree without the package says to install it; an installed SDK that breaks is not papered over by the add-on', async (t) => {
    const { tmp, registry } = await setup(t)
    await assert.rejects(loadSdkQuery({ importInstalled: notInstalled, addonsFile: path.join(tmp.dir, 'none.json'), env: {}, fetch: never }), /@anthropic-ai\/claude-agent-sdk is not installed \(run pnpm install in the brain's directory\), and this is not a packaged brain/)
    await assert.rejects(loadSdkQuery({ importInstalled: () => Promise.reject(new SyntaxError('Unexpected token')), env: {}, fetch: never }), /Unexpected token/)
    await assert.rejects(loadSdkQuery({ importInstalled: () => Promise.resolve({}), env: {}, fetch: never }), /is not the Claude Agent SDK: it exports no query\(\)/)
    assert.equal(registry.requests.length, 0)
  })
})
