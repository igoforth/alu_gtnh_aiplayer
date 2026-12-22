// The Agent SDK as an add-on: a packaged brain (`pnpm dist`) comes without it, because its licence does not allow
// passing it on, and fetches it from the npm registry when Claude Code is first used. addons.json at the brain's
// root pins the two tarballs (the SDK's JavaScript and the Claude Code executable for this platform) by URL and
// sha512; nothing else is ever run.
//
// On disk, below the add-on directory (AIPLAYER_ADDONS_DIR, else `addons` in the data directory):
//
//   claude-agent-sdk-<version>-<platform>/           the installed tree
//     installed.json                                 written last: what the tree was made from
//     node_modules/@anthropic-ai/claude-agent-sdk/                 the SDK (sdk.mjs …)
//     node_modules/@anthropic-ai/claude-agent-sdk-<platform>/      claude, or claude.exe
//   claude-agent-sdk-<version>.tgz                   optional, placed by hand: used in place of a download
//   claude-agent-sdk-<platform>-<version>.tgz
//   .claude-agent-sdk-<version>-<platform>.lock      held by the brain that is installing
//   .claude-agent-sdk-<version>-<platform>.<pid>-<random>.tmp/     its work directory
//
// Several brains share one add-on directory and may start together. The tree is built in a work directory and
// renamed into place whole, so a tree that exists is complete, whoever made it; the lock only keeps the others
// from downloading the same 160 MB while one of them does. A lock whose holder died goes stale and is taken over.
//
// Every load checks the tree cheaply: installed.json names the same two sha512 values as addons.json, and the SDK's
// entry and the executable are there with the sizes written down. The tarballs were hashed in full when the tree was
// made; hashing 320 MB again at every start of seven brains would cost seconds each for a tree nobody else writes.

import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Writable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import zlib from 'node:zlib'
import { errorText, isRecord } from '../util.ts'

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

/** What went wrong with the add-on, worded for the person who runs the server. */
export class AddonError extends Error {
  constructor(message: string, opts: { cause?: unknown } = {}) {
    super(message, opts.cause === undefined ? undefined : { cause: opts.cause })
    this.name = 'AddonError'
  }
}

const BRAIN_ROOT = path.resolve(import.meta.dirname, '..', '..')
/** Written by `pnpm dist`; a working tree has none. */
export const ADDONS_FILE = path.join(BRAIN_ROOT, 'addons.json')
const MARKER = 'installed.json'

/** The executable is 160 MB packed and 320 MB unpacked; anything far beyond that is not what was pinned. */
const MAX_TARBALL_BYTES = 1024 ** 3
const MAX_UNPACKED_BYTES = 4 * 1024 ** 3
/** How long the registry may take to answer, and how long a download may stand still. */
const RESPONSE_TIMEOUT_MS = 60_000
const STALL_TIMEOUT_MS = 60_000
const LOCK_BEAT_MS = 2_000
const LOCK_STALE_MS = 30_000
const LOCK_POLL_MS = 250
/** A work directory this old was left by a brain that died. */
const ABANDONED_MS = 3_600_000

/** Whether this process runs on musl libc (Alpine): Node's report names the glibc it runs on, when it does. */
export function isMusl(): boolean {
  if (process.platform !== 'linux') return false
  const report = process.report?.getReport() as { header?: { glibcVersionRuntime?: unknown } } | undefined
  return report?.header !== undefined && report.header.glibcVersionRuntime === undefined
}

/** This machine, the way the SDK names its platform packages. */
export function addonPlatform(machine: { platform?: string; arch?: string; musl?: boolean } = {}): string {
  const platform = machine.platform ?? process.platform
  const arch = machine.arch ?? process.arch
  const musl = platform === 'linux' && (machine.musl ?? isMusl())
  return `${platform}-${arch}${musl ? '-musl' : ''}`
}

/** Where add-ons are kept: AIPLAYER_ADDONS_DIR, which the game server's mod sets for all its brains, else `addons` in the data directory. */
export function addonsDir(env: NodeJS.ProcessEnv = process.env): string {
  const set = env.AIPLAYER_ADDONS_DIR
  if (set) {
    if (!path.isAbsolute(set)) throw new AddonError(`AIPLAYER_ADDONS_DIR must be an absolute path, and is ${JSON.stringify(set)}`)
    return path.normalize(set)
  }
  return path.resolve(BRAIN_ROOT, env.AIPLAYER_DATA_DIR ?? 'data', 'addons')
}

