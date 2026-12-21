// 查一个正版账号的皮肤（src/panel/skin.ts）：先按名字查 id，再拿带签名的 profile。fetch 是假的，不连 Mojang。

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { lookUpSkin, skinTexture } from '../src/panel/skin.ts'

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
