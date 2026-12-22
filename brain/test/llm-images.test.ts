// Showing images to the model: how each of the two wire formats carries them, when they are replaced by placeholder
// text, and "test connection" trying one with an image.
// Against the mock model service (which, like the real APIs, checks where images are put and what they contain, and
// answers 400 when it isn't valid).

import assert from 'node:assert/strict'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'
import { countImages, createClient, imagePlaceholder, keepLatestImages, testConnection, withoutImages } from '../src/llm/index.ts'
import type { GenerateRequest, ImageAttachment, Message } from '../src/llm/index.ts'
import { Raster, encodePng } from '../src/render/index.ts'
import { anthropicConfig, openaiConfig, user } from './helpers.ts'
import { MockLlm, imagesInRequest } from './mock-llm.ts'

const TOOLS = [{ name: 'view_area', description: 'Look', inputSchema: { type: 'object', properties: {} } }]

function picture(label: string, shade = 200): ImageAttachment {
  return { label, mediaType: 'image/png', data: encodePng(new Raster(4, 4, [shade, 10, 10])).toString('base64') }
}

/**
 * One turn: the model called two tools, the first result has an image and the second only text; a system notice
 * follows.
 */
function turnWithPicture(image: ImageAttachment): Message[] {
  return [
    user('Steve: what does it look like?'),
    {
      role: 'assistant',
      content: [
        { type: 'tool_call', id: 'call_a', name: 'view_area', input: {} },
        { type: 'tool_call', id: 'call_b', name: 'view_area', input: { view: 'top' } },
      ],
    },
    {
      role: 'user',
      content: [
        { type: 'tool_result', toolCallId: 'call_a', content: 'Picture of x 0..3.', images: [image] },
        { type: 'tool_result', toolCallId: 'call_b', content: 'offline', isError: true },
        { type: 'text', text: 'step limit reached' },
      ],
    },
  ]
}

const request = (messages: Message[]): GenerateRequest => ({ system: 'You are a test bot.', messages, tools: TOOLS })

