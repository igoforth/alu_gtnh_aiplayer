// The Antigravity CLI as an add-on: a machine that has no `agy` of its own gets one when the Antigravity model kind
// is first used or signed in to, the way Google's own installer (antigravity.google/cli/install.sh) gets it: the
// release server's manifest for this platform names the current build's address and sha512, and the download is
// checked against that. Google's licence does not allow passing the CLI on, so it is fetched on the host.
//
// On disk, below the add-on directory (AIPLAYER_ADDONS_DIR, else `addons` in the data directory), as addon.ts lays
// out the Agent SDK:
//
//   antigravity-cli-<platform>/                      the installed tree
//     installed.json                                 written last: what the tree was made from
//     agy, or agy.exe
//
// The CLI replaces itself with newer builds in the background, as it does anywhere; the tree is not checked against
// what was downloaded after it is made.

import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { AddonError, addonsDir, downloadTarball, extractTarGz, isMusl, tarballName } from './addon.ts'
import type { Pinned } from './addon.ts'
import { DownloadError, lockOrDone, megabytes, removeAbandoned } from '../download.ts'
import { errorText, isRecord } from '../util.ts'

/** The release server Google's installer asks, and its names for the platforms. */
const MANIFESTS = 'https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests'
const RELEASES: Record<string, string> = {
  'linux-x64': 'linux_amd64',
  'linux-arm64': 'linux_arm64',
  'darwin-x64': 'darwin_amd64',
  'darwin-arm64': 'darwin_arm64',
  'win32-x64': 'windows_amd64',
  'win32-arm64': 'windows_arm64',
}
const MARKER = 'installed.json'

/** The current build for a platform, as the release server's manifest names it. */
export async function currentBuild(platform: string, fetchFn: typeof fetch = fetch): Promise<Pinned & { version: string }> {
  const url = `${MANIFESTS}/${RELEASES[platform]}.json`
  let manifest: unknown
  try {
    const response = await fetchFn(url, { signal: AbortSignal.timeout(60_000) })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    manifest = await response.json()
  } catch (e) {
    throw new AddonError(`cannot ask ${new URL(url).host} for the current Antigravity CLI: ${errorText(e)}. Install the CLI yourself (https://antigravity.google/docs/getting-started?tab=cli) for the user the brain runs as, or name one in AIPLAYER_ANTIGRAVITY_PATH`, { cause: e })
  }
  if (!isRecord(manifest) || typeof manifest.version !== 'string' || typeof manifest.url !== 'string' || typeof manifest.sha512 !== 'string' || !/^[0-9a-f]{128}$/.test(manifest.sha512)) {
    throw new AddonError(`${url} does not describe a build of the Antigravity CLI (version, url, sha512)`)
  }
  if (URL.parse(manifest.url)?.protocol !== 'https:' || !/^[A-Za-z0-9._-]+\.(?:tar\.gz|exe)$/.test(tarballName(manifest.url))) throw new AddonError(`${url} names a download this brain does not take: ${manifest.url}`)
  return { version: manifest.version, url: manifest.url, integrity: `sha512-${Buffer.from(manifest.sha512, 'hex').toString('base64')}` }
}

export interface AntigravityTarget {
  /** The add-on directory. */
  dir: string
  /** `process.platform-process.arch`. */
  platform?: string
}

export interface EnsureAntigravity extends AntigravityTarget {
  fetch?: typeof fetch
  /** One line when a download starts and one when the add-on is ready. */
  log?: (line: string) => void
}

const thisPlatform = (): string => `${process.platform}-${process.arch}`
const treeOf = (target: AntigravityTarget, platform: string): string => path.join(target.dir, `antigravity-cli-${platform}`)
const binaryName = (platform: string): string => (platform.startsWith('win32-') ? 'agy.exe' : 'agy')

/** The installed executable, when its tree is there whole. Cheap: two stats. */
export function installedAntigravity(target: AntigravityTarget): string | undefined {
  const dir = treeOf(target, target.platform ?? thisPlatform())
  const executable = path.join(dir, binaryName(target.platform ?? thisPlatform()))
  return fs.existsSync(path.join(dir, MARKER)) && fs.existsSync(executable) ? executable : undefined
}