function addonPackage(value: unknown, what: string, file: string): AddonPackage {
  if (!isRecord(value) || typeof value.name !== 'string' || typeof value.url !== 'string' || typeof value.integrity !== 'string') {
    throw new AddonError(`${file} does not describe ${what} (name, url, integrity)`)
  }
  let url: URL
  try {
    url = new URL(value.url)
  } catch {
    throw new AddonError(`${file}: ${what} has no usable url: ${value.url}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new AddonError(`${file}: ${what} has no usable url: ${value.url}`)
  if (!/^sha512-[A-Za-z0-9+/]{86}==$/.test(value.integrity)) throw new AddonError(`${file}: ${what} is not pinned by a sha512 integrity`)
  if (!/^[A-Za-z0-9._-]+\.tgz$/.test(tarballName(value.url))) throw new AddonError(`${file}: the url of ${what} does not end in a .tgz file name: ${value.url}`)
  return { name: value.name, url: value.url, integrity: value.integrity }
}

/** Reads addons.json. */
export function readAddons(file: string = ADDONS_FILE): Addons {
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    throw new AddonError(`cannot read ${file}: ${errorText(e)}`, { cause: e })
  }
  const sdk = isRecord(parsed) ? parsed['claude-agent-sdk'] : undefined
  if (!isRecord(sdk) || typeof sdk.version !== 'string' || !/^[0-9A-Za-z][0-9A-Za-z.+_-]*$/.test(sdk.version) || !isRecord(sdk.platforms)) {
    throw new AddonError(`${file} does not describe the Claude Agent SDK (version, sdk, platforms)`)
  }
  const platforms: Record<string, AddonPlatform> = {}
  for (const [name, value] of Object.entries(sdk.platforms)) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(name)) throw new AddonError(`${file}: ${JSON.stringify(name)} is not a platform name`)
    const pkg = addonPackage(value, `the ${name} package`, file)
    const extra = value as Record<string, unknown>
    platforms[name] = { ...pkg, os: String(extra.os ?? ''), cpu: String(extra.cpu ?? ''), ...(typeof extra.libc === 'string' ? { libc: extra.libc } : {}) }
  }
  return { 'claude-agent-sdk': { version: sdk.version, sdk: addonPackage(sdk.sdk, 'the SDK package', file), platforms } }
}

/** The file name of a tarball, as the registry serves it and as a copy placed by hand is called. */
export function tarballName(url: string): string {
  return decodeURIComponent(new URL(url).pathname.split('/').at(-1) ?? '')
}

function megabytes(bytes: number): string {
  return `${(bytes / 1_048_576).toFixed(1)} MB`
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function code(e: unknown): string {
  return isRecord(e) && typeof e.code === 'string' ? e.code : ''
}

function integrityOf(hash: ReturnType<typeof createHash>): string {
  return `sha512-${hash.digest('base64')}`
}

// ---- tar.gz ----

interface TarHeader {
  name: string
  mode: number
  size: number
  type: string
}

function tarText(block: Buffer, start: number, length: number): string {
  const field = block.subarray(start, start + length)
  const end = field.indexOf(0)
  return field.subarray(0, end === -1 ? length : end).toString('utf8')
}

function tarNumber(block: Buffer, start: number, length: number, archive: string): number {
  // GNU tar writes sizes past 8 GiB in binary; nothing that large belongs here
  if (block[start]! & 0x80) throw new AddonError(`${archive} is not an archive this brain can unpack: an entry is too large`)
  const text = tarText(block, start, length).trim()
  if (text === '') return 0
  if (!/^[0-7]+$/.test(text)) throw new AddonError(`${archive} is damaged: a header holds ${JSON.stringify(text)} where a number belongs`)
  return Number.parseInt(text, 8)
}

function tarHeader(block: Buffer, archive: string): TarHeader {
  let sum = 0
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 0x20 : block[i]!
  if (sum !== tarNumber(block, 148, 8, archive)) throw new AddonError(`${archive} is damaged: a header's checksum is wrong`)
  const prefix = tarText(block, 257, 5) === 'ustar' ? tarText(block, 345, 155) : ''
  const name = tarText(block, 0, 100)
  return {
    name: prefix ? `${prefix}/${name}` : name,
    mode: tarNumber(block, 100, 8, archive),
    size: tarNumber(block, 124, 12, archive),
    type: String.fromCharCode(block[156]!),
  }
}

/** The `path` record of a pax header: `<length> path=<value>\n`. */
function paxPath(data: Buffer): string | undefined {
  let found: string | undefined
  for (let at = 0; at < data.length; ) {
    const space = data.indexOf(0x20, at)
    if (space === -1) break
    const length = Number.parseInt(data.subarray(at, space).toString('latin1'), 10)
    if (!Number.isInteger(length) || length <= 0) break
    const record = data.subarray(space + 1, at + length - 1).toString('utf8')
    if (record.startsWith('path=')) found = record.slice(5)
    at += length
  }
  return found
}

/**
 * Where an entry goes below the destination, with its first path part dropped (npm packs everything under
 * `package/`); undefined for that first part itself. A name that could leave the destination refuses the archive.
 */
function entryPath(name: string, archive: string): string[] | undefined {
  const refuse = () => new AddonError(`${archive} is refused: the entry ${JSON.stringify(name)} would be written outside the directory it is unpacked into`)
  if (name === '' || name.startsWith('/') || name.includes('\\') || name.includes('\0') || /^[A-Za-z]:/.test(name)) throw refuse()
  const parts = name.split('/').filter((part) => part !== '' && part !== '.')
  if (parts.some((part) => part === '..' || part.includes(':'))) throw refuse()
  return parts.length > 1 ? parts.slice(1) : undefined
}

/**
 * Unpacks a .tar.gz of files and directories into dest, which must be a directory of our own making. Each entry
 * loses its first path part. Links, devices and names that leave dest refuse the whole archive.
 */
export async function extractTarGz(archive: string, dest: string): Promise<{ files: number; bytes: number }> {
  const root = path.resolve(dest)
  const made = new Set<string>([root])
  const ensureDir = async (dir: string) => {
    if (made.has(dir)) return
    await fs.promises.mkdir(dir, { recursive: true })
    made.add(dir)
  }
  let pending = Buffer.alloc(0)
  /** The entry whose data is being read: a file being written, a name for the next entry being collected, or data passed over. */
  let entry: { left: number; padding: number; file?: fs.promises.FileHandle; meta?: { type: string; chunks: Buffer[] } } | undefined
  let nextName: string | undefined
  let ended = false
  let files = 0
  let bytes = 0

  const begin = async (block: Buffer): Promise<void> => {
    if (block.every((byte) => byte === 0)) {
      ended = true
      return
    }
    const header = tarHeader(block, archive)
    const padding = (512 - (header.size % 512)) % 512
    if (header.type === 'x' || header.type === 'L') {
      if (header.size > 1_048_576) throw new AddonError(`${archive} is refused: an entry's name is ${header.size} bytes long`)
      entry = { left: header.size, padding, meta: { type: header.type, chunks: [] } }
      return
    }
    const name = nextName ?? header.name
    nextName = undefined
    if (header.type === 'g') {
      entry = { left: header.size, padding }
      return
    }
    const parts = entryPath(name, archive)
    const target = parts ? path.join(root, ...parts) : root
    if (target !== root && !target.startsWith(root + path.sep)) throw new AddonError(`${archive} is refused: the entry ${JSON.stringify(name)} would be written outside the directory it is unpacked into`)
    if (header.type === '5') {
      await ensureDir(target)
      entry = { left: header.size, padding }
      return
    }
    if (header.type !== '0' && header.type !== '\0' && header.type !== '7') {
      throw new AddonError(`${archive} is refused: the entry ${JSON.stringify(name)} is a link or a device, and only files and directories are unpacked`)
    }
    if (!parts) throw new AddonError(`${archive} is refused: the file ${JSON.stringify(name)} is not inside a package directory`)
    bytes += header.size
    if (bytes > MAX_UNPACKED_BYTES) throw new AddonError(`${archive} is refused: it unpacks to more than ${megabytes(MAX_UNPACKED_BYTES)}`)
    await ensureDir(path.dirname(target))
    const file = await fs.promises.open(target, 'w', header.mode & 0o111 ? 0o755 : 0o644)
    files++
    entry = { left: header.size, padding, file }
    if (header.size === 0) await finish()
  }

  const finish = async (): Promise<void> => {
    const done = entry!
    if (done.file) {
      await done.file.sync()
      await done.file.close()
      delete done.file
    }
    if (done.meta) {
      const data = Buffer.concat(done.meta.chunks)
      nextName = done.meta.type === 'L' ? data.toString('utf8').replace(/\0+$/, '') : (paxPath(data) ?? nextName)
    }
    entry = done.padding > 0 ? { left: done.padding, padding: 0 } : undefined
  }

  const take = async (chunk: Buffer): Promise<void> => {
    let data = pending.length > 0 ? Buffer.concat([pending, chunk]) : chunk
    pending = Buffer.alloc(0)
    while (data.length > 0 && !ended) {
      if (!entry) {
        if (data.length < 512) {
          pending = Buffer.from(data)
          return
        }
        await begin(data.subarray(0, 512))
        data = data.subarray(512)
        continue
      }
      const part = data.subarray(0, Math.min(entry.left, data.length))
      data = data.subarray(part.length)
      entry.left -= part.length
      if (entry.file) await entry.file.write(part)
      else if (entry.meta) entry.meta.chunks.push(Buffer.from(part))
      if (entry.left === 0) await finish()
    }
  }

  const sink = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      take(chunk).then(() => callback(), callback)
    },
    final(callback) {
      if (entry?.file || entry?.meta || pending.length > 0 || !ended) callback(new AddonError(`${archive} is damaged: it ends in the middle of an entry`))
      else callback()
    },
  })
  try {
    await pipeline(fs.createReadStream(archive), zlib.createGunzip(), sink)
  } catch (e) {
    await entry?.file?.close().catch(() => {})
    if (e instanceof AddonError) throw e
    throw new AddonError(`${archive} cannot be unpacked: ${errorText(e)}`, { cause: e })
  }
  return { files, bytes }
}

