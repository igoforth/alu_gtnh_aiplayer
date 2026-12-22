// Packs the brain into one archive that runs with nothing but Node: `pnpm dist` (after `pnpm build:panel`).
//
//   node scripts/dist.ts [--version <v>] [--out <dir>]
//
// Writes <dir>/brain.zip and <dir>/manifest.json (default dir: brain/dist). The archive holds the sources as they
// are (Node runs the TypeScript), the prompts, manuals, catalogs, the panel's static export, what the planner
// needs at run time, and a flat node_modules/ in which every package the sources import is bundled into ESM files
// of its own, with an `exports` map of just the subpaths imported. Unpack it to a path with no `node_modules`
// segment (Node does not run TypeScript below one) and start it with `node --disable-sigusr1 src/main.ts`.
//
// The Agent SDK is left out: its licence does not allow passing it on. addons.json in the archive says where its
// packages are on the npm registry and the sha512 that pnpm-lock.yaml pins each to.
//
// The same inputs give the same bytes: entries are sorted and carry one fixed time. The archive's own bytes also
// depend on the zlib of the Node that packs it; the per-file hashes in the manifest do not.

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { rolldown } from 'rolldown'
import { comparePaths, writeZip } from './zip.ts'
import type { ZipEntry } from './zip.ts'

const BRAIN_ROOT = path.resolve(import.meta.dirname, '..')
const REPO_ROOT = path.resolve(BRAIN_ROOT, '..')
export const DIST_DIR = path.join(BRAIN_ROOT, 'dist')
export const PANEL_INDEX = path.join(BRAIN_ROOT, 'panel', 'out', 'index.html')

/** Whole directories that go in as they are. */
const TREES = ['src', 'prompts', 'manuals', 'panel/out']
const PLANNER = 'vendor/gtnh-planner'
/**
 * What of the vendored planner goes in: the files the sources load at run time, and the licence and provenance
 * files the repository's NOTICE names. The upstream sources, the build inputs, the type declarations and the test
 * fixtures stay behind; `plannerReferences` checks that the sources reach for nothing left out.
 */
const PLANNER_FILES = [
  'package.json',
  'limits.mjs',
  'shape-budget.mjs',
  'dist/catalog.mjs',
  'dist/runtime.cjs',
  'dist/highs.wasm',
  'mod/handlers.json',
  'mod/LICENSE',
  'upstream/LICENSE',
  'licenses/esbuild-MIT.txt',
  'licenses/gtnh-factory-flow-MIT.txt',
  'licenses/highs-MIT.txt',
  'licenses/zod-MIT.txt',
  'provenance.json',
  'source-files.json',
  'mod-files.json',
]
/** Not shipped; described in addons.json instead. */
export const AGENT_SDK = '@anthropic-ai/claude-agent-sdk'
const NPM_REGISTRY = 'https://registry.npmjs.org'
/** What the panel's static export has bundled in, for the notices. */
const PANEL_BUNDLED = ['next', 'react', 'react-dom', 'i18next', 'react-i18next']

export interface AddonPackage {
  name: string
  /** The package's tarball on the npm registry. */
  url: string
  /** Subresource-integrity form, as in pnpm-lock.yaml: `sha512-<base64>`. */
  integrity: string
}

export interface AddonPlatform extends AddonPackage {
  os: string
  cpu: string
  /** Only where the lockfile tells glibc and musl builds apart. */
  libc?: string
}

export interface Addons {
  'claude-agent-sdk': {
    version: string
    sdk: AddonPackage
    /** By the suffix of the package's name, the way the SDK names its platforms: `linux-x64`, `linux-x64-musl`, `win32-arm64`. */
    platforms: Record<string, AddonPlatform>
  }
}

export interface Manifest {
  version: string
  /** sha256 of brain.zip, hex. */
  brainSha256: string
  /** Size of brain.zip in bytes. */
  brainSize: number
  /** Every file in brain.zip: path (forward slashes) → sha256 of its content, hex. */
  files: Record<string, string>
}

export interface Dist {
  zip: Buffer
  manifest: Manifest
  entries: ZipEntry[]
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

function walk(dir: string, rel: string, out: ZipEntry[]): void {
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, item.name)
    const itemRel = `${rel}/${item.name}`
    if (item.isDirectory()) walk(full, itemRel, out)
    else if (item.isFile()) out.push({ path: itemRel, data: fs.readFileSync(full) })
    else throw new Error(`dist: ${itemRel} is neither a file nor a directory`)
  }
}

function tree(rel: string): ZipEntry[] {
  const out: ZipEntry[] = []
  walk(path.join(BRAIN_ROOT, rel), rel, out)
  return out
}

