// The pack's dataset, fetched by itself: gtnh-almanac publishes data.sqlite and images.sqlite for each GTNH version
// as zstd files on its GitHub releases, and almanac-data.json at the brain's root pins them by URL and sha256
// (tools/pin-almanac writes it). A brain whose packdata directory has no data.sqlite downloads the one for the
// server's pack version before it reads its packdata.
//
// - The pack version is AIPLAYER_PACK_VERSION, which the game server's mod sets for the brains it starts. Without
//   it, or for a version that is not pinned, nothing is downloaded.
// - A download is hashed as it arrives and decompressed straight into a file beside the target, which is renamed
//   into place only when the hash is the pinned one; the compressed file is never on disk.
// - almanac.json in the packdata directory notes which files this code put there, from which release, and their
//   size and time. A file without such a note, or changed since, was placed by someone and is left as it is. One
//   that is ours and from another pin (the pack was upgraded, or the release rebuilt) is replaced.
// - Brains that share the directory and start together: one takes the lock and downloads, the others wait for it.
// - The brain waits for all this only so long, then starts with what is there while the download goes on; nothing
//   here stops it from starting.

import { createHash, randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { download, lockOrDone, megabytes } from '../download.ts'
import { errorText, isRecord } from '../util.ts'

export interface AlmanacFile {
  /** The zstd-compressed database on the release. */
  url: string
  /** Of the compressed file, hex. */
  sha256: string
}

export interface AlmanacRelease {
  /** The build key of the dataset, as the release notes give it. */
  build: string
  data: AlmanacFile
  images: AlmanacFile
}

export interface AlmanacManifest {
  /** By GTNH pack version: `2.9.3`. */
  releases: Record<string, AlmanacRelease>
}

const BRAIN_ROOT = path.resolve(import.meta.dirname, '..', '..')
export const ALMANAC_FILE = path.join(BRAIN_ROOT, 'almanac-data.json')
const NOTE = 'almanac.json'
const LOCK = '.almanac.lock'
const KINDS = [
  { kind: 'data', name: 'data.sqlite' },
  { kind: 'images', name: 'images.sqlite' },
] as const
type Kind = (typeof KINDS)[number]['kind']

/** The files are 40 and 50 MB compressed, 155 and 105 MB as databases. */
const MAX_COMPRESSED_BYTES = 512 * 1024 ** 2
const MAX_DATABASE_BYTES = 4 * 1024 ** 3
/** How long a brain's start waits for the dataset. */
export const PACKDATA_WAIT_MS = 180_000
const ABANDONED_MS = 3_600_000

function almanacFile(value: unknown, what: string, file: string): AlmanacFile {
  if (!isRecord(value) || typeof value.url !== 'string' || typeof value.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(value.sha256)) {
    throw new Error(`${file} does not pin ${what} (url, sha256)`)
  }
  let url: URL
  try {
    url = new URL(value.url)
  } catch {
    throw new Error(`${file}: ${what} has no usable url: ${value.url}`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error(`${file}: ${what} has no usable url: ${value.url}`)
  return { url: value.url, sha256: value.sha256 }
}

/** Reads almanac-data.json. */
export function readAlmanacManifest(file: string = ALMANAC_FILE): AlmanacManifest {
  const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (!isRecord(parsed) || !isRecord(parsed.releases)) throw new Error(`${file} lists no releases`)
  const releases: Record<string, AlmanacRelease> = {}
  for (const [version, value] of Object.entries(parsed.releases)) {
    if (!isRecord(value) || typeof value.build !== 'string') throw new Error(`${file}: the release for ${version} names no build`)
    releases[version] = { build: value.build, data: almanacFile(value.data, `the data of ${version}`, file), images: almanacFile(value.images, `the images of ${version}`, file) }
  }
  return { releases }
}

/** The server's pack version from the environment, the way the manifest writes versions: `GTNH 2.9.3` and `v2.9.3` are `2.9.3`. */
export function packVersion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const version = (env.AIPLAYER_PACK_VERSION ?? '').trim().replace(/^(?:GTNH\s+|GT New Horizons\s+)?v?(?=\d)/i, '')
  return version === '' ? undefined : version
}

interface Note {
  version: string
  build: string
  files: Partial<Record<Kind, { sha256: string; size: number; mtimeMs: number }>>
}

function readNote(dir: string): Note | undefined {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, NOTE), 'utf8'))
    if (!isRecord(parsed) || typeof parsed.version !== 'string' || typeof parsed.build !== 'string' || !isRecord(parsed.files)) return undefined
    const files: Note['files'] = {}
    for (const { kind } of KINDS) {
      const f = parsed.files[kind]
      if (isRecord(f) && typeof f.sha256 === 'string' && typeof f.size === 'number' && typeof f.mtimeMs === 'number') files[kind] = { sha256: f.sha256, size: f.size, mtimeMs: f.mtimeMs }
    }
    return { version: parsed.version, build: parsed.build, files }
  } catch {
    return undefined
  }
}