// ---- getting the tarballs ----

function describeFetchError(e: unknown): string {
  if (e instanceof Error) {
    const cause = (e as { cause?: unknown }).cause
    const detail = isRecord(cause) ? [cause.code, cause.message].filter((v) => typeof v === 'string' && v !== '').join(' ') : ''
    return detail ? `${e.message}: ${detail}` : e.message
  }
  return String(e)
}

/**
 * Downloads a tarball to a file, checking it against its pinned sha512 on the way. The built-in fetch goes through
 * the proxy in HTTPS_PROXY when NODE_USE_ENV_PROXY=1, as the model calls do.
 */
export async function downloadTarball(pkg: AddonPackage, file: string, fetchFn: typeof fetch = fetch): Promise<number> {
  const abort = new AbortController()
  let why = ''
  let timer: NodeJS.Timeout | undefined
  const arm = (ms: number, what: string) => {
    clearTimeout(timer)
    timer = setTimeout(() => {
      why = what
      abort.abort()
    }, ms)
  }
  const hash = createHash('sha512')
  let size = 0
  let out: fs.promises.FileHandle | undefined
  try {
    arm(RESPONSE_TIMEOUT_MS, `no answer within ${RESPONSE_TIMEOUT_MS / 1000} s`)
    const res = await fetchFn(pkg.url, { signal: abort.signal, redirect: 'follow' })
    if (res.status !== 200 || !res.body) {
      await res.body?.cancel().catch(() => {})
      throw new AddonError(`the server answered HTTP ${res.status}`)
    }
    const declared = Number(res.headers.get('content-length') ?? 0)
    if (declared > MAX_TARBALL_BYTES) throw new AddonError(`it is ${megabytes(declared)}, more than the ${megabytes(MAX_TARBALL_BYTES)} allowed`)
    out = await fs.promises.open(file, 'w', 0o644)
    const reader = res.body.getReader()
    for (;;) {
      arm(STALL_TIMEOUT_MS, `the download stood still for ${STALL_TIMEOUT_MS / 1000} s`)
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > MAX_TARBALL_BYTES) throw new AddonError(`it is more than the ${megabytes(MAX_TARBALL_BYTES)} allowed`)
      hash.update(value)
      await out.write(value)
    }
  } catch (e) {
    abort.abort()
    await out?.close().catch(() => {})
    await fs.promises.rm(file, { force: true }).catch(() => {})
    throw new DownloadFailure(`${pkg.url}: ${why || (e instanceof AddonError ? e.message : describeFetchError(e))}`, { cause: e })
  } finally {
    clearTimeout(timer)
  }
  await out.close()
  const actual = integrityOf(hash)
  if (actual !== pkg.integrity) {
    await fs.promises.rm(file, { force: true }).catch(() => {})
    throw new AddonError(`integrity mismatch for ${tarballName(pkg.url)} downloaded from ${pkg.url}: it is ${megabytes(size)} with ${actual}, and addons.json pins ${pkg.integrity}. It was not used`)
  }
  return size
}

