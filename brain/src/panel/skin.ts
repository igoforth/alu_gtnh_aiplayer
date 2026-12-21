// A Minecraft account's skin, for the bot to wear: the account's signed `textures` property, as Mojang gives it.
// Two public requests, no key: the account's id by name, then its profile with the signature.
// And the picture that skin points to, for the panel to draw the bot's face: fetched once from textures.minecraft.net
// and kept, in memory and in the data directory's skins/.

import fs from 'node:fs'
import path from 'node:path'
import type { BotSkin } from '../store/config.ts'
import { SKIN_SIGNATURE_MAX_CHARS, SKIN_VALUE_MAX_CHARS } from '../store/config.ts'
import { writeFileAtomic } from '../store/files.ts'
import { errorText, isRecord } from '../util.ts'

const PROFILE_BY_NAME = 'https://api.mojang.com/users/profiles/minecraft/'
const SESSION_PROFILE = 'https://sessionserver.mojang.com/session/minecraft/profile/'
const TIMEOUT_MS = 10_000

/**
 * What a lookup found. Failing ones say which way: no account has that name; the account wears the default skin
 * (Mojang has no skin of its own to give); Mojang could not be asked (network, timeout, an error status, rate
 * limiting: `detail` says which); Mojang answered something that is not a signed skin.
 */
export type SkinLookup =
  | { ok: true; skin: BotSkin }
  | { ok: false; reason: 'no_account' }
  | { ok: false; reason: 'default_skin' }
  | { ok: false; reason: 'unreachable' | 'bad_answer'; detail: string }

export interface SkinLookupOptions {
  fetch?: typeof fetch
  timeoutMs?: number
}

/** Looks up the skin the account with that name wears now. Never throws. */
export async function lookUpSkin(account: string, opts: SkinLookupOptions = {}): Promise<SkinLookup> {
  const get = opts.fetch ?? fetch
  const ask = async (url: string): Promise<{ status: number; body: unknown } | { failed: string }> => {
    try {
      const res = await get(url, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS) })
      const text = await res.text()
      let body: unknown
      try {
        body = text.length > 0 ? JSON.parse(text) : undefined
      } catch {
        body = undefined
      }
      return { status: res.status, body }
    } catch (e) {
      return { failed: errorText(e) }
    }
  }
  const unreachable = (status: number): SkinLookup => ({
    ok: false,
    reason: 'unreachable',
    detail: status === 429 ? 'HTTP 429, too many requests' : `HTTP ${status}`,
  })

  const byName = await ask(PROFILE_BY_NAME + encodeURIComponent(account))
  if ('failed' in byName) return { ok: false, reason: 'unreachable', detail: byName.failed }
  // 400: not a name an account can have
  if (byName.status === 204 || byName.status === 400 || byName.status === 404) return { ok: false, reason: 'no_account' }
  if (byName.status !== 200) return unreachable(byName.status)
  const id = isRecord(byName.body) && typeof byName.body.id === 'string' ? byName.body.id : ''
  if (!/^[0-9a-fA-F]{32}$/.test(id)) return { ok: false, reason: 'bad_answer', detail: 'the account lookup carried no id' }

  const profile = await ask(`${SESSION_PROFILE}${id}?unsigned=false`)
  if ('failed' in profile) return { ok: false, reason: 'unreachable', detail: profile.failed }
  if (profile.status === 204 || profile.status === 404) return { ok: false, reason: 'no_account' }
  if (profile.status !== 200) return unreachable(profile.status)
  const body = isRecord(profile.body) ? profile.body : {}
  const name = typeof body.name === 'string' ? body.name : account
  const textures = Array.isArray(body.properties) ? body.properties.find((p) => isRecord(p) && p.name === 'textures') : undefined
  const value = isRecord(textures) && typeof textures.value === 'string' ? textures.value : ''
  const signature = isRecord(textures) && typeof textures.signature === 'string' ? textures.signature : ''
  if (value.length === 0 || signature.length === 0) return { ok: false, reason: 'bad_answer', detail: 'the profile carried no signed textures' }
  if (value.length > SKIN_VALUE_MAX_CHARS || signature.length > SKIN_SIGNATURE_MAX_CHARS) return { ok: false, reason: 'bad_answer', detail: 'the textures are longer than the game takes' }
  if (skinTexture(value) === undefined) return { ok: false, reason: 'default_skin' }
  return { ok: true, skin: { account: name, value, signature } }
}

