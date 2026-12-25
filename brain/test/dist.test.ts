// The packed brain (`pnpm dist`, scripts/dist.ts): what is in the archive, that it is described truthfully by its
// manifest and addons.json, and that a brain unpacked from it runs with nothing but Node.
// The tests that need the archive pack one themselves from the working tree, which takes the web panel's build
// (`pnpm build:panel`); without it they are skipped. With AIPLAYER_DIST set to a directory holding brain.zip and
// manifest.json (CI: the artifact it uploads), that archive is the one tested.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { AGENT_SDK, PANEL_INDEX, addonsFromLockfile, buildDist, importedPackages, plannerReferences } from '../scripts/dist.ts'
import type { Addons, Manifest } from '../scripts/dist.ts'
import { readZip, writeZip } from '../scripts/zip.ts'
import type { ZipEntry } from '../scripts/zip.ts'
import { loadResources } from '../src/i18n/index.ts'
import { addonPlatform } from '../src/llm/addon.ts'
import { readAlmanacManifest } from '../src/packdata/fetch.ts'
import type { AlmanacManifest } from '../src/packdata/fetch.ts'
import { DEVELOPMENT_VERSION, brainVersion } from '../src/version.ts'
import { fakeRegistry, tarGz } from './fixture-addon.ts'
import { tmpDir, waitFor } from './helpers.ts'
import { MockBridge } from './mock-bridge.ts'
import { MockLlm, talkRelay } from './mock-llm.ts'

const BRAIN_ROOT = path.resolve(import.meta.dirname, '..')
const ARTIFACT = process.env.AIPLAYER_DIST
const available = ARTIFACT !== undefined || fs.existsSync(PANEL_INDEX)

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex')
const source = (p: string, text: string): ZipEntry => ({ path: p, data: Buffer.from(text) })

let loading: Promise<{ zip: Buffer; manifest: Manifest; entries: ZipEntry[] }> | undefined
/** The archive under test, read or packed once for the whole file. */
function dist(): Promise<{ zip: Buffer; manifest: Manifest; entries: ZipEntry[] }> {
  loading ??= (async () => {
    if (ARTIFACT === undefined) {
      const built = await buildDist()
      return { zip: built.zip, manifest: built.manifest, entries: readZip(built.zip) }
    }
    const dir = path.resolve(BRAIN_ROOT, ARTIFACT)
    const zip = fs.readFileSync(path.join(dir, 'brain.zip'))
    return { zip, manifest: JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as Manifest, entries: readZip(zip) }
  })()
  return loading
}

describe('the archive format', () => {
  it('gives the same bytes whatever order the entries come in, and reads back what was written', () => {
    const entries = [source('b/two.txt', 'two'.repeat(500)), source('a.txt', ''), source('b/one.bin', '\u0000\u0001\u0002'), source('名字.md', '内容')]
    const zip = writeZip(entries)
    assert.deepEqual(writeZip([...entries].reverse()), zip)
    const read = readZip(zip)
    assert.deepEqual(read.map((e) => e.path), ['a.txt', 'b/one.bin', 'b/two.txt', '名字.md'])
    for (const e of read) assert.deepEqual(e.data, entries.find((x) => x.path === e.path)!.data, e.path)
  })

  it('refuses paths that would leave the directory it is unpacked to, and the same path twice', () => {
    for (const bad of ['../a', 'a/../b', '/a', 'a//b', 'a\\b', './a', '']) assert.throws(() => writeZip([source(bad, 'x')]), /not a plain relative path/, bad)
    assert.throws(() => writeZip([source('a', 'x'), source('a', 'y')]), /there twice/)
  })

  it('notices a damaged entry', () => {
    const zip = writeZip([source('a.txt', 'stored as it is')])
    zip[zip.indexOf('stored')] ^= 1
    assert.throws(() => readZip(zip), /damaged/)
  })
})