/** The download did not complete; an offline install is the way around it. */
class DownloadFailure extends AddonError {}

/** Checks a tarball that was placed by hand against its pinned sha512. */
async function verifyTarball(pkg: AddonPackage, file: string): Promise<number> {
  const hash = createHash('sha512')
  let size = 0
  try {
    for await (const chunk of fs.createReadStream(file)) {
      hash.update(chunk as Buffer)
      size += (chunk as Buffer).length
    }
  } catch (e) {
    throw new AddonError(`cannot read ${file}: ${errorText(e)}`, { cause: e })
  }
  const actual = integrityOf(hash)
  if (actual !== pkg.integrity) {
    throw new AddonError(`integrity mismatch for ${file}: it is ${megabytes(size)} with ${actual}, and addons.json pins ${pkg.integrity} for ${pkg.url}. Replace the file with that download, or delete it so that the brain downloads it`)
  }
  return size
}

// ---- the installed tree ----

export interface InstalledAgentSdk {
  /** The tree: <add-on directory>/claude-agent-sdk-<version>-<platform>. */
  dir: string
  /** The SDK's entry module, to import by file URL. */
  entry: string
  /** The Claude Code executable of this platform. */
  executable: string
  version: string
  platform: string
}

interface Marker {
  version: string
  platform: string
  sdk: { integrity: string; entry: string; size: number }
  executable: { integrity: string; path: string; size: number }
}