/** The catalogs the brain reads; the .pot templates are for translators. */
function locales(): ZipEntry[] {
  return tree('locales').filter((e) => e.path.endsWith('.po'))
}

/** Every file below vendor/gtnh-planner that the sources name in an import or a URL (type-only imports aside). */
export function plannerReferences(sources: readonly ZipEntry[]): string[] {
  const found = new Set<string>()
  for (const source of sources) {
    const text = source.data.toString('utf8')
    for (const line of text.split('\n')) {
      if (/^\s*import\s+type\b/.test(line)) continue
      for (const m of line.matchAll(/['"](?:\.\.\/)+vendor\/gtnh-planner\/([^'"]+)['"]/g)) found.add(m[1]!)
    }
  }
  return [...found].sort()
}

/**
 * The packages the sources import and the subpaths of each: `{ 'i18next': ['.'], '@modelcontextprotocol/sdk':
 * ['./server/mcp.js', './types.js'] }`. Type-only imports are left out, since Node removes them.
 */
export function importedPackages(sources: readonly ZipEntry[]): Map<string, string[]> {
  const found = new Map<string, Set<string>>()
  const add = (specifier: string) => {
    if (specifier.startsWith('.') || specifier.startsWith('/') || specifier.startsWith('node:')) return
    const parts = specifier.split('/')
    const name = specifier.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]!
    const rest = specifier.slice(name.length)
    const subpaths = found.get(name) ?? new Set<string>()
    subpaths.add(rest === '' ? '.' : `.${rest}`)
    found.set(name, subpaths)
  }
  for (const source of sources) {
    if (!/\.(ts|js|mjs|cjs)$/.test(source.path)) continue
    const text = source.data.toString('utf8')
    for (const m of text.matchAll(/^[ \t]*(?:import|export)\s+(type\s)?(?:[^'";]*?\sfrom\s*)?['"]([^'"\n]+)['"]/gm)) if (!m[1]) add(m[2]!)
    for (const m of text.matchAll(/\bimport\(\s*['"]([^'"\n]+)['"]\s*\)/g)) add(m[1]!)
  }
  return new Map([...found].sort(([a], [b]) => comparePaths(a, b)).map(([name, subpaths]) => [name, [...subpaths].sort()]))
}

interface PackageInfo {
  name: string
  version: string
  license: string
  licenseText?: string
}

/** The root directory of the package a bundled module belongs to, or undefined for a module of our own. */
function packageRootOf(moduleId: string): string | undefined {
  const marker = `${path.sep}node_modules${path.sep}`
  const at = moduleId.lastIndexOf(marker)
  if (at < 0) return undefined
  const parts = moduleId.slice(at + marker.length).split(path.sep)
  const name = parts[0]!.startsWith('@') ? parts.slice(0, 2) : parts.slice(0, 1)
  return path.join(moduleId.slice(0, at + marker.length), ...name)
}

function packageInfo(root: string): PackageInfo {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string; license?: unknown }
  const licenseFile = fs.readdirSync(root).sort().find((f) => /^(licen[sc]e|copying)(\.|-|$)/i.test(f))
  return {
    name: pkg.name,
    version: pkg.version,
    license: typeof pkg.license === 'string' ? pkg.license : 'see the licence text',
    ...(licenseFile ? { licenseText: fs.readFileSync(path.join(root, licenseFile), 'utf8').replace(/\r\n/g, '\n').trimEnd() } : {}),
  }
}

/**
 * Bundles one package into ESM files below node_modules/<name>/, one entry for each subpath the sources import and
 * the code they share in chunks beside them.
 */
async function bundlePackage(name: string, subpaths: readonly string[]): Promise<{ entries: ZipEntry[]; bundled: PackageInfo[] }> {
  const fileOf = (subpath: string) => (subpath === '.' ? 'index.js' : subpath.slice(2))
  for (const subpath of subpaths) {
    if (!fileOf(subpath).endsWith('.js')) throw new Error(`dist: ${name}/${subpath.slice(2)} is imported without a .js name; give the bundle a file name for it`)
  }
  const input = Object.fromEntries(subpaths.map((subpath) => [fileOf(subpath).slice(0, -3), subpath === '.' ? name : `${name}/${subpath.slice(2)}`]))
  const bundle = await rolldown({ input, cwd: BRAIN_ROOT, platform: 'node', logLevel: 'warn' })
  let output: Awaited<ReturnType<typeof bundle.generate>>['output']
  try {
    output = (await bundle.generate({ format: 'esm', entryFileNames: '[name].js', chunkFileNames: 'chunks/[name]-[hash].js', comments: { legal: true, annotation: true, jsdoc: false } })).output
  } finally {
    await bundle.close()
  }
  const dir = `node_modules/${name}`
  const entries: ZipEntry[] = []
  const roots = new Set<string>()
  for (const item of output) {
    if (item.type !== 'chunk') throw new Error(`dist: bundling ${name} produced ${item.fileName}, which is not code`)
    entries.push({ path: `${dir}/${item.fileName}`, data: Buffer.from(item.code) })
    for (const id of item.moduleIds) {
      const root = packageRootOf(id)
      if (root) roots.add(root)
    }
  }
  const bundled = [...roots].map(packageInfo).sort((a, b) => comparePaths(`${a.name}@${a.version}`, `${b.name}@${b.version}`))
  const own = bundled.find((p) => p.name === name)
  if (!own) throw new Error(`dist: bundling ${name} took no module from ${name}`)
  const exports = Object.fromEntries(subpaths.map((subpath) => [subpath, `./${fileOf(subpath)}`]))
  entries.push({ path: `${dir}/package.json`, data: json({ name, version: own.version, license: own.license, type: 'module', exports }) })
  return { entries, bundled }
}

function json(value: unknown): Buffer {
  return Buffer.from(`${JSON.stringify(value, null, 2)}\n`)
}

/** The Agent SDK's packages as pnpm-lock.yaml pins them. */
export function addonsFromLockfile(lockfile: string): Addons {
  // The `packages:` sections (the lockfile is several YAML documents): one block for each package, down to the
  // next top-level key. `snapshots:` has the same keys without a resolution.
  const section = [...lockfile.matchAll(/^packages:\n([\s\S]*?)^(?=\S)/gm)].map((m) => m[1]!).join('\n')
  let sdk: (AddonPackage & { version: string }) | undefined
  const platforms: Record<string, AddonPlatform & { version: string }> = {}
  for (const block of section.split(/\n(?=  \S)/)) {
    const head = /^\s*'?(@anthropic-ai\/claude-agent-sdk(?:-([a-z0-9-]+))?)@([0-9][^'(:]*)'?:\n/.exec(block)
    if (!head) continue
    const [, name, platform, version] = head as unknown as [string, string, string | undefined, string]
    const integrity = /^\s+resolution: \{integrity: (sha512-[A-Za-z0-9+/=]+)\}/m.exec(block)?.[1]
    if (!integrity) throw new Error(`dist: pnpm-lock.yaml pins ${name}@${version} without a sha512 integrity`)
    const pkg: AddonPackage = { name, url: `${NPM_REGISTRY}/${name}/-/${name.split('/')[1]}-${version}.tgz`, integrity }
    if (platform === undefined) {
      if (sdk) throw new Error(`dist: pnpm-lock.yaml has ${name} in two versions`)
      sdk = { ...pkg, version }
      continue
    }
    const field = (key: string) => new RegExp(`^\\s+${key}: \\[([^\\],]+)\\]`, 'm').exec(block)?.[1]?.trim()
    const os = field('os')
    const cpu = field('cpu')
    const libc = field('libc')
    if (!os || !cpu) throw new Error(`dist: pnpm-lock.yaml does not say which os and cpu ${name} is for`)
    if (platforms[platform]) throw new Error(`dist: pnpm-lock.yaml has ${name} in two versions`)
    platforms[platform] = { ...pkg, os, cpu, ...(libc ? { libc } : {}), version }
  }
  if (!sdk) throw new Error(`dist: pnpm-lock.yaml does not pin ${AGENT_SDK}`)
  const names = Object.keys(platforms).sort()
  if (names.length === 0) throw new Error(`dist: pnpm-lock.yaml pins no platform package of ${AGENT_SDK}`)
  const { version, ...sdkPackage } = sdk
  return {
    'claude-agent-sdk': {
      version,
      sdk: sdkPackage,
      platforms: Object.fromEntries(
        names.map((platform) => {
          const { version: platformVersion, ...rest } = platforms[platform]!
          if (platformVersion !== version) throw new Error(`dist: ${rest.name} is pinned at ${platformVersion}, the SDK at ${version}`)
          return [platform, rest]
        }),
      ),
    },
  }
}

