// Looking up the skin of a premium account (src/panel/skin.ts): first the id by name, then the signed profile; and
// the skin image the panel uses for the face. fetch is a fake one, without connecting to Mojang.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { SKIN_PICTURES_KEPT, SKIN_PICTURE_MAX_BYTES, SKIN_PICTURE_RETRY_MS, SkinPictures, lookUpSkin, notSkinPicture, skinPictureSource, skinTexture } from '../src/panel/skin.ts'
import { encodePng, tmpDir } from './helpers.ts'

const ID = '069a79f444e94726a5befca90e38aaf5'
const SKIN_URL = 'http://textures.minecraft.net/texture/292009a4925b58f02c77dadc3ecef07ea4c7472f64e0fdc32ce5522489362680'
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64')
const withSkin = (skin?: unknown) => b64({ timestamp: 1, profileId: ID, profileName: 'Notch', textures: skin === undefined ? {} : { SKIN: skin } })

type Answer = { status: number; body?: unknown } | Error

/** A fetch that answers the account lookup and the profile from the two given answers, and records what was asked. */
function fakeFetch(byName: Answer, profile: Answer = { status: 200, body: { id: ID, name: 'Notch', properties: [{ name: 'textures', value: withSkin({ url: SKIN_URL }), signature: 'c2ln' }] } }) {
  const asked: string[] = []
  const fetch = (async (input: string | URL | Request) => {
    const url = String(input)
    asked.push(url)
    const answer = url.startsWith('https://api.mojang.com/') ? byName : profile
    if (answer instanceof Error) throw answer
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status })
  }) as typeof globalThis.fetch
  return { fetch, asked }
}

const found = { status: 200, body: { id: ID, name: 'Notch' } }

describe('looking up a skin', () => {
  it('Found: it stores the account name Mojang gives (with its capitals) and the signed textures; the second request asked for the signature', async () => {
    const f = fakeFetch(found)
    const r = await lookUpSkin('notch', { fetch: f.fetch })
    assert.deepEqual(r, { ok: true, skin: { account: 'Notch', value: withSkin({ url: SKIN_URL }), signature: 'c2ln' } })
    assert.deepEqual(f.asked, ['https://api.mojang.com/users/profiles/minecraft/notch', `https://sessionserver.mojang.com/session/minecraft/profile/${ID}?unsigned=false`])
  })

  it("No such account: 204, 404 and 400 (not a name an account can have) are all no_account, and the second step isn't asked", async () => {
    for (const status of [204, 404, 400]) {
      const f = fakeFetch({ status })
      assert.deepEqual(await lookUpSkin('nobody_here', { fetch: f.fetch }), { ok: false, reason: 'no_account' })
      assert.equal(f.asked.length, 1)
    }
  })

  it('The account uses the default skin (no SKIN in textures): default_skin', async () => {
    const f = fakeFetch(found, { status: 200, body: { id: ID, name: 'Notch', properties: [{ name: 'textures', value: withSkin(), signature: 'c2ln' }] } })
    assert.deepEqual(await lookUpSkin('Notch', { fetch: f.fetch }), { ok: false, reason: 'default_skin' })
  })

  it("Can't ask: network errors, rate limits and server errors are all unreachable, saying which", async () => {
    assert.deepEqual(await lookUpSkin('Notch', { fetch: fakeFetch(new TypeError('fetch failed')).fetch }), { ok: false, reason: 'unreachable', detail: 'fetch failed' })
    assert.deepEqual(await lookUpSkin('Notch', { fetch: fakeFetch({ status: 429 }).fetch }), { ok: false, reason: 'unreachable', detail: 'HTTP 429, too many requests' })
    assert.deepEqual(await lookUpSkin('Notch', { fetch: fakeFetch(found, { status: 503 }).fetch }), { ok: false, reason: 'unreachable', detail: 'HTTP 503' })
    assert.deepEqual(await lookUpSkin('Notch', { fetch: fakeFetch(found, new Error('The operation was aborted due to timeout')).fetch }), {
      ok: false,
      reason: 'unreachable',
      detail: 'The operation was aborted due to timeout',
    })
  })

  it("The answer isn't right: no id, textures without a signature, longer than the game takes, all are bad_answer and aren't used", async () => {
    assert.equal((await lookUpSkin('Notch', { fetch: fakeFetch({ status: 200, body: { name: 'Notch' } }).fetch })).ok, false)
    const unsigned = fakeFetch(found, { status: 200, body: { id: ID, name: 'Notch', properties: [{ name: 'textures', value: withSkin({ url: SKIN_URL }) }] } })
    assert.deepEqual(await lookUpSkin('Notch', { fetch: unsigned.fetch }), { ok: false, reason: 'bad_answer', detail: 'the profile carried no signed textures' })
    const long = fakeFetch(found, { status: 200, body: { id: ID, name: 'Notch', properties: [{ name: 'textures', value: 'A'.repeat(16_001), signature: 'c2ln' }] } })
    assert.equal((await lookUpSkin('Notch', { fetch: long.fetch })).ok, false)
  })

  it("skinTexture: which skin picture it points to (with slim for thin arms); undefined for everything that isn't a skin", () => {
    assert.equal(skinTexture(withSkin({ url: SKIN_URL })), SKIN_URL)
    assert.equal(skinTexture(withSkin({ url: SKIN_URL, metadata: { model: 'slim' } })), `${SKIN_URL} slim`)
    assert.equal(skinTexture(withSkin()), undefined)
    assert.equal(skinTexture('not base64 json'), undefined)
  })
})