describe('what the sources need', () => {
  it('finds the packages and subpaths imported at run time, not the type-only imports', () => {
    const found = importedPackages([
      source('src/a.ts', "import fs from 'node:fs'\nimport { createInstance } from 'i18next'\nimport type { X } from 'types-only'\nimport {\n  a,\n  b,\n} from '@scope/pkg/sub/x.js'\nimport './local.ts'\n"),
      source('src/b.mjs', "export { y } from '@scope/pkg/y.js'\nconst late = await import('lazy-one')\nimport 'side-effect'\n"),
      source('src/notes.md', "import nothing from 'not-code'\n"),
    ])
    assert.deepEqual([...found], [['@scope/pkg', ['./sub/x.js', './y.js']], ['i18next', ['.']], ['lazy-one', ['.']], ['side-effect', ['.']]])
  })

  it('finds the planner files the sources load, not the ones only named for their types', () => {
    const found = plannerReferences([
      source('src/planner/a.ts', "import * as native from '../../vendor/gtnh-planner/dist/catalog.mjs'\nimport type { T } from '../../vendor/gtnh-planner/dist/catalog.d.mts'\nconst url = new URL('../../vendor/gtnh-planner/dist/highs.wasm', import.meta.url)\n"),
    ])
    assert.deepEqual(found, ['dist/catalog.mjs', 'dist/highs.wasm'])
  })
})

describe('the version', () => {
  it("is what the packed brain's VERSION file says, and the development version in a working tree", (t) => {
    const tmp = tmpDir('aiplayer-version-')
    t.onTestFinished(tmp.cleanup)
    const file = path.join(tmp.dir, 'VERSION')
    assert.equal(brainVersion(file), DEVELOPMENT_VERSION)
    fs.writeFileSync(file, '2.9.0-7\n')
    assert.equal(brainVersion(file), '2.9.0-7')
    fs.writeFileSync(file, '\n')
    assert.equal(brainVersion(file), DEVELOPMENT_VERSION)
    assert.equal(fs.existsSync(path.join(BRAIN_ROOT, 'VERSION')), false, 'a working tree has no VERSION file')
    assert.equal(brainVersion(), DEVELOPMENT_VERSION)
  })
})