function readMarker(dir: string): Marker | undefined {
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'))
  } catch {
    return undefined
  }
  if (!isRecord(parsed) || !isRecord(parsed.sdk) || !isRecord(parsed.executable)) return undefined
  const { sdk, executable } = parsed
  const ok =
    typeof parsed.version === 'string' && typeof parsed.platform === 'string' &&
    typeof sdk.integrity === 'string' && typeof sdk.entry === 'string' && typeof sdk.size === 'number' &&
    typeof executable.integrity === 'string' && typeof executable.path === 'string' && typeof executable.size === 'number'
  return ok ? (parsed as unknown as Marker) : undefined
}

function sizeOf(file: string): number | undefined {
  try {
    const stat = fs.statSync(file)
    return stat.isFile() ? stat.size : undefined
  } catch {
    return undefined
  }
}

export interface AgentSdkTarget {
  addons: Addons
  /** The add-on directory. */
  dir: string
  /** As addonPlatform() gives it. */
  platform?: string
}

/** The installed tree, when it is there and is what addons.json pins. Cheap: one small file read and two stats. */
export function installedAgentSdk(target: AgentSdkTarget): InstalledAgentSdk | undefined {
  const addon = target.addons['claude-agent-sdk']
  const platform = target.platform ?? addonPlatform()
  const pinned = addon.platforms[platform]
  if (!pinned) return undefined
  const dir = path.join(target.dir, `claude-agent-sdk-${addon.version}-${platform}`)
  const marker = readMarker(dir)
  if (!marker || marker.version !== addon.version || marker.platform !== platform) return undefined
  if (marker.sdk.integrity !== addon.sdk.integrity || marker.executable.integrity !== pinned.integrity) return undefined
  const entry = path.join(dir, ...marker.sdk.entry.split('/'))
  const executable = path.join(dir, ...marker.executable.path.split('/'))
  if (sizeOf(entry) !== marker.sdk.size || sizeOf(executable) !== marker.executable.size) return undefined
  return { dir, entry, executable, version: addon.version, platform }
}

/** Takes the lock file, or says that someone else holds it. A lock nobody has touched for a while is taken away first. */
function tryLock(lock: string): boolean {
  try {
    fs.writeFileSync(lock, `${process.pid}\n`, { flag: 'wx' })
    return true
  } catch (e) {
    if (code(e) !== 'EEXIST') throw e
  }
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
      // Renamed away first, so that of several brains that see it stale only one removes it
      const aside = `${lock}.${process.pid}-${randomBytes(4).toString('hex')}`
      fs.renameSync(lock, aside)
      fs.rmSync(aside, { force: true })
    }
  } catch {
    // Gone or taken over meanwhile: the next try tells
  }
  return false
}