/** The SKIN entry of a `textures` value: its picture's URL, and whether it is for the thin-armed model. */
function skinEntry(value: string): { url: string; slim: boolean } | undefined {
  try {
    const payload: unknown = JSON.parse(Buffer.from(value, 'base64').toString('utf8'))
    const skin = isRecord(payload) && isRecord(payload.textures) ? payload.textures.SKIN : undefined
    if (!isRecord(skin) || typeof skin.url !== 'string' || skin.url.length === 0) return undefined
    return { url: skin.url, slim: isRecord(skin.metadata) && skin.metadata.model === 'slim' }
  } catch {
    return undefined
  }
}

/** The skin picture a `textures` value points to (its URL, and `slim` for the thin-armed model); undefined for none. */
export function skinTexture(value: string): string | undefined {
  const skin = skinEntry(value)
  if (!skin) return undefined
  return skin.slim ? `${skin.url} slim` : skin.url
}

const TEXTURE_HOST = 'textures.minecraft.net'
/** The most a skin picture may weigh: a 64×64 PNG is a few KB. */
export const SKIN_PICTURE_MAX_BYTES = 64 * 1024
/** How many skin pictures are kept, in memory and on disk: the one it wears and a few it wore before. */
export const SKIN_PICTURES_KEPT = 8
/** After a fetch that failed, the same picture is not asked for again for this long. */
export const SKIN_PICTURE_RETRY_MS = 60_000
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** Where a skin's picture is fetched from: https on textures.minecraft.net, always; `hash` names the picture. */
export interface SkinPictureSource {
  url: string
  hash: string
}

/**
 * Where to fetch the picture a `textures` value points to. Only a picture on textures.minecraft.net (named there as
 * http or https, fetched over https either way); undefined for a value with no skin, or one that points anywhere else.
 */