function notices(bundled: readonly PackageInfo[], panel: readonly PackageInfo[]): Buffer {
  const rule = '-'.repeat(78)
  const block = (p: PackageInfo) => [rule, `${p.name} ${p.version}`, `License: ${p.license}`, '', p.licenseText ?? '(the package carries no licence file)', '']
  const lines = [
    'THIRD-PARTY NOTICES',
    '',
    'This is the brain of the GTNH AI player, packed to run by itself. Its own licence is in LICENSE, and NOTICE says',
    'where the production planner comes from; the paths NOTICE gives under brain/ are relative to this directory.',
    'The planner\'s licence texts are in vendor/gtnh-planner/licenses/, vendor/gtnh-planner/upstream/LICENSE and',
    'vendor/gtnh-planner/mod/LICENSE.',
    '',
    `The Claude Agent SDK (${AGENT_SDK}) is not part of this archive.`,
    '',
    'Bundled into node_modules/:',
    '',
    ...bundled.flatMap(block),
    'Built into the web panel (panel/out/), together with what these packages bundle themselves:',
    '',
    ...panel.flatMap(block),
  ]
  return Buffer.from(`${lines.join('\n').trimEnd()}\n`)
}

export interface DistOptions {
  /** What VERSION says; by default the version in package.json. */
  version?: string
}