function writeNote(dir: string, note: Note): void {
  const tmp = path.join(dir, `.${NOTE}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
  fs.writeFileSync(tmp, `${JSON.stringify(note, null, 2)}\n`)
  fs.renameSync(tmp, path.join(dir, NOTE))
}

/**
 * Where a database stands: `missing`; `placed` when someone put it there (no note of ours, or changed since);
 * `current` when it is ours and from this pin; `outdated` when it is ours and from another.
 */
type Standing = 'missing' | 'placed' | 'current' | 'outdated'

function standing(dir: string, name: string, noted: { sha256: string; size: number; mtimeMs: number } | undefined, pinned: AlmanacFile): Standing {
  let stat: fs.Stats
  try {
    stat = fs.statSync(path.join(dir, name))
  } catch {
    return 'missing'
  }
  if (!noted || stat.size !== noted.size || stat.mtimeMs !== noted.mtimeMs) return 'placed'
  return noted.sha256 === pinned.sha256 ? 'current' : 'outdated'
}

/** Which of the two databases to fetch. The images go with the data: beside data someone placed, they are left alone. */
function wanted(dir: string, release: AlmanacRelease): Kind[] {
  const note = readNote(dir)
  const data = standing(dir, 'data.sqlite', note?.files.data, release.data)
  if (data === 'placed') return []
  const images = standing(dir, 'images.sqlite', note?.files.images, release.images)
  return [...(data === 'current' ? [] : (['data'] as const)), ...(images === 'missing' || images === 'outdated' ? (['images'] as const) : [])]
}

/** Downloads one compressed database, decompressing it into `file` as it arrives; throws unless its sha256 is the pinned one. */
async function fetchDatabase(pinned: AlmanacFile, file: string, fetchFn: typeof fetch | undefined): Promise<{ compressed: number; size: number }> {
  const hash = createHash('sha256')
  const zstd = zlib.createZstdDecompress()
  const out = await fs.promises.open(file, 'w', 0o644)
  let size = 0
  // The decompressed side is written by its own loop; the download below feeds the other side and waits for it
  const written = (async () => {
    for await (const chunk of zstd as AsyncIterable<Buffer>) {
      size += chunk.length
      if (size > MAX_DATABASE_BYTES) throw new Error(`it decompresses to more than ${megabytes(MAX_DATABASE_BYTES)}`)
      await out.write(chunk)
    }
  })()
  // When it fails, the rest of the download is still hashed: a file that is not the pinned one is reported as that
  let failed = false
  written.catch(() => {
    failed = true
  })
  zstd.on('error', () => {
    failed = true
  })
  try {
    const compressed = await download(pinned.url, {
      fetch: fetchFn,
      maxBytes: MAX_COMPRESSED_BYTES,
      write: async (chunk) => {
        hash.update(chunk)
        if (failed || zstd.destroyed) return
        if (!zstd.write(chunk)) await new Promise<void>((resolve) => {
          const go = () => {
            zstd.off('drain', go)
            zstd.off('close', go)
            resolve()
          }
          zstd.once('drain', go)
          zstd.once('close', go)
        })
      },
    })
    const actual = hash.digest('hex')
    if (actual !== pinned.sha256) throw new Error(`${pinned.url}: sha256 mismatch: the download is ${megabytes(compressed)} with ${actual}, and almanac-data.json pins ${pinned.sha256} (the release may have been rebuilt since this brain was packed). It was not used`)
    if (!zstd.destroyed) zstd.end()
    try {
      await written
    } catch (e) {
      throw new Error(`${pinned.url}: cannot decompress it: ${errorText(e)}`, { cause: e })
    }
    await out.sync()
    return { compressed, size }
  } catch (e) {
    zstd.destroy()
    await written.catch(() => {})
    throw e
  } finally {
    await out.close().catch(() => {})
  }
}

function removeAbandoned(dir: string): void {
  let entries: string[]
  try {
    entries = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const entry of entries) {
    if (!/^\.(?:data|images)\.sqlite\..*\.tmp$/.test(entry)) continue
    const full = path.join(dir, entry)
    try {
      if (Date.now() - fs.statSync(full).mtimeMs > ABANDONED_MS) fs.rmSync(full, { force: true })
    } catch {
      // Someone else removed it
    }
  }
}

export interface FetchPackDataOptions {
  /** The packdata directory. */
  dir: string
  version: string
  release: AlmanacRelease
  fetch?: typeof fetch | undefined
  log: (message: string) => void
}

/**
 * Brings the packdata directory to the pinned dataset where that is this code's to do. Returns the databases it
 * fetched; throws when a download fails, with whatever was complete by then in place.
 */
export async function fetchPackData(opts: FetchPackDataOptions): Promise<Kind[]> {
  const { dir, version, release } = opts
  if (wanted(dir, release).length === 0) return []
  await fs.promises.mkdir(dir, { recursive: true })
  const held = await lockOrDone(path.join(dir, LOCK), () => (wanted(dir, release).length === 0 ? true : undefined))
  if ('done' in held) return []
  const fetched: Kind[] = []
  try {
    removeAbandoned(dir)
    const todo = wanted(dir, release)
    if (todo.length === 0) return []
    const started = Date.now()
    opts.log(`Downloading the GTNH ${version} dataset (build ${release.build.slice(0, 16)}) from ${new URL(release.data.url).host} into ${dir}: ${todo.map((kind) => `${kind}.sqlite`).join(' and ')}.`)
    const sizes: string[] = []
    for (const { kind, name } of KINDS) {
      if (!todo.includes(kind)) continue
      const tmp = path.join(dir, `.${name}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
      try {
        const { compressed, size } = await fetchDatabase(release[kind], tmp, opts.fetch)
        const stat = await fs.promises.stat(tmp)
        await fs.promises.rename(tmp, path.join(dir, name))
        // Noted after the file is in place: a brain that dies between the two leaves a file that counts as placed
        const note = readNote(dir)
        const files = note?.version === version && note.build === release.build ? note.files : {}
        writeNote(dir, { version, build: release.build, files: { ...files, [kind]: { sha256: release[kind].sha256, size: stat.size, mtimeMs: stat.mtimeMs } } })
        fetched.push(kind)
        sizes.push(`${name} ${megabytes(size)} (${megabytes(compressed)} downloaded)`)
      } finally {
        await fs.promises.rm(tmp, { force: true }).catch(() => {})
      }
    }
    opts.log(`The GTNH ${version} dataset is in ${dir}: ${sizes.join(', ')}, ${((Date.now() - started) / 1000).toFixed(1)} s.`)
    return fetched
  } finally {
    await held.release()
  }
}

