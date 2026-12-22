// How the path for models that see images works in the agent: images in tool results are only given to models that
// can see them, stay only for this turn, and are then replaced by a placeholder.
// A fake game and a fake model that answers by script; tools, history and log are all real.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { LIVE_IMAGES_MAX } from '../src/agent/agent.ts'
import { countImages } from '../src/llm/index.ts'
import type { GenerateRequest, ToolResultPart } from '../src/llm/index.ts'
import { decodePng } from '../src/design/index.ts'
import { PICTURES_KEPT, PictureStore, pictureMediaType } from '../src/store/pictures.ts'
import { NO_VISION_NOTE } from '../src/tools/pictures.ts'
import { told, makeAgent, reply } from './agent-harness.ts'
import type { MakeAgentOptions } from './agent-harness.ts'
import { tmpDir, worldBlocksAnswer } from './helpers.ts'

/** The fake world has a small pile of stone, which view_area can see. */
function agentWithWorld(t: { onTestFinished(fn: () => void): void }, opts: MakeAgentOptions = {}) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  const pictures = new PictureStore(tmp.dir)
  const h = makeAgent({ dir: tmp.dir, pictures, ...opts })
  h.game.handlers['world.blocks'] = (p) => worldBlocksAnswer(p, { '10,63,-4': 'minecraft:stone', '11,63,-4': 'minecraft:stone' })
  return { ...h, pictures, dir: tmp.dir }
}

/** All tool results in a request, in the order they appear. */
function toolResults(req: GenerateRequest): ToolResultPart[] {
  return req.messages.flatMap((m) => (m.role === 'user' ? m.content.filter((p) => p.type === 'tool_result') : []))
}