async function install(opts: EnsureAntigravity, platform: string): Promise<string> {
  const log = opts.log ?? ((line: string) => console.log(`${new Date().toISOString()} [addon] ${line}`))
  const name = path.basename(treeOf(opts, platform))
  const target = treeOf(opts, platform)
  const lock = path.join(opts.dir, `.${name}.lock`)
  try {
    await fs.promises.mkdir(opts.dir, { recursive: true })
  } catch (e) {
    throw new AddonError(`cannot create the add-on directory ${opts.dir}: ${errorText(e)}`, { cause: e })
  }
  // Another brain may be installing: wait for its tree, or for the lock
  let held: Awaited<ReturnType<typeof lockOrDone<string>>>
  try {
    held = await lockOrDone(lock, () => installedAntigravity(opts))
  } catch (e) {
    throw new AddonError(`cannot write to the add-on directory ${opts.dir}: ${errorText(e)}`, { cause: e })
  }
  if ('done' in held) return held.done
  const work = path.join(opts.dir, `.${name}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`)
  try {
    const there = installedAntigravity(opts)
    if (there) return there
    removeAbandoned(opts.dir, name)
    await fs.promises.mkdir(work)
    const build = await currentBuild(platform, opts.fetch)
    const { version } = build
    const archiveName = tarballName(build.url)
    log(`downloading the Antigravity CLI ${version} for ${platform} from ${new URL(build.url).host} into ${opts.dir} (once; the Antigravity model kind waits for it)`)
    const archive = path.join(work, archiveName)
    let size: number
    try {
      size = await downloadTarball(build, archive, opts.fetch, "the release server's manifest")
    } catch (e) {
      if (!(e instanceof DownloadError)) throw e
      throw new AddonError(`cannot download the Antigravity CLI: ${e.message}. Install the CLI yourself (https://antigravity.google/docs/getting-started?tab=cli) for the user the brain runs as, or name one in AIPLAYER_ANTIGRAVITY_PATH`, { cause: e })
    }
    const tree = path.join(work, 'tree')
    await fs.promises.mkdir(tree)
    const executable = path.join(tree, binaryName(platform))
    if (archiveName.endsWith('.tar.gz')) {
      // The archive holds the one program, named antigravity
      const unpacked = path.join(work, 'unpacked')
      await fs.promises.mkdir(unpacked)
      await extractTarGz(archive, unpacked, { strip: false })
      try {
        await fs.promises.rename(path.join(unpacked, 'antigravity'), executable)
      } catch (e) {
        throw new AddonError(`${archiveName} is not the Antigravity CLI this brain expects: it has no file named antigravity`, { cause: e })
      }
    } else await fs.promises.copyFile(archive, executable)
    if (!platform.startsWith('win32-')) await fs.promises.chmod(executable, 0o755)
    const marker = { version, platform, integrity: build.integrity, size: fs.statSync(executable).size }
    const markerFile = await fs.promises.open(path.join(tree, MARKER), 'w', 0o644)
    await markerFile.writeFile(`${JSON.stringify(marker, null, 2)}\n`)
    await markerFile.sync()
    await markerFile.close()
    // Into place whole. A tree that is already there and good is someone else's, as good as ours; one that is
    // there and not good gives way.
    for (let attempt = 0; ; attempt++) {
      try {
        await fs.promises.rename(tree, target)
        break
      } catch (e) {
        if (installedAntigravity(opts)) break
        if (attempt > 0 || !fs.existsSync(target)) throw e
        await fs.promises.rename(target, path.join(work, 'replaced'))
      }
    }
    const ready = installedAntigravity(opts)
    if (!ready) throw new AddonError(`the Antigravity CLI was unpacked into ${target}, and the tree there does not check out`)
    log(`the Antigravity CLI ${version} for ${platform} is ready in ${target}: downloaded ${megabytes(size)}, ${megabytes(marker.size)} on disk`)
    return ready
  } catch (e) {
    if (e instanceof AddonError) throw e
    throw new AddonError(`cannot install the Antigravity CLI into ${opts.dir}: ${errorText(e)}`, { cause: e })
  } finally {
    await fs.promises.rm(work, { recursive: true, force: true }).catch(() => {})
    await held.release()
  }
}

const installing = new Map<string, Promise<string>>()

/**
 * The Antigravity CLI add-on's executable, installed first when it is not there. Callers in this process share one
 * install, and other brains with the same add-on directory wait for whichever of them took the lock.
 */
export function ensureAntigravity(opts: EnsureAntigravity): Promise<string> {
  const platform = opts.platform ?? thisPlatform()
  if (!RELEASES[platform] || (opts.platform === undefined && isMusl())) {
    return Promise.reject(new AddonError(`the Antigravity CLI has no build for this platform (${platform}${isMusl() ? ', musl libc' : ''}); it has them for ${Object.keys(RELEASES).sort().join(', ')} (Linux with glibc). The Antigravity model kind cannot be used from this machine`))
  }
  const there = installedAntigravity({ ...opts, platform })
  if (there) return Promise.resolve(there)
  const key = treeOf(opts, platform)
  let running = installing.get(key)
  if (!running) {
    running = install({ ...opts, platform }, platform).finally(() => installing.delete(key))
    installing.set(key, running)
  }
  return running
}

/** Where the brain's own copy goes, as the environment says. */
export function antigravityTarget(env: NodeJS.ProcessEnv = process.env): AntigravityTarget {
  return { dir: addonsDir(env) }
}