/** A skin picture: a PNG of that size, every pixel the given color. */
const skinPng = (width = 64, height = 64, rgba: [number, number, number, number] = [200, 150, 100, 255]) =>
  encodePng({ width, height, rgba: Buffer.from(Array.from({ length: width * height * 4 }, (_, i) => rgba[i % 4]!)) })

const HASH = '292009a4925b58f02c77dadc3ecef07ea4c7472f64e0fdc32ce5522489362680'
const SOURCE = { url: `https://textures.minecraft.net/texture/${HASH}`, hash: HASH }

/** A fetch that answers every request with the given answer (a fresh copy each time), and records what was asked. */
function pictureFetch(answer: () => Response | Error) {
  const asked: { url: string; init: RequestInit | undefined }[] = []
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    asked.push({ url: String(input), init })
    const a = answer()
    if (a instanceof Error) throw a
    return a
  }) as typeof globalThis.fetch
  return { fetch, asked }
}

describe('skin pictures', () => {
  it('skinPictureSource: only pictures on textures.minecraft.net are accepted, and http ones are always fetched over https; the hash is the name of the picture', () => {
    assert.deepEqual(skinPictureSource(withSkin({ url: SKIN_URL })), SOURCE)
    assert.deepEqual(skinPictureSource(withSkin({ url: SOURCE.url, metadata: { model: 'slim' } })), SOURCE)
    for (const url of [
      `https://textures.minecraft.net.evil.example/texture/${HASH}`,
      `https://evil.example/texture/${HASH}`,
      `https://textures.minecraft.net:8443/texture/${HASH}`,
      `https://user@textures.minecraft.net/texture/${HASH}`,
      `ftp://textures.minecraft.net/texture/${HASH}`,
      `https://textures.minecraft.net/other/${HASH}`,
      'https://textures.minecraft.net/texture/../config.json',
      'https://textures.minecraft.net/texture/not-hex',
      'not a url',
    ]) {
      assert.equal(skinPictureSource(withSkin({ url })), undefined, url)
    }
    assert.equal(skinPictureSource(withSkin()), undefined)
    assert.equal(skinPictureSource('not base64 json'), undefined)
  })

  it('notSkinPicture: only PNGs of 64×64 and the old 64×32 are skin pictures; for others it says what they are', () => {
    assert.equal(notSkinPicture(skinPng()), undefined)
    assert.equal(notSkinPicture(skinPng(64, 32)), undefined)
    assert.equal(notSkinPicture(skinPng(128, 128)), 'a 128×128 PNG, not a 64×64 or 64×32 skin')
    assert.equal(notSkinPicture(Buffer.from('<html>not a picture</html>')), 'not a PNG')
    assert.equal(notSkinPicture(Buffer.alloc(0)), 'not a PNG')
  })

  it("Fetched once and kept: two requests ask only once, and simultaneous ones wait for the same; redirects aren't followed; it is stored on disk and read from there at the next start", async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(() => tmp.cleanup())
    const png = skinPng()
    const f = pictureFetch(() => new Response(png, { headers: { 'content-type': 'image/png' } }))
    const pictures = new SkinPictures({ fetch: f.fetch, dir: tmp.dir })
    const [first, second] = await Promise.all([pictures.get(SOURCE), pictures.get(SOURCE)])
    assert.deepEqual([first, second], [{ ok: true, png }, { ok: true, png }])
    assert.deepEqual(await pictures.get(SOURCE), { ok: true, png })
    assert.deepEqual(f.asked.map((a) => a.url), [SOURCE.url])
    assert.equal(f.asked[0]!.init?.redirect, 'manual')
    assert.deepEqual(fs.readFileSync(path.join(tmp.dir, `${HASH}.png`)), png)

    const restarted = pictureFetch(() => new Error('must not be asked'))
    assert.deepEqual(await new SkinPictures({ fetch: restarted.fetch, dir: tmp.dir }).get(SOURCE), { ok: true, png })
    assert.equal(restarted.asked.length, 0)

    // A copy on disk that is not a skin picture is not used: it is removed and fetched again
    fs.writeFileSync(path.join(tmp.dir, `${HASH}.png`), 'garbage')
    const again = pictureFetch(() => new Response(png))
    assert.deepEqual(await new SkinPictures({ fetch: again.fetch, dir: tmp.dir }).get(SOURCE), { ok: true, png })
    assert.equal(again.asked.length, 1)
    assert.deepEqual(fs.readFileSync(path.join(tmp.dir, `${HASH}.png`)), png)
  })

  it(`Only the latest ${SKIN_PICTURES_KEPT} are kept on disk`, async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(() => tmp.cleanup())
    const pictures = new SkinPictures({ fetch: pictureFetch(() => new Response(skinPng())).fetch, dir: tmp.dir })
    const hashes = Array.from({ length: SKIN_PICTURES_KEPT + 2 }, (_, i) => `a${i}`)
    for (const [i, hash] of hashes.entries()) {
      assert.equal((await pictures.get({ url: `https://textures.minecraft.net/texture/${hash}`, hash })).ok, true)
      // A second apart (and all before the next one is written), so which is newest does not hang on the clock's resolution
      fs.utimesSync(path.join(tmp.dir, `${hash}.png`), 1_000_000 + i, 1_000_000 + i)
    }
    assert.deepEqual(fs.readdirSync(tmp.dir).sort(), hashes.slice(-SKIN_PICTURES_KEPT).map((h) => `${h}.png`))
  })

  it("Can't be fetched: network errors, rate limits and server errors are unreachable; other statuses, too large and PNGs that aren't skin pictures are bad_answer; none are kept", async () => {
    const cases: [() => Response | Error, string, string][] = [
      [() => new TypeError('fetch failed'), 'unreachable', 'fetch failed'],
      [() => new Response(null, { status: 429 }), 'unreachable', 'HTTP 429, too many requests'],
      [() => new Response(null, { status: 503 }), 'unreachable', 'HTTP 503'],
      [() => new Response(null, { status: 404 }), 'bad_answer', 'HTTP 404'],
      [() => new Response(null, { status: 302, headers: { location: 'https://evil.example/skin.png' } }), 'bad_answer', 'HTTP 302'],
      [() => new Response('<html>no</html>', { headers: { 'content-type': 'text/html' } }), 'bad_answer', 'not a PNG'],
      [() => new Response(skinPng(128, 128)), 'bad_answer', 'a 128×128 PNG, not a 64×64 or 64×32 skin'],
      [() => new Response(Buffer.concat([skinPng(), Buffer.alloc(SKIN_PICTURE_MAX_BYTES)])), 'bad_answer', `larger than ${SKIN_PICTURE_MAX_BYTES / 1024} KiB`],
    ]
    for (const [answer, reason, detail] of cases) {
      const tmp = tmpDir()
      try {
        assert.deepEqual(await new SkinPictures({ fetch: pictureFetch(answer).fetch, dir: tmp.dir }).get(SOURCE), { ok: false, reason, detail }, detail)
        assert.deepEqual(fs.readdirSync(tmp.dir), [], detail)
      } finally {
        tmp.cleanup()
      }
    }
  })

  it(`A picture that could not be fetched is not asked for again for ${SKIN_PICTURE_RETRY_MS / 1000} seconds, and then it is`, async () => {
    const clock = { now: 1_000_000 }
    let down = true
    const png = skinPng()
    const f = pictureFetch(() => (down ? new TypeError('fetch failed') : new Response(png)))
    const pictures = new SkinPictures({ fetch: f.fetch, now: () => clock.now })
    assert.equal((await pictures.get(SOURCE)).ok, false)
    down = false
    clock.now += SKIN_PICTURE_RETRY_MS - 1
    assert.deepEqual(await pictures.get(SOURCE), { ok: false, reason: 'unreachable', detail: 'fetch failed' })
    assert.equal(f.asked.length, 1)
    clock.now += 1
    assert.deepEqual(await pictures.get(SOURCE), { ok: true, png })
    assert.equal(f.asked.length, 2)
  })
})