describe('agent: showing images to the model', () => {
  it('A model that can see images: the image it asked for is sent along with the tool result; in the next turn it is replaced by a placeholder text and not sent or paid for again; the history file has no image', async (t) => {
    const h = agentWithWorld(t, { vision: true })
    h.llm.enqueue(reply('', [{ id: 'look', name: 'view_area', input: { radius: 4 } }]), reply('', [{ id: 'note', name: 'report', input: { text: 'A small pile of stone.' } }]), reply(''))
    h.agent.handleEvent(told('Look around you'))
    await h.agent.whenIdle()

    // 1st request: no picture yet
    assert.equal(countImages(h.llm.requests[0]!.messages), 0)
    // 2nd request (with view_area's result): the picture comes with that result
    const seen = toolResults(h.llm.requests[1]!).find((r) => r.toolCallId === 'look')!
    assert.equal(seen.images?.length, 1)
    assert.match(seen.content, /^Picture of x 6\.\.14, y 61\.\.72, z -8\.\.0 \(9×12×9 blocks\): iso view from the southeast corner/)
    const image = seen.images![0]!
    assert.deepEqual([image.mediaType, image.label], ['image/png', 'iso view from the southeast corner of the world at x 6..14, y 61..72, z -8..0'])
    assert.ok(decodePng(Buffer.from(image.data, 'base64')).width > 100)
    // 3rd request (going on in the same turn): the picture is still there to think about
    assert.equal(countImages(h.llm.requests[2]!.messages), 1)

    // The next turn
    h.llm.enqueue(reply('', [{ name: 'report', input: { text: 'Still that pile of stone.' } }]), reply(''))
    h.agent.handleEvent(told('And now?'))
    await h.agent.whenIdle()
    for (const n of [3, 4]) {
      const req = h.llm.requests[n]!
      assert.equal(countImages(req.messages), 0, `request ${n} must not carry the old picture`)
      assert.equal(JSON.stringify(req.messages).includes(image.data), false)
      const old = toolResults(req).find((r) => r.toolCallId === 'look')!
      assert.equal(old.images, undefined)
      assert.match(old.content, /^\[picture seen earlier, no longer attached: iso view from the southeast corner of the world at x 6\.\.14, y 61\.\.72, z -8\.\.0\. Ask for it again if you need to look at it once more\.\]\nPicture of x 6\.\.14/)
    }
    // The history on disk has no picture content either (so it isn't sent after a restart)
    const saved = fs.readFileSync(path.join(h.dir, 'history.json'), 'utf8')
    assert.equal(saved.includes(image.data.slice(0, 200)), false)
    assert.ok(saved.includes('picture seen earlier, no longer attached'))
    assert.ok(saved.length < 30_000, `history.json is ${saved.length} chars`)
  })

  it("A model that can't see images: the same tool gives only text (saying at the start that images can't be seen), and the request has no image; the image is stored all the same and shown in the panel's conversation log", async (t) => {
    const h = agentWithWorld(t)
    h.llm.enqueue(reply('', [{ id: 'look', name: 'view_area', input: { radius: 4 } }]), reply(''))
    h.agent.handleEvent(told('Look around you'))
    await h.agent.whenIdle()
    assert.equal(countImages(h.llm.requests[1]!.messages), 0)
    const result = toolResults(h.llm.requests[1]!).find((r) => r.toolCallId === 'look')!
    assert.equal(result.images, undefined)
    assert.ok(result.content.startsWith(`${NO_VISION_NOTE}\nArea x 6..14, y 61..72, z -8..0 (9×12×9 blocks).`), result.content)
    assert.match(result.content, /\ny=63: 2 of 81 cells filled: 2 stone\n/)

    const entry = h.log.recent(0, 100).find((e) => e.kind === 'tool_result' && e.who === 'view_area')!
    assert.equal(entry.pictures?.length, 1)
    const png = h.pictures.get(entry.pictures![0]!)
    assert.ok(png && decodePng(png).width > 100)
    // The blocks the picture was drawn from are saved too (for the panel's 3D preview): the very box the body gave,
    // plus the mark for its own position (Steve stands outside the box and isn't marked)
    assert.deepEqual(entry.scenes, entry.pictures)
    const blocks = h.pictures.blocks(entry.pictures![0]!) as { x: number; y: number; z: number; sx: number; sy: number; sz: number; palette: { id: string }[] }
    assert.deepEqual([blocks.x, blocks.y, blocks.z, blocks.sx, blocks.sy, blocks.sz], [6, 61, -8, 9, 12, 9])
    assert.deepEqual(blocks.palette.map((k) => k.id), ['minecraft:air', 'minecraft:stone', '@Alu'])
    // Other tool results have no pictures
    assert.equal(h.log.recent(0, 100).filter((e) => e.pictures !== undefined).length, 1)
  })

  it(`Many images asked for in one turn: at most ${LIVE_IMAGES_MAX} are sent at the same time, and earlier ones are replaced by placeholder text`, async (t) => {
    const h = agentWithWorld(t, { vision: true })
    const looks = LIVE_IMAGES_MAX + 2
    for (let n = 0; n < looks; n++) h.llm.enqueue(reply('', [{ id: `look${n}`, name: 'view_area', input: { radius: 2 + n } }]))
    h.llm.enqueue(reply(''))
    h.agent.handleEvent(told('Look a few more times'))
    await h.agent.whenIdle()
    // One more for each further look, up to the limit
    assert.deepEqual(h.llm.requests.map((r) => countImages(r.messages)), [0, 1, 2, 3, 4, 4, 4])
    const last = toolResults(h.llm.requests[looks]!)
    assert.deepEqual(last.map((r) => [r.toolCallId, r.images?.length ?? 0, r.content.startsWith('[picture seen earlier')]), [
      ['look0', 0, true],
      ['look1', 0, true],
      ['look2', 1, false],
      ['look3', 1, false],
      ['look4', 1, false],
      ['look5', 1, false],
    ])
  })

  it('JPEG observation bytes remain JPEG across restart and are pruned together with older PNG observations', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const jpg = fs.readFileSync(new URL('./fixtures/vision-format.jpg', import.meta.url))
    const store = new PictureStore(tmp.dir)
    const id = store.save(jpg, undefined, 'image/jpeg')
    assert.ok(fs.existsSync(path.join(store.dir, `${id}.jpg`)))
    assert.equal(fs.existsSync(path.join(store.dir, `${id}.png`)), false)
    const restarted = new PictureStore(tmp.dir)
    assert.deepEqual(restarted.get(id), jpg)
    assert.equal(pictureMediaType(restarted.get(id)!), 'image/jpeg')
    for (let n = 0; n < PICTURES_KEPT; n++) store.save(n % 2 ? jpg : Buffer.from('legacy png test image'))
    assert.equal(store.get(id), undefined)
    assert.equal(fs.readdirSync(store.dir).filter(file => /\.(png|jpg)$/.test(file)).length, PICTURES_KEPT)
  })

  it('Only the most recent images are kept for the panel, and old ones are cleaned up automatically; an invalid id gets nothing', (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const store = new PictureStore(tmp.dir)
    const ids: string[] = []
    for (let n = 0; n < PICTURES_KEPT + 5; n++) ids.push(store.save(Buffer.from(`picture ${n}`)))
    assert.equal(new Set(ids).size, ids.length)
    assert.equal(fs.readdirSync(path.join(tmp.dir, 'pictures')).length, PICTURES_KEPT)
    assert.deepEqual([store.get(ids[0]!), store.get(ids[4]!)], [undefined, undefined])
    assert.equal(store.get(ids[5]!)?.toString(), 'picture 5')
    assert.equal(store.get(ids.at(-1)!)?.toString(), `picture ${PICTURES_KEPT + 4}`)
    for (const bad of ['', '../config', 'a/b', `${ids.at(-1)!}.png`, '..']) assert.equal(store.get(bad), undefined)
    // Still there after a restart
    assert.equal(new PictureStore(tmp.dir).get(ids.at(-1)!)?.toString(), `picture ${PICTURES_KEPT + 4}`)

    // A rough picture is saved together with the blocks it was drawn from; when the picture is cleaned up, so are
    // they
    const withBlocks = store.save(Buffer.from('a drawing'), { sx: 1, runs: [0, 1] })
    assert.deepEqual(store.blocks(withBlocks), { sx: 1, runs: [0, 1] })
    assert.equal(store.blocks(ids.at(-1)!), undefined)
    for (let n = 0; n < PICTURES_KEPT; n++) store.save(Buffer.from('newer'))
    assert.deepEqual([store.get(withBlocks), store.blocks(withBlocks)], [undefined, undefined])
    assert.deepEqual(fs.readdirSync(path.join(tmp.dir, 'pictures')).filter((f) => f.endsWith('.json')), [])
  })
})