export interface PreparePackDataOptions {
  dir: string
  env?: NodeJS.ProcessEnv
  manifestFile?: string
  fetch?: typeof fetch
  log: (message: string) => void
  /** How long to wait for the downloads before going on without them. */
  waitMs?: number
}

/**
 * Before the packdata is read: fetches the pinned dataset when the directory has none, waiting for it up to waitMs.
 * Never throws. Says in one line why nothing is fetched (no pack version, a version that is not pinned, files that
 * someone placed are simply used and need no line), and in one line when a download fails; the brain then starts
 * with what is there. The promise it returns resolves when the wait is over; `settled` when the work itself is.
 */
export function preparePackData(opts: PreparePackDataOptions): { ready: Promise<void>; settled: Promise<void> } {
  const nothing = { ready: Promise.resolve(), settled: Promise.resolve() }
  const { dir, log } = opts
  const has = (name: string) => fs.existsSync(path.join(dir, name))
  // Someone's own data.sqlite, or an export in files (docs/PACKDATA.md), is what this brain reads
  if (!has('data.sqlite') && (has('meta.json') || has('quests.jsonl') || has('items.jsonl') || has('recipes.jsonl'))) return nothing
  let manifest: AlmanacManifest
  try {
    manifest = readAlmanacManifest(opts.manifestFile)
  } catch (e) {
    if (!has('data.sqlite')) log(`No dataset is downloaded: ${errorText(e)}.`)
    return nothing
  }
  const version = packVersion(opts.env)
  const note = readNote(dir)
  if (version === undefined) {
    if (!has('data.sqlite')) log(`No dataset is downloaded: the server's pack version is not known (AIPLAYER_PACK_VERSION is not set; the pinned versions are ${Object.keys(manifest.releases).join(', ')}). Put a data.sqlite into ${dir} by hand, or see docs/PACKDATA.md.`)
    return nothing
  }
  const release = manifest.releases[version]
  if (!release) {
    if (!has('data.sqlite') || note !== undefined) {
      log(`No dataset is downloaded: this brain pins none for pack version ${version} (it has ${Object.keys(manifest.releases).join(', ')})${has('data.sqlite') && note ? `; the one in ${dir} is for ${note.version}` : ''}. docs/PACKDATA.md says how to export one.`)
    }
    return nothing
  }
  const settled = fetchPackData({ dir, version, release, fetch: opts.fetch, log }).then(
    () => {},
    (e: unknown) => {
      log(`Cannot download the GTNH ${version} dataset: ${errorText(e)}. The brain goes on with what is in ${dir}. To place it by hand: download ${release.data.url} and ${release.images.url}, decompress them (zstd -d) and save them there as data.sqlite and images.sqlite.`)
    },
  )
  const waitMs = opts.waitMs ?? PACKDATA_WAIT_MS
  let timer: NodeJS.Timeout | undefined
  const ready = Promise.race([
    settled,
    new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        log(`The GTNH ${version} dataset is still downloading after ${Math.round(waitMs / 1000)} s; the brain starts with what is in ${dir} now and reads the dataset at its next start.`)
        resolve()
      }, waitMs)
    }),
  ]).finally(() => clearTimeout(timer))
  return { ready, settled }
}
