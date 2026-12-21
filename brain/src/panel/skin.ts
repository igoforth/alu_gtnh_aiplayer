// A Minecraft account's skin, for the bot to wear: the account's signed `textures` property, as Mojang gives it.
// Two public requests, no key: the account's id by name, then its profile with the signature.

import type { BotSkin } from '../store/config.ts'
import { SKIN_SIGNATURE_MAX_CHARS, SKIN_VALUE_MAX_CHARS } from '../store/config.ts'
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

/** The skin picture a `textures` value points to (its URL, and `slim` for the thin-armed model); undefined for none. */
export function skinTexture(value: string): string | undefined {
  try {
    const payload: unknown = JSON.parse(Buffer.from(value, 'base64').toString('utf8'))
    const skin = isRecord(payload) && isRecord(payload.textures) ? payload.textures.SKIN : undefined
    if (!isRecord(skin) || typeof skin.url !== 'string' || skin.url.length === 0) return undefined
    const slim = isRecord(skin.metadata) && skin.metadata.model === 'slim'
    return slim ? `${skin.url} slim` : skin.url
  } catch {
    return undefined
  }
}