export function skinPictureSource(value: string): SkinPictureSource | undefined {
  const skin = skinEntry(value)
  if (!skin) return undefined
  let url: URL
  try {
    url = new URL(skin.url)
  } catch {
    return undefined
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
  if (url.hostname !== TEXTURE_HOST || url.port !== '' || url.username !== '' || url.password !== '') return undefined
  const hash = /^\/texture\/([0-9a-f]{1,128})$/.exec(url.pathname)?.[1]
  return hash === undefined ? undefined : { url: `https://${TEXTURE_HOST}/texture/${hash}`, hash }
}

/** Why the bytes are not a skin picture (a PNG 64 wide and 64 high, or 32 for an old skin); undefined when they are one. */
export function notSkinPicture(png: Buffer): string | undefined {
  if (png.length < 24 || !png.subarray(0, 8).equals(PNG_SIGNATURE) || png.toString('latin1', 12, 16) !== 'IHDR') return 'not a PNG'
  const width = png.readUInt32BE(16)
  const height = png.readUInt32BE(20)
  if (width !== 64 || (height !== 64 && height !== 32)) return `a ${width}×${height} PNG, not a 64×64 or 64×32 skin`
  return undefined
}

/**
 * What came of asking for a skin picture. Failing ones say which way: textures.minecraft.net could not be asked
 * (network, timeout, rate limiting, a server error: `detail` says which), or answered something that is not a skin
 * picture (another status, too large, not a 64×64 PNG).
 */
export type SkinPicture = { ok: true; png: Buffer } | { ok: false; reason: 'unreachable' | 'bad_answer'; detail: string }

export interface SkinPictureOptions {
  fetch?: typeof fetch
  timeoutMs?: number
  /** Where fetched pictures are kept across restarts (the data directory's skins/); without it, in memory only. */
  dir?: string
  now?(): number
}

/**
 * Skin pictures, each fetched once from textures.minecraft.net and kept by its hash. Requests for one that is being
 * fetched wait for that fetch; one whose fetch failed is not asked for again for SKIN_PICTURE_RETRY_MS.
 */
export class SkinPictures {
  private readonly opts: SkinPictureOptions
  /** Kept pictures, the most recently used last. */
  private readonly kept = new Map<string, Buffer>()
  private readonly fetching = new Map<string, Promise<SkinPicture>>()
  private readonly failed = new Map<string, { at: number; answer: SkinPicture }>()

  constructor(opts: SkinPictureOptions = {}) {
    this.opts = opts
  }

  /** The picture at that source: kept, or fetched now. Never throws. */
  get(source: SkinPictureSource): Promise<SkinPicture> {
    const png = this.kept.get(source.hash) ?? this.fromDisk(source.hash)
    if (png) {
      this.keep(source.hash, png)
      return Promise.resolve({ ok: true, png })
    }
    const failure = this.failed.get(source.hash)
    if (failure && this.now() - failure.at < SKIN_PICTURE_RETRY_MS) return Promise.resolve(failure.answer)
    let pending = this.fetching.get(source.hash)
    if (!pending) {
      pending = this.download(source.url)
        .then((answer) => {
          if (answer.ok) {
            this.failed.delete(source.hash)
            this.keep(source.hash, answer.png)
            this.toDisk(source.hash, answer.png)
          } else {
            this.failed.set(source.hash, { at: this.now(), answer })
          }
          return answer
        })
        .finally(() => this.fetching.delete(source.hash))
      this.fetching.set(source.hash, pending)
    }
    return pending
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  private keep(hash: string, png: Buffer): void {
    this.kept.delete(hash)
    this.kept.set(hash, png)
    for (const old of this.kept.keys()) {
      if (this.kept.size <= SKIN_PICTURES_KEPT) break
      this.kept.delete(old)
    }
  }

  private async download(url: string): Promise<SkinPicture> {
    const get = this.opts.fetch ?? fetch
    try {
      // No redirects: the picture comes from textures.minecraft.net itself or not at all
      const res = await get(url, { headers: { accept: 'image/png' }, redirect: 'manual', signal: AbortSignal.timeout(this.opts.timeoutMs ?? TIMEOUT_MS) })
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => {})
        const detail = res.status === 429 ? 'HTTP 429, too many requests' : `HTTP ${res.status}`
        return { ok: false, reason: res.status === 429 || res.status >= 500 ? 'unreachable' : 'bad_answer', detail }
      }
      const png = await cappedBody(res, SKIN_PICTURE_MAX_BYTES)
      if (!png) return { ok: false, reason: 'bad_answer', detail: `larger than ${SKIN_PICTURE_MAX_BYTES / 1024} KiB` }
      const wrong = notSkinPicture(png)
      return wrong ? { ok: false, reason: 'bad_answer', detail: wrong } : { ok: true, png }
    } catch (e) {
      return { ok: false, reason: 'unreachable', detail: errorText(e) }
    }
  }

  /** A picture kept on disk by an earlier run; one that is not a skin picture (any more) is removed. */
  private fromDisk(hash: string): Buffer | undefined {
    if (this.opts.dir === undefined) return undefined
    const file = path.join(this.opts.dir, `${hash}.png`)
    let png: Buffer
    try {
      png = fs.readFileSync(file)
    } catch {
      return undefined
    }
    if (png.length > SKIN_PICTURE_MAX_BYTES || notSkinPicture(png) !== undefined) {
      try {
        fs.rmSync(file, { force: true })
      } catch {
        /* fetched again and written over */
      }
      return undefined
    }
    return png
  }

  /** Keeps the picture on disk, and only the newest SKIN_PICTURES_KEPT of them. A disk that refuses costs only the copy. */
  private toDisk(hash: string, png: Buffer): void {
    const dir = this.opts.dir
    if (dir === undefined) return
    try {
      writeFileAtomic(path.join(dir, `${hash}.png`), png)
      const pictures = fs
        .readdirSync(dir)
        .filter((name) => /^[0-9a-f]{1,128}\.png$/.test(name))
        .map((name) => ({ name, at: fs.statSync(path.join(dir, name)).mtimeMs }))
        .sort((a, b) => b.at - a.at)
      for (const old of pictures.slice(SKIN_PICTURES_KEPT)) fs.rmSync(path.join(dir, old.name), { force: true })
    } catch (e) {
      console.error(`[panel] could not keep the skin picture ${hash} on disk: ${errorText(e)}`)
    }
  }
}

/** A response's body, unless it is longer than max bytes: then undefined, and the rest is not read. */
async function cappedBody(res: Response, max: number): Promise<Buffer | undefined> {
  if (Number(res.headers.get('content-length') ?? 0) > max) {
    await res.body?.cancel().catch(() => {})
    return undefined
  }
  if (!res.body) return Buffer.alloc(0)
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) return Buffer.concat(chunks)
    size += value.byteLength
    if (size > max) {
      await reader.cancel().catch(() => {})
      return undefined
    }
    chunks.push(value)
  }
}