function removeAbandoned(dir: string, name: string): void {
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!entry.startsWith(`.${name}.`) || !entry.endsWith('.tmp')) continue
    const full = path.join(dir, entry)
    try {
      if (Date.now() - fs.statSync(full).mtimeMs > ABANDONED_MS) fs.rmSync(full, { recursive: true, force: true })
    } catch {
      // Someone else removed it
    }
  }
}

export interface EnsureOptions extends AgentSdkTarget {
  fetch?: typeof fetch
  /** One line when a download starts and one when the add-on is ready. */
  log?: (line: string) => void
}

function offlineHelp(dir: string, packages: readonly AddonPackage[]): string {
  return `To install it without a connection from this machine, download these two files elsewhere and put them, under these names, into ${dir}: ${packages.map((p) => `${p.url} (as ${tarballName(p.url)})`).join(' and ')}. They are checked against the sha512 pinned in addons.json before they are used. Behind a proxy, set NODE_USE_ENV_PROXY=1 and HTTPS_PROXY`
}

async function install(opts: EnsureOptions, platform: string, pinned: AddonPlatform): Promise<InstalledAgentSdk> {
  const addon = opts.addons['claude-agent-sdk']
  const log = opts.log ?? ((line: string) => console.log(`${new Date().toISOString()} [addon] ${line}`))
  const name = `claude-agent-sdk-${addon.version}-${platform}`
  const target = path.join(opts.dir, name)
  const lock = path.join(opts.dir, `.${name}.lock`)
  try {
    await fs.promises.mkdir(opts.dir, { recursive: true })
  } catch (e) {
    throw new AddonError(`cannot create the add-on directory ${opts.dir}: ${errorText(e)}`, { cause: e })
  }

  // Another brain may be installing: wait for its tree, or for the lock
  for (;;) {
    const there = installedAgentSdk(opts)
    if (there) return there
    let locked: boolean
    try {
      locked = tryLock(lock)
    } catch (e) {
      throw new AddonError(`cannot write to the add-on directory ${opts.dir}: ${errorText(e)}`, { cause: e })
    }
    if (locked) break
    await sleep(LOCK_POLL_MS)
  }
  const beat = setInterval(() => {
    const now = new Date()
    fs.utimes(lock, now, now, () => {})
  }, LOCK_BEAT_MS)
  const work = path.join(opts.dir, `.${name}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
  try {
    const there = installedAgentSdk(opts)
    if (there) return there
    removeAbandoned(opts.dir, name)
    await fs.promises.mkdir(work)
    const started = Date.now()
    const packages = [addon.sdk, pinned] as const
    const tarballs: { file: string; size: number; downloaded: boolean }[] = []
    let announced = false
    for (const pkg of packages) {
      const placed = path.join(opts.dir, tarballName(pkg.url))
      if (fs.existsSync(placed)) {
        tarballs.push({ file: placed, size: await verifyTarball(pkg, placed), downloaded: false })
        continue
      }
      if (!announced) log(`downloading the Claude Agent SDK ${addon.version} for ${platform} from ${new URL(pkg.url).host} into ${opts.dir} (once; Claude Code waits for it)`)
      announced = true
      const file = path.join(work, tarballName(pkg.url))
      try {
        tarballs.push({ file, size: await downloadTarball(pkg, file, opts.fetch), downloaded: true })
      } catch (e) {
        if (!(e instanceof DownloadFailure)) throw e
        throw new AddonError(`cannot download the Claude Agent SDK, which Claude Code needs: ${e.message}. ${offlineHelp(opts.dir, packages)}`, { cause: e })
      }
    }

    const tree = path.join(work, 'tree')
    const scope = path.join(tree, 'node_modules', ...addon.sdk.name.split('/').slice(0, -1))
    const sdkDir = path.join(scope, addon.sdk.name.split('/').at(-1)!)
    const platformDir = path.join(scope, pinned.name.split('/').at(-1)!)
    await fs.promises.mkdir(sdkDir, { recursive: true })
    await fs.promises.mkdir(platformDir, { recursive: true })
    const unpackedSdk = await extractTarGz(tarballs[0]!.file, sdkDir)
    const unpackedPlatform = await extractTarGz(tarballs[1]!.file, platformDir)

    let main = 'sdk.mjs'
    try {
      const manifest: unknown = JSON.parse(await fs.promises.readFile(path.join(sdkDir, 'package.json'), 'utf8'))
      if (isRecord(manifest) && typeof manifest.main === 'string' && manifest.main !== '') main = manifest.main
    } catch {
      // The entry's own check below says what is missing
    }
    const entry = path.join(sdkDir, ...main.split('/').filter((part) => part !== '' && part !== '.' && part !== '..'))
    const executable = path.join(platformDir, platform.startsWith('win32-') ? 'claude.exe' : 'claude')
    const entrySize = sizeOf(entry)
    const executableSize = sizeOf(executable)
    if (entrySize === undefined) throw new AddonError(`${tarballName(addon.sdk.url)} is not the Claude Agent SDK this brain expects: it has no ${main}`)
    if (executableSize === undefined) throw new AddonError(`${tarballName(pinned.url)} is not the Claude Code package this brain expects: it has no ${path.basename(executable)}`)
    if (!platform.startsWith('win32-')) await fs.promises.chmod(executable, 0o755)
    const relative = (file: string) => path.relative(tree, file).split(path.sep).join('/')
    const marker: Marker = {
      version: addon.version,
      platform,
      sdk: { integrity: addon.sdk.integrity, entry: relative(entry), size: entrySize },
      executable: { integrity: pinned.integrity, path: relative(executable), size: executableSize },
    }
    const markerFile = await fs.promises.open(path.join(tree, MARKER), 'w', 0o644)
    await markerFile.writeFile(`${JSON.stringify(marker, null, 2)}\n`)
    await markerFile.sync()
    await markerFile.close()

    // Into place whole. A tree that is already there and good is someone else's, as good as ours; one that is
    // there and not good (cut short by hand, or made from other tarballs) gives way.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(tree, target)
        break
      } catch (e) {
        if (installedAgentSdk(opts)) break
        if (attempt > 0 || !fs.existsSync(target)) throw e
        await fs.promises.rename(target, path.join(work, 'replaced'))
      }
    }
    const ready = installedAgentSdk(opts)
    if (!ready) throw new AddonError(`the Claude Agent SDK was unpacked into ${target}, and the tree there does not check out`)
    const fetched = tarballs.filter((t) => t.downloaded)
    const from = fetched.length === 0 ? `taken from the two tarballs in ${opts.dir}` : `downloaded ${megabytes(fetched.reduce((sum, t) => sum + t.size, 0))}`
    log(`the Claude Agent SDK ${addon.version} for ${platform} is ready in ${target}: ${from} (${megabytes(tarballs[0]!.size)} + ${megabytes(tarballs[1]!.size)}), ${megabytes(unpackedSdk.bytes + unpackedPlatform.bytes)} unpacked, ${((Date.now() - started) / 1000).toFixed(1)} s`)
    return ready
  } catch (e) {
    if (e instanceof AddonError) throw e
    throw new AddonError(`cannot install the Claude Agent SDK into ${opts.dir}: ${errorText(e)}`, { cause: e })
  } finally {
    clearInterval(beat)
    await fs.promises.rm(work, { recursive: true, force: true }).catch(() => {})
    await fs.promises.rm(lock, { force: true }).catch(() => {})
  }
}

const installing = new Map<string, Promise<InstalledAgentSdk>>()

/**
 * The Agent SDK add-on, installed first when it is not there. Callers in this process share one install, and
 * other brains with the same add-on directory wait for whichever of them took the lock.
 */
export function ensureAgentSdk(opts: EnsureOptions): Promise<InstalledAgentSdk> {
  const addon = opts.addons['claude-agent-sdk']
  const platform = opts.platform ?? addonPlatform()
  const pinned = addon.platforms[platform]
  if (!pinned) {
    return Promise.reject(
      new AddonError(
        `the Claude Agent SDK ${addon.version} has no Claude Code build for this platform (${platform}); it has them for ${Object.keys(addon.platforms).sort().join(', ')}. Claude Code cannot be used from this machine; choose a provider with an API key instead`,
      ),
    )
  }
  const there = installedAgentSdk({ ...opts, platform })
  if (there) return Promise.resolve(there)
  const key = path.join(opts.dir, `${addon.version}-${platform}`)
  let running = installing.get(key)
  if (!running) {
    running = install({ ...opts, platform }, platform, pinned).finally(() => installing.delete(key))
    installing.set(key, running)
  }
  return running
}