describe('addons.json', () => {
  const lockfile = fs.readFileSync(path.join(BRAIN_ROOT, 'pnpm-lock.yaml'), 'utf8')
  const pinned = (JSON.parse(fs.readFileSync(path.join(BRAIN_ROOT, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }).dependencies[AGENT_SDK]!

  it('names the Agent SDK and every platform package of it with the integrity the lockfile pins', () => {
    const addon = addonsFromLockfile(lockfile)['claude-agent-sdk']
    assert.equal(addon.version, pinned)
    assert.match(addon.version, /^\d+\.\d+\.\d+$/)
    const packages = [addon.sdk, ...Object.values(addon.platforms)]
    for (const pkg of packages) {
      // The lockfile's own entry, found by plain text
      assert.ok(lockfile.includes(`\n  '${pkg.name}@${addon.version}':\n    resolution: {integrity: ${pkg.integrity}}\n`), pkg.name)
      assert.match(pkg.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
      assert.equal(pkg.url, `https://registry.npmjs.org/${pkg.name}/-/${pkg.name.split('/')[1]}-${addon.version}.tgz`)
    }
    assert.equal(addon.sdk.name, AGENT_SDK)
    for (const [platform, pkg] of Object.entries(addon.platforms)) {
      assert.equal(pkg.name, `${AGENT_SDK}-${platform}`)
      assert.equal(platform.startsWith(`${pkg.os}-${pkg.cpu}`), true, platform)
      assert.equal(pkg.libc, pkg.os !== 'linux' ? undefined : platform.endsWith('-musl') ? 'musl' : 'glibc', platform)
    }
    // Every Agent SDK package the lockfile resolves is there, and none twice
    const inLockfile = [...lockfile.matchAll(/^ {2}'(@anthropic-ai\/claude-agent-sdk[a-z0-9-]*)@[^'(]+':\n {4}resolution:/gm)].map((m) => m[1]!)
    assert.deepEqual(packages.map((p) => p.name).sort(), inLockfile.sort())
    assert.deepEqual(Object.keys(addon.platforms), ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-arm64-musl', 'linux-x64', 'linux-x64-musl', 'win32-arm64', 'win32-x64'])
  })

  it("lists the platforms the installed SDK itself asks for", (t) => {
    const installed = path.join(BRAIN_ROOT, 'node_modules', AGENT_SDK, 'package.json')
    if (!fs.existsSync(installed)) return t.skip('the Agent SDK is not installed')
    const sdk = JSON.parse(fs.readFileSync(installed, 'utf8')) as { version: string; optionalDependencies: Record<string, string> }
    const addon = addonsFromLockfile(lockfile)['claude-agent-sdk']
    assert.equal(addon.version, sdk.version)
    assert.deepEqual(Object.fromEntries(Object.values(addon.platforms).map((p) => [p.name, addon.version])), Object.fromEntries(Object.entries(sdk.optionalDependencies).sort()))
  })

  it.skipIf(!available)('in the archive is what the lockfile gives', async () => {
    const { entries } = await dist()
    const packed = JSON.parse(entries.find((e) => e.path === 'addons.json')!.data.toString('utf8')) as Addons
    assert.deepEqual(packed, addonsFromLockfile(lockfile))
  })
})

describe.skipIf(!available)('the packed brain', () => {
  it('has what the brain runs on and nothing it may not pass on, and the manifest names every file with its hash', async () => {
    const { zip, manifest, entries } = await dist()
    const paths = entries.map((e) => e.path)
    assert.equal(manifest.brainSha256, sha256(zip))
    assert.equal(manifest.brainSize, zip.length)
    assert.deepEqual(manifest.files, Object.fromEntries(entries.map((e) => [e.path, sha256(e.data)])))
    assert.deepEqual(Object.keys(manifest.files), [...paths].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b))))
    assert.equal(entries.find((e) => e.path === 'VERSION')!.data.toString('utf8'), `${manifest.version}\n`)

    assert.deepEqual(
      [...new Set(paths.map((p) => p.split('/')[0]!))].sort(),
      ['LICENSE', 'NOTICE', 'THIRD-PARTY-NOTICES', 'VERSION', 'addons.json', 'almanac-data.json', 'locales', 'manuals', 'node_modules', 'package.json', 'panel', 'prompts', 'src', 'vendor'],
    )
    for (const needed of ['src/main.ts', 'src/script/runner.mjs', 'src/planner/engine-worker.ts', 'prompts/eng/work.md', 'prompts/zho/work.md', 'manuals/production.md', 'manuals/production.en.md', 'locales/zho/agent/agent.po', 'panel/out/index.html', 'vendor/gtnh-planner/dist/highs.wasm', 'vendor/gtnh-planner/upstream/LICENSE']) {
      assert.ok(paths.includes(needed), needed)
    }
    // Everything in the working tree's src/, prompts/ and manuals/ is there, byte for byte
    if (ARTIFACT === undefined) {
      for (const dir of ['src', 'prompts', 'manuals']) {
        const inTree = fs.readdirSync(path.join(BRAIN_ROOT, dir), { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
        assert.equal(paths.filter((p) => p.startsWith(`${dir}/`)).length, inTree.length, dir)
        for (const f of inTree) {
          const rel = path.relative(BRAIN_ROOT, path.join(f.parentPath, f.name)).split(path.sep).join('/')
          assert.equal(manifest.files[rel], sha256(fs.readFileSync(path.join(BRAIN_ROOT, rel))), rel)
        }
      }
    }
    // The Agent SDK is fetched on the host; the planner's upstream sources, build inputs and tests stay behind
    assert.deepEqual(paths.filter((p) => p.includes('@anthropic-ai') || p.includes('claude-agent-sdk')), [])
    assert.deepEqual(paths.filter((p) => p.startsWith('vendor/gtnh-planner/upstream/')), ['vendor/gtnh-planner/upstream/LICENSE'])
    // The planner's two contracts are read at run time, as the production tool's reference.
    const contracts = ['vendor/gtnh-planner/types/model.d.ts', 'vendor/gtnh-planner/types/plan-types.d.ts']
    assert.deepEqual(contracts.filter((p) => !paths.includes(p)), [])
    assert.deepEqual(paths.filter((p) => /(^|\/)tests?\//.test(p) || p.endsWith('.pot') || (p.endsWith('.d.ts') && !contracts.includes(p)) || p.endsWith('.d.mts')), [])
    assert.deepEqual(
      paths.filter((p) => p.startsWith('node_modules/') && p.endsWith('package.json')),
      ['node_modules/@modelcontextprotocol/sdk/package.json', 'node_modules/gettext-parser/package.json', 'node_modules/i18next/package.json', 'node_modules/rambda/package.json'],
    )
    const mcp = JSON.parse(entries.find((e) => e.path === 'node_modules/@modelcontextprotocol/sdk/package.json')!.data.toString('utf8')) as { type: string; exports: Record<string, string> }
    assert.deepEqual([mcp.type, mcp.exports], ['module', { './server/mcp.js': './server/mcp.js', './types.js': './types.js' }])
    const notices = entries.find((e) => e.path === 'THIRD-PARTY-NOTICES')!.data.toString('utf8')
    for (const name of ['@modelcontextprotocol/sdk', 'gettext-parser', 'i18next', 'zod', 'react', 'next']) assert.match(notices, new RegExp(`^${name.replace('/', '\\/')} \\d`, 'm'), name)
    // No absolute path of the machine it was packed on
    for (const e of entries.filter((x) => x.path.startsWith('node_modules/') || x.path === 'THIRD-PARTY-NOTICES')) assert.equal(e.data.includes(BRAIN_ROOT), false, e.path)
  })

  it.skipIf(ARTIFACT !== undefined)('is the same archive when packed again, and VERSION is the version asked for', async () => {
    const first = await dist()
    const again = await buildDist()
    assert.equal(again.manifest.brainSha256, first.manifest.brainSha256)
    assert.deepEqual(again.zip, first.zip)
    const named = await buildDist({ version: '2.9.0-7' })
    assert.equal(named.manifest.version, '2.9.0-7')
    assert.equal(named.entries.find((e) => e.path === 'VERSION')!.data.toString('utf8'), '2.9.0-7\n')
    await assert.rejects(buildDist({ version: 'two words' }), /not a usable version/)
  })

  it('unpacked somewhere else and started with nothing but Node: it connects to the body, serves the panel, reads a manual in the language set, and solves a production plan from a program (the sandbox and the planner both find their files); a Claude Code provider fetches the Agent SDK as an add-on', async (t) => {
    const { manifest, entries } = await dist()
    const tmp = tmpDir('aiplayer-dist-')
    const root = path.join(tmp.dir, 'brain')
    assert.equal(root.split(path.sep).includes('node_modules'), false, 'Node does not run TypeScript below node_modules')
    for (const e of entries) {
      const file = path.join(root, ...e.path.split('/'))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, e.data)
    }
    const dataDir = path.join(tmp.dir, 'data')
    fs.mkdirSync(dataDir)

    const bridge = new MockBridge({ bots: ['Alu'] })
    const llm = new MockLlm()
    const talk = new MockLlm()
    talk.fallback = talkRelay({ whisperTo: 'Steve' })
    await bridge.start()
    await llm.start()
    await talk.start()
    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        providers: [
          { id: 'mock', label: 'mock', kind: 'anthropic-messages', baseUrl: llm.anthropicBaseUrl, apiKey: 'k', model: 'claude-dist' },
          { id: 'talk', label: 'talk', kind: 'anthropic-messages', baseUrl: talk.anthropicBaseUrl, apiKey: 'k', models: [{ id: 't', name: 'talk-dist', label: '' }] },
        ],
        activeProviderId: 'mock',
        talkProviderId: 'talk',
        talkModelId: 't',
      }),
      { mode: 0o600 },
    )
    // The registry addons.json names is the real one; this brain is given one of this test's instead
    const platform = addonPlatform()
    const registry = await fakeRegistry(platform, {
      sdk: tarGz([
        { name: 'package/package.json', data: JSON.stringify({ name: AGENT_SDK, type: 'module', main: 'sdk.mjs' }) },
        { name: 'package/sdk.mjs', data: "export function query() { throw new Error('query() of the SDK from the registry of this test') }\n" },
      ]),
    })
    assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(root, 'addons.json'), 'utf8'))), ['claude-agent-sdk'])
    fs.writeFileSync(path.join(root, 'addons.json'), JSON.stringify(registry.addons(platform)))
    const addonsDir = path.join(tmp.dir, 'addons')
    // Likewise the dataset: almanac-data.json names GitHub, and this brain is sent to a server that has no such file
    const almanac = JSON.parse(fs.readFileSync(path.join(root, 'almanac-data.json'), 'utf8')) as AlmanacManifest
    assert.deepEqual(almanac, readAlmanacManifest(path.join(BRAIN_ROOT, 'almanac-data.json')))
    for (const kind of ['data', 'images'] as const) almanac.releases['2.9.3']![kind].url = `${registry.origin}/gtnh-2.9.3.${kind}.zst`
    fs.writeFileSync(path.join(root, 'almanac-data.json'), JSON.stringify(almanac))
    const env = { ...process.env }
    delete env.NODE_USE_ENV_PROXY
    delete env.NODE_PATH
    delete env.AIPLAYER_SQUAD_DIR
    delete env.AIPLAYER_SQUAD_ROLE
    const child = spawn(process.execPath, ['--disable-sigusr1', 'src/main.ts'], {
      cwd: root,
      env: {
        ...env,
        AIPLAYER_DATA_DIR: dataDir,
        AIPLAYER_ADDONS_DIR: addonsDir,
        AIPLAYER_PANEL_HOST: '127.0.0.1',
        AIPLAYER_PANEL_PORT: '0',
        AIPLAYER_BRIDGE_HOST: '127.0.0.1',
        AIPLAYER_BRIDGE_PORT: String(bridge.port),
        AIPLAYER_BRIDGE_TOKEN: bridge.token,
        // The catalogs are in the archive too: everything the model reads is then Chinese
        AIPLAYER_LANGUAGE: 'zho',
        AIPLAYER_PACKDATA: path.join(dataDir, 'no-packdata'),
        AIPLAYER_PACK_VERSION: '2.9.3',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let out = ''
    child.stdout.on('data', (d: Buffer) => (out += d.toString()))
    child.stderr.on('data', (d: Buffer) => (out += d.toString()))
    const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)))
    t.onTestFinished(async () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await exited
      await registry.stop()
      await bridge.stop()
      await llm.stop()
      await talk.stop()
      tmp.cleanup()
    })
    const diag = () => `\n--- brain output ---\n${out}`
    const packed = (p: string) => fs.readFileSync(path.join(root, ...p.split('/')), 'utf8')

    // 1. It starts, connects to the body and says which version it is: the one in the archive's VERSION file
    const started = await waitFor('brain startup output', () => {
      const url = /panel address: (http:\/\/127\.0\.0\.1:\d+)\//.exec(out)
      const pw = /generated the panel password: (\S+)/.exec(out)
      return url && pw ? { origin: url[1]!, password: pw[1]! } : undefined
    }, 30_000).catch((e) => assert.fail(`${e.message}${diag()}`))
    await waitFor('bridge connected', () => bridge.connectedClients === 1, 15_000).catch((e) => assert.fail(`${e.message}${diag()}`))
    assert.equal(bridge.hellos[0]!.client, `brain/${manifest.version}`)
    // The dataset for the pack version could not be had: said in one line, and the brain runs without
    assert.match(out, /\[packdata\] Downloading the GTNH 2\.9\.3 dataset \(build 76dd66f4fdfa3348\) from 127\.0\.0\.1:\d+ into /)
    assert.match(out, /\[packdata\] Cannot download the GTNH 2\.9\.3 dataset: http:\/\/127\.0\.0\.1:\d+\/gtnh-2\.9\.3\.data\.zst: the server answered HTTP 404\. The brain goes on with what is in /)
    assert.deepEqual(fs.readdirSync(path.join(dataDir, 'no-packdata')), [])

    // 2. The panel: the page of the static export, and a script it loads
    const page = await fetch(`${started.origin}/`)
    const html = await page.text()
    assert.equal(page.status, 200, diag())
    assert.match(page.headers.get('content-type') ?? '', /^text\/html/)
    assert.equal(html, packed('panel/out/index.html'))
    const script = /src="(\/_next\/[^"]+\.js)"/.exec(html)?.[1]
    assert.ok(script, 'the page loads a script')
    assert.equal((await fetch(`${started.origin}${script}`)).status, 200, script)

    // 3. One turn of the work line: it reads a manual, then runs a program that has the planner solve its own
    //    example (the program runs in the sandbox's child process, the solver in the planner's worker)
    const program = [
      "const d = await tool('production_plan', {action:'describe'});",
      'if (!d.ok) throw new Error(d.text);',
      "const r = await tool('production_plan', {action:'solve', project: d.data.exampleProject});",
      'if (!r.ok) throw new Error(r.text);',
      "const saved = await tool('production_plan', {action:'read', id:r.data.id, section:'energy'});",
      'if (!saved.ok) throw new Error(saved.text);',
      'return { averageEuT: saved.data.summary.averageEuT, staticAnalysis: saved.data.summary.staticAnalysis };',
    ].join('\n')
    llm.enqueue(
      { toolCalls: [{ name: 'read_manual', input: { name: 'production' } }] },
      { toolCalls: [{ name: 'run_program', input: { code: program } }] },
      { text: '' },
    )
    bridge.whisper('Alu', 'Steve', '看看生产线手册，再算一条线')
    await waitFor('the turn finished', () => llm.requests.length >= 3, 60_000).catch((e) => assert.fail(`${e.message}; ${llm.requests.length} request(s)${diag()}`))
    const seen = (n: number) => JSON.stringify(llm.requests[n]!.body.messages.at(-1))
    const first = llm.requests[0]!.body as { system: unknown }
    // The prompt of its line and the text around it, in Chinese: prompts/zho and the catalogs in locales/zho
    const firstLine = (text: string) => text.split('\n').find((line) => line.trim().length > 0)!
    assert.ok(JSON.stringify(first.system).includes(JSON.stringify(firstLine(packed('prompts/zho/work.md'))).slice(1, -1)), `the work line's prompt${diag()}`)
    const said = JSON.stringify(llm.requests.map((r) => r.body))
    const catalog = Object.values(loadResources(path.join(root, 'locales')).zho?.agent ?? {}).filter((text) => text.length >= 8 && !text.includes('{{'))
    assert.ok(catalog.length > 100, `${catalog.length} translations read from the archive's catalogs`)
    assert.ok(catalog.some((text) => said.includes(JSON.stringify(text).slice(1, -1))), 'something the model was sent is a translation from the catalogs')
    // The manual, in Chinese
    const manualLine = packed('manuals/production.md').split('\n').find((line) => /\p{Script=Han}/u.test(line))!
    assert.ok(seen(1).includes(JSON.stringify(manualLine).slice(1, -1)), `the manual: ${seen(1).slice(0, 400)}`)
    // The plan, solved
    assert.match(seen(2), /averageEuT\\*":2\b/, diag())
    assert.match(seen(2), /staticAnalysis\\*":true/)

    // 4. Claude Code needs the Agent SDK, which the archive leaves out: the brain runs without it, and using that
    //    provider fetches it by addons.json (here from a registry on this machine) and starts it
    assert.equal(fs.existsSync(path.join(root, 'node_modules', '@anthropic-ai')), false)
    assert.equal(fs.existsSync(addonsDir), false, 'nothing is fetched before Claude Code is used')
    const login = await fetch(`${started.origin}/api/login`, { method: 'POST', headers: { origin: started.origin, 'content-type': 'application/json' }, body: JSON.stringify({ password: started.password }) })
    assert.equal(login.status, 200)
    const cookie = login.headers.getSetCookie()[0]!.split(';')[0]!
    const tested = await fetch(`${started.origin}/api/providers/test`, {
      method: 'POST',
      headers: { cookie, origin: started.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'claude-code', label: 'Claude Code', baseUrl: '', apiKey: '', model: 'default' }),
    })
    const answer = JSON.stringify(await tested.json())
    assert.equal(tested.status, 200, answer)
    assert.match(answer, /"ok":false/)
    assert.match(answer, /query\(\) of the SDK from the registry of this test/)
    assert.deepEqual(fs.readdirSync(addonsDir), [`claude-agent-sdk-9.8.7-${platform}`])
    assert.equal(registry.requests.filter((url) => url.includes('claude-agent-sdk')).length, 2)
    assert.match(out, /\[addon\] downloading the Claude Agent SDK 9\.8\.7 for /)
    assert.match(out, /\[addon\] the Claude Agent SDK 9\.8\.7 for \S+ is ready in /)
    assert.equal(child.exitCode, null, `the brain is still running${diag()}`)

    // 5. It stops when told to
    child.kill('SIGTERM')
    assert.equal(await exited, 0, diag())
  }, 150_000)
})