export async function buildDist(options: DistOptions = {}): Promise<Dist> {
  if (!fs.existsSync(PANEL_INDEX)) throw new Error('dist: the web panel is not built (panel/out/index.html is missing). Run `pnpm build:panel` first.')
  const pkg = JSON.parse(fs.readFileSync(path.join(BRAIN_ROOT, 'package.json'), 'utf8')) as {
    name: string
    version: string
    description: string
    engines: Record<string, string>
    dependencies: Record<string, string>
  }
  const version = (options.version ?? pkg.version).trim()
  if (!/^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(version)) throw new Error(`dist: not a usable version: ${JSON.stringify(version)}`)

  const entries: ZipEntry[] = [...TREES.flatMap(tree), ...locales()]
  const sources = entries.filter((e) => e.path.startsWith('src/'))

  const missing = plannerReferences(sources).filter((file) => !PLANNER_FILES.includes(file))
  if (missing.length > 0) throw new Error(`dist: the sources load ${missing.map((f) => `${PLANNER}/${f}`).join(', ')}, which PLANNER_FILES in scripts/dist.ts leaves out`)
  for (const file of PLANNER_FILES) entries.push({ path: `${PLANNER}/${file}`, data: fs.readFileSync(path.join(BRAIN_ROOT, PLANNER, file)) })

  const bundled = new Map<string, PackageInfo>()
  for (const [name, subpaths] of importedPackages(sources)) {
    if (!Object.hasOwn(pkg.dependencies, name)) throw new Error(`dist: the sources import ${name}, which is not in package.json's dependencies`)
    if (name === AGENT_SDK) continue
    const result = await bundlePackage(name, subpaths)
    entries.push(...result.entries)
    for (const info of result.bundled) bundled.set(`${info.name}@${info.version}`, info)
  }
  const panelBundled = PANEL_BUNDLED.map((name) => packageInfo(fs.realpathSync(path.join(BRAIN_ROOT, 'panel', 'node_modules', name))))

  entries.push(
    { path: 'package.json', data: json({ name: pkg.name, version, private: true, description: pkg.description, type: 'module', engines: pkg.engines }) },
    { path: 'VERSION', data: Buffer.from(`${version}\n`) },
    { path: 'addons.json', data: json(addonsFromLockfile(fs.readFileSync(path.join(BRAIN_ROOT, 'pnpm-lock.yaml'), 'utf8'))) },
    { path: 'LICENSE', data: fs.readFileSync(path.join(REPO_ROOT, 'LICENSE')) },
    { path: 'NOTICE', data: fs.readFileSync(path.join(REPO_ROOT, 'NOTICE')) },
    { path: 'THIRD-PARTY-NOTICES', data: notices([...bundled.values()].sort((a, b) => comparePaths(`${a.name}@${a.version}`, `${b.name}@${b.version}`)), panelBundled) },
  )
  entries.sort((a, b) => comparePaths(a.path, b.path))

  const zip = writeZip(entries)
  const manifest: Manifest = {
    version,
    brainSha256: sha256(zip),
    brainSize: zip.length,
    files: Object.fromEntries(entries.map((e) => [e.path, sha256(e.data)])),
  }
  return { zip, manifest, entries }
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { version: { type: 'string' }, out: { type: 'string' } } })
  const started = performance.now()
  const dist = await buildDist(values.version !== undefined ? { version: values.version } : {})
  const out = values.out ? path.resolve(values.out) : DIST_DIR
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(path.join(out, 'brain.zip'), dist.zip)
  fs.writeFileSync(path.join(out, 'manifest.json'), json(dist.manifest))
  const unpacked = dist.entries.reduce((n, e) => n + e.data.length, 0)
  const mb = (n: number) => `${(n / 1024 / 1024).toFixed(2)} MiB`
  console.log(`brain ${dist.manifest.version}: ${dist.entries.length} files, ${mb(unpacked)} unpacked, brain.zip ${mb(dist.zip.length)}, sha256 ${dist.manifest.brainSha256}`)
  console.log(`written to ${out} in ${((performance.now() - started) / 1000).toFixed(1)} s`)
}

if (import.meta.main) await main()