describe('showing pictures to the model', () => {
  const llm = new MockLlm()
  beforeAll(async () => {
    await llm.start()
  })
  afterAll(() => llm.stop())
  beforeEach(() => {
    llm.requests.length = 0
    llm.rejected.length = 0
    llm.clearScript()
  })

  it('OpenAI-compatible: pictures in tool results go into a user message right after them (tool messages can only be text), stating in front which result they belong to', async () => {
    const image = picture('iso view of the world at x 0..3')
    await createClient(openaiConfig(llm.openaiBaseUrl), { retry: false }).generate(request(turnWithPicture(image)))
    assert.deepEqual(llm.rejected, [])
    assert.deepEqual(llm.requests[0]!.body.messages.slice(3), [
      { role: 'tool', tool_call_id: 'call_a', content: 'Picture of x 0..3.\n[The picture is in the next message.]' },
      { role: 'tool', tool_call_id: 'call_b', content: 'ERROR: offline' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '[Picture from the tool result above: iso view of the world at x 0..3]' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${image.data}` } },
          { type: 'text', text: 'step limit reached' },
        ],
      },
    ])
    assert.deepEqual(imagesInRequest(llm.requests[0]!).map((i) => [i.mediaType, i.bytes.toString('base64')]), [['image/png', image.data]])
  })

  it('Anthropic-compatible: pictures go into the content of the tool_result, text first and pictures after', async () => {
    const image = picture('iso view of the world at x 0..3')
    await createClient(anthropicConfig(llm.anthropicBaseUrl, { options: { promptCaching: false } }), { retry: false }).generate(request(turnWithPicture(image)))
    assert.deepEqual(llm.rejected, [])
    assert.deepEqual(llm.requests[0]!.body.messages[2], {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call_a',
          content: [
            { type: 'text', text: 'Picture of x 0..3.' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: image.data } },
          ],
        },
        { type: 'tool_result', tool_use_id: 'call_b', content: 'offline', is_error: true },
        { type: 'text', text: 'step limit reached' },
      ],
    })
    assert.equal(imagesInRequest(llm.requests[0]!).length, 1)
  })

  it('Messages without pictures are sent as they used to be: the content is still a single text', async () => {
    const plain = withoutImages(turnWithPicture(picture('p')))
    await createClient(openaiConfig(llm.openaiBaseUrl), { retry: false }).generate(request(plain))
    await createClient(anthropicConfig(llm.anthropicBaseUrl), { retry: false }).generate(request(plain))
    assert.deepEqual(llm.rejected, [])
    const placeholder = imagePlaceholder(picture('p'))
    assert.deepEqual(llm.requests[0]!.body.messages.slice(3), [
      { role: 'tool', tool_call_id: 'call_a', content: `${placeholder}\nPicture of x 0..3.` },
      { role: 'tool', tool_call_id: 'call_b', content: 'ERROR: offline' },
      { role: 'user', content: 'step limit reached' },
    ])
    assert.equal(llm.requests[1]!.body.messages[2].content[0].content, `${placeholder}\nPicture of x 0..3.`)
    assert.deepEqual([imagesInRequest(llm.requests[0]!), imagesInRequest(llm.requests[1]!)], [[], []])
  })

  it("Only the latest few pictures are kept: earlier ones become a placeholder sentence (saying which picture it was) at the very front of that result; the original messages aren't touched", () => {
    const a = picture('first look', 10)
    const b = picture('second look', 20)
    const c = picture('third look', 30)
    const messages: Message[] = [
      user('go'),
      { role: 'assistant', content: [{ type: 'tool_call', id: 't1', name: 'view_area', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 't1', content: 'two pictures', images: [a, b] }] },
      { role: 'assistant', content: [{ type: 'tool_call', id: 't2', name: 'view_area', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 't2', content: 'one picture', images: [c] }, { type: 'image', image: a }] },
    ]
    const before = structuredClone(messages)
    assert.equal(countImages(messages), 4)
    // When all fit, returned unchanged
    assert.equal(keepLatestImages(messages, 4), messages)

    const two = keepLatestImages(messages, 2)
    assert.equal(countImages(two), 2)
    assert.deepEqual(two[2], { role: 'user', content: [{ type: 'tool_result', toolCallId: 't1', content: `${imagePlaceholder(a)}\n${imagePlaceholder(b)}\ntwo pictures` }] })
    assert.deepEqual(two[4], messages[4])

    // Of two images in one result, only the earlier one can be replaced
    const three = keepLatestImages(messages, 3)
    assert.deepEqual(three[2], { role: 'user', content: [{ type: 'tool_result', toolCallId: 't1', content: `${imagePlaceholder(a)}\ntwo pictures`, images: [b] }] })

    const none = withoutImages(messages)
    assert.equal(countImages(none), 0)
    assert.deepEqual(none[4], { role: 'user', content: [{ type: 'tool_result', toolCallId: 't2', content: `${imagePlaceholder(c)}\none picture` }, { type: 'text', text: imagePlaceholder(a) }] })
    assert.equal(JSON.stringify(none).includes(a.data), false)
    assert.match(imagePlaceholder(a), /^\[picture seen earlier, no longer attached: first look\. /)
    assert.deepEqual(messages, before)
  })

  it('After old pictures were replaced, only the Anthropic thinking blocks after them are dropped; earlier thinking and opaque blocks of other adapters stay', () => {
    const img1 = picture('first', 10)
    const img2 = picture('second', 20)
    const messages: Message[] = [
      user('start'),
      {
        role: 'assistant',
        content: [
          { type: 'opaque', provider: 'anthropic-messages', data: { type: 'thinking', thinking: 'before img1', signature: 'sig-before' } },
          { type: 'tool_call', id: 'c1', name: 'view_area', input: {} },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 'c1', content: 'seen 1', images: [img1] }] },
      {
        role: 'assistant',
        content: [
          { type: 'opaque', provider: 'anthropic-messages', data: { type: 'thinking', thinking: 'after img1', signature: 'sig-after' } },
          { type: 'opaque', provider: 'anthropic-messages', data: { type: 'redacted_thinking', data: 'ENC==' } },
          { type: 'opaque', provider: 'openai-chat', data: { reasoning_content: 'keep me' } },
          { type: 'tool_call', id: 'c2', name: 'view_area', input: {} },
        ],
      },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 'c2', content: 'seen 2', images: [img2] }] },
    ]
    const keptOne = keepLatestImages(messages, 1)
    assert.deepEqual(
      keptOne[1]!.role === 'assistant' ? keptOne[1]!.content.map((p) => p.type) : [],
      ['opaque', 'tool_call'],
    )
    assert.deepEqual(
      keptOne[3]!.role === 'assistant' ? keptOne[3]!.content.map((p) => p.type) : [],
      ['opaque', 'tool_call'],
    )
    assert.equal(
      keptOne[3]!.role === 'assistant' && keptOne[3]!.content[0]!.type === 'opaque' ? keptOne[3]!.content[0]!.provider : '',
      'openai-chat',
    )
    // The original array wasn't changed
    assert.equal(messages[3]!.role === 'assistant' ? messages[3]!.content.length : 0, 4)
  })

  it("Testing the connection: with a model marked as able to see pictures the request has a small one, and an API that doesn't take pictures is reported on the spot; without the mark there is no picture", async () => {
    const seeing = await testConnection(openaiConfig(llm.openaiBaseUrl, { vision: true }))
    assert.deepEqual([seeing.ok, seeing.withPicture, seeing.reply], [true, true, 'ok'])
    assert.equal(imagesInRequest(llm.requests[0]!).length, 1)
    assert.equal((await testConnection(anthropicConfig(llm.anthropicBaseUrl, { vision: true }))).ok, true)
    assert.equal(imagesInRequest(llm.requests[1]!).length, 1)
    assert.deepEqual(llm.rejected, [])

    const plain = await testConnection(openaiConfig(llm.openaiBaseUrl))
    assert.deepEqual([plain.ok, plain.withPicture], [true, undefined])
    assert.deepEqual(imagesInRequest(llm.requests[2]!), [])

    // This model doesn't accept images after all
    llm.enqueue({ status: 400, errorMessage: 'This model does not support image input.' })
    const refused = await testConnection(openaiConfig(llm.openaiBaseUrl, { vision: true }))
    assert.deepEqual([refused.ok, refused.withPicture, refused.error?.status], [false, true, 400])
    assert.match(refused.error!.message, /does not support image input/)
  })

  it('The mock model service refuses pictures in the wrong place or with wrong content, as a real API does', async () => {
    const good = picture('p')
    const send = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${llm.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
    const call = { id: 'c1', type: 'function', function: { name: 'view_area', arguments: '{}' } }
    // OpenAI: the image was put into the tool message
    const inTool = await send('/v1/chat/completions', {
      model: 'm',
      messages: [
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: null, tool_calls: [call] },
        { role: 'tool', tool_call_id: 'c1', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${good.data}` } }] },
      ],
    })
    assert.equal(inTool.status, 400)
    assert.match(((await inTool.json()) as { error: { message: string } }).error.message, /image_url content parts are only allowed in messages with the user role/)
    // Both providers: claims to be a PNG, but the content isn't
    const notPng = Buffer.from('this is not a png file!!').toString('base64')
    const badOpenAi = await send('/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${notPng}` } }] }] })
    assert.equal(badOpenAi.status, 400)
    const badAnthropic = await send('/v1/messages', { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: notPng } }] }] }, { 'anthropic-version': '2023-06-01' })
    assert.equal(badAnthropic.status, 400)
    assert.match(((await badAnthropic.json()) as { error: { message: string } }).error.message, /Could not process image/)
    assert.equal(llm.rejected.length, 3)
  })
})
