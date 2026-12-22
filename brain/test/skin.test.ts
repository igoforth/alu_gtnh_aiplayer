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

describe('查皮肤', () => {
  it('查到：存 Mojang 给的账号名（大小写照它的）和签过名的 textures；第二个请求要了签名', async () => {
    const f = fakeFetch(found)
    const r = await lookUpSkin('notch', { fetch: f.fetch })
    assert.deepEqual(r, { ok: true, skin: { account: 'Notch', value: withSkin({ url: SKIN_URL }), signature: 'c2ln' } })
    assert.deepEqual(f.asked, ['https://api.mojang.com/users/profiles/minecraft/notch', `https://sessionserver.mojang.com/session/minecraft/profile/${ID}?unsigned=false`])
  })

  it('没有这个账号：204、404、400（不是账号能用的名字）都是 no_account，不再问第二步', async () => {
    for (const status of [204, 404, 400]) {
      const f = fakeFetch({ status })
      assert.deepEqual(await lookUpSkin('nobody_here', { fetch: f.fetch }), { ok: false, reason: 'no_account' })
      assert.equal(f.asked.length, 1)
    }
  })

  it('账号用的是默认皮肤（textures 里没有 SKIN）：default_skin', async () => {
    const f = fakeFetch(found, { status: 200, body: { id: ID, name: 'Notch', properties: [{ name: 'textures', value: withSkin(), signature: 'c2ln' }] } })
    assert.deepEqual(await lookUpSkin('Notch', { fetch: f.fetch }), { ok: false, reason: 'default_skin' })
  })

  it('问不到：网络出错、限流、服务器出错都是 unreachable，并说明是哪一种', async () => {
    assert.deepEqual(await lookUpSkin('Notch', { fetch: fakeFetch(new TypeError('fetch failed')).fetch }), { ok: false, reason: 'unreachable', detail: 'fetch failed' })
    assert.deepEqual(await lookUpSkin('Notch', { fetch: fakeFetch({ status: 429 }).fetch }), { ok: false, reason: 'unreachable', detail: 'HTTP 429, too many requests' })
    assert.deepEqual(await lookUpSkin('Notch', { fetch: fakeFetch(found, { status: 503 }).fetch }), { ok: false, reason: 'unreachable', detail: 'HTTP 503' })
    assert.deepEqual(await lookUpSkin('Notch', { fetch: fakeFetch(found, new Error('The operation was aborted due to timeout')).fetch }), {
      ok: false,
      reason: 'unreachable',
      detail: 'The operation was aborted due to timeout',
    })
  })

  it('回答不像样：没有 id、没有签名的 textures、比游戏收的长，都是 bad_answer，不拿来用', async () => {
    assert.equal((await lookUpSkin('Notch', { fetch: fakeFetch({ status: 200, body: { name: 'Notch' } }).fetch })).ok, false)
    const unsigned = fakeFetch(found, { status: 200, body: { id: ID, name: 'Notch', properties: [{ name: 'textures', value: withSkin({ url: SKIN_URL }) }] } })
    assert.deepEqual(await lookUpSkin('Notch', { fetch: unsigned.fetch }), { ok: false, reason: 'bad_answer', detail: 'the profile carried no signed textures' })
    const long = fakeFetch(found, { status: 200, body: { id: ID, name: 'Notch', properties: [{ name: 'textures', value: 'A'.repeat(16_001), signature: 'c2ln' }] } })
    assert.equal((await lookUpSkin('Notch', { fetch: long.fetch })).ok, false)
  })

  it('skinTexture：指向哪张皮肤图（细手臂的带 slim）；不是皮肤的都是 undefined', () => {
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

describe('皮肤图', () => {
  it('skinPictureSource：只认 textures.minecraft.net 上的图，http 的也一律用 https 去取；hash 是图的名字', () => {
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

  it('notSkinPicture：64×64 和老的 64×32 的 PNG 才是皮肤图，别的说明是什么', () => {
    assert.equal(notSkinPicture(skinPng()), undefined)
    assert.equal(notSkinPicture(skinPng(64, 32)), undefined)
    assert.equal(notSkinPicture(skinPng(128, 128)), 'a 128×128 PNG, not a 64×64 or 64×32 skin')
    assert.equal(notSkinPicture(Buffer.from('<html>not a picture</html>')), 'not a PNG')
    assert.equal(notSkinPicture(Buffer.alloc(0)), 'not a PNG')
  })

  it('取一次就留着：两次请求只问一次，同时来的请求等同一次；不跟着跳转；存到磁盘上，下次启动从磁盘读', async (t) => {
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

  it(`磁盘上只留最新的 ${SKIN_PICTURES_KEPT} 张`, async (t) => {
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

  it('取不到：网络出错、限流、服务器出错是 unreachable；别的状态、太大、不是皮肤图的 PNG 是 bad_answer；都不留着', async () => {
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

  it(`取不到的图 ${SKIN_PICTURE_RETRY_MS / 1000} 秒内不再去问，过了再问`, async () => {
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
