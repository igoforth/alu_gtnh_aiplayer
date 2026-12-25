// The ChatGPT plan adapter without the network: the Responses request it builds, the reply it collects from the event
// stream (the shapes captured on the plan route with a real account, see fixture comments), and what each documented
// error becomes.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import type { TestContext } from 'vitest'
import { ChatGptAccount, LIMIT_PAUSE_MS } from '../src/llm/chatgpt-account.ts'
import { TOKEN_URL } from '../src/llm/chatgpt-auth.ts'
import { LlmError, createClient, listAdapters, listRemoteModels, testConnection } from '../src/llm/index.ts'
import type { GenerateRequest, LlmClient, Message, ProviderConfig, ToolSpec, UsageRecord } from '../src/llm/index.ts'
import { FakeOpenAi, MODELS_URL, RESPONSES_URL, answer, apiError, completed, credentials, jsonResponse, messageItem, sse } from './fixture-chatgpt.ts'
import { buildResponsesBody } from '../src/llm/responses.ts'
import { tmpDir, user } from './helpers.ts'

const TOOLS: ToolSpec[] = [
  { name: 'say', description: 'Say something', inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } },
  { name: 'look', description: 'Look around', inputSchema: { type: 'object', properties: {} } },
]

function request(messages: Message[], extra: Partial<GenerateRequest> = {}): GenerateRequest {
  return { system: 'You are a test bot.', messages, tools: TOOLS, ...extra }
}

const config = (extra: Partial<ProviderConfig> = {}): ProviderConfig => ({ id: 'cg', label: 'ChatGPT', kind: 'chatgpt', baseUrl: '', apiKey: '', model: 'gpt-test', ...extra })

interface Setup {
  fake: FakeOpenAi
  account: ChatGptAccount
  client(extra?: Partial<ProviderConfig>): LlmClient
  /** The body of the n-th request to /v1/responses. */
  sent(n?: number): Record<string, unknown>
  calls(): number
}

function setup(t: TestContext, saved: ReturnType<typeof credentials> | null = credentials(), now?: () => number): Setup {
  const { dir, cleanup } = tmpDir('aiplayer-chatgpt-')
  const fake = new FakeOpenAi()
  const account = new ChatGptAccount({ dir: path.join(dir, 'chatgpt'), fetch: fake.fetch, ...(now ? { now } : {}) })
  if (saved) {
    fs.mkdirSync(account.dir, { recursive: true })
    fs.writeFileSync(path.join(account.dir, 'credentials.json'), JSON.stringify(saved))
  }
  t.onTestFinished(() => {
    account.close()
    cleanup()
  })
  return {
    fake,
    account,
    client: (extra = {}) => createClient(config(extra), { retry: false, fetch: fake.fetch, chatgptAccount: account }),
    sent: (n = 0) => fake.to(RESPONSES_URL)[n]?.body ?? {},
    calls: () => fake.to(RESPONSES_URL).length,
  }
}

async function failure(p: Promise<unknown>): Promise<LlmError> {
  try {
    await p
  } catch (e) {
    assert.ok(e instanceof LlmError, `expected LlmError, got ${String(e)}`)
    return e
  }
  assert.fail('expected the call to fail')
}

// The plan route's usage as captured on 2026-10-15 (Plus account): totals beside a per-item attribution
const PLAN_USAGE = {
  attribution: { items: { msg_first: { cached_tokens: 0, input_tokens: 23, output_tokens: 0 }, rs_1: { cached_tokens: 0, input_tokens: 2, output_tokens: 69 }, msg_1: { cached_tokens: 0, input_tokens: 0, output_tokens: 54 } } },
  input_tokens: 83,
  input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0 },
  output_tokens: 123,
  output_tokens_details: { reasoning_tokens: 69 },
  total_tokens: 206,
}
const REASONING = { id: 'rs_1', type: 'reasoning', status: 'completed', summary: [], encrypted_content: 'gAAAA-opaque' }

describe('the ChatGPT plan adapter: the request', () => {
  it('Is listed as a kind with its own sign-in, without a URL or a key', () => {
    const info = listAdapters().find((a) => a.kind === 'chatgpt')
    assert.deepEqual({ local: info?.local, account: info?.account, url: info?.baseUrlExample, options: info?.options.map((o) => o.key) }, { local: true, account: 'chatgpt', url: '', options: ['effort', 'replayReasoning'] })
  })

  it('Sends the whole conversation to the public Responses endpoint with the sign-in\'s token, store off and stream on, and none of the fields the route refuses', async (t) => {
    const s = setup(t)
    s.fake.replies.push(answer('done'))
    const history: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'Steve: look around' }, { type: 'image', image: { label: 'a map', mediaType: 'image/png', data: 'TUFQ' } }] },
      {
        role: 'assistant',
        content: [
          { type: 'opaque', provider: 'anthropic-messages', data: { type: 'thinking', thinking: 'x', signature: 'y' } },
          { type: 'text', text: 'On it.' },
          { type: 'tool_call', id: 'call_a', name: 'say', input: { message: 'ok' } },
          { type: 'tool_call', id: 'call_b', name: 'look', input: {}, invalid: { reason: 'bad json', raw: '{' } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', toolCallId: 'call_a', content: 'Said.' },
          { type: 'tool_result', toolCallId: 'call_b', content: 'no eyes', isError: true, images: [{ label: 'the view', mediaType: 'image/jpeg', data: 'VklFVw==' }] },
          { type: 'text', text: 'task t1 ended' },
        ],
      },
    ]
    const result = await s.client({ maxOutputTokens: 777, temperature: 0.3, extraBody: { text: { verbosity: 'low' }, store: true, stream: false }, extraHeaders: { 'x-extra': 'yes' }, options: { effort: 'low' } }).generate(
      request(history, { maxOutputTokens: 100, minOutputTokens: 5000, temperature: 0.9 }),
    )
    assert.equal(result.message.content[0]?.type === 'text' && result.message.content[0].text, 'done')

    const sent = s.fake.to(RESPONSES_URL)[0]
    assert.ok(sent)
    assert.deepEqual({ method: sent.method, auth: sent.headers.get('authorization'), accept: sent.headers.get('accept'), extra: sent.headers.get('x-extra') }, { method: 'POST', auth: 'Bearer access-1', accept: 'text/event-stream', extra: null })
    const body = sent.body
    assert.deepEqual(Object.keys(body).sort(), ['input', 'instructions', 'model', 'prompt_cache_key', 'reasoning', 'store', 'stream', 'text', 'tools'])
    assert.deepEqual({ model: body.model, instructions: body.instructions, store: body.store, stream: body.stream, reasoning: body.reasoning, text: body.text }, { model: 'gpt-test', instructions: 'You are a test bot.', store: false, stream: true, reasoning: { effort: 'low' }, text: { verbosity: 'low' } })
    assert.match(String(body.prompt_cache_key), /^aiplayer-[0-9a-f]{24}$/)
    assert.deepEqual(body.tools, [
      { type: 'function', name: 'say', description: 'Say something', parameters: TOOLS[0]?.inputSchema, strict: false },
      { type: 'function', name: 'look', description: 'Look around', parameters: { type: 'object', properties: {} }, strict: false },
    ])
    assert.deepEqual(body.input, [
      { role: 'user', content: [{ type: 'input_text', text: 'Steve: look around' }, { type: 'input_image', image_url: 'data:image/png;base64,TUFQ' }] },
      { role: 'assistant', content: 'On it.' },
      { type: 'function_call', call_id: 'call_a', name: 'say', arguments: '{"message":"ok"}' },
      { type: 'function_call', call_id: 'call_b', name: 'look', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'Said.' },
      { type: 'function_call_output', call_id: 'call_b', output: [{ type: 'input_text', text: 'ERROR: no eyes' }, { type: 'input_image', image_url: 'data:image/jpeg;base64,VklFVw==' }] },
      { role: 'user', content: [{ type: 'input_text', text: 'task t1 ended' }] },
    ])
  })

  it('Tools found by search: the tools are the same before and after a search, alone or in the namespace, no deferred definition is sent, and the search result goes as its text', (t) => {
    const s = setup(t)
    assert.equal(s.client().loadsFoundTools, false)
    const deferredTools: ToolSpec[] = [{ name: 'dig_blocks', description: 'Dig', inputSchema: { type: 'object', properties: {} } }]
    const searched: Message[] = [
      user('dig there'),
      { role: 'assistant', content: [{ type: 'tool_call', id: 'call_f', name: 'say', input: { message: 'looking' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 'call_f', content: 'Found 1 tool.\n\n## dig_blocks (terrain)', toolReferences: ['dig_blocks'] }] },
    ]
    for (const namespace of [undefined, { name: 'player', description: 'The tools.' }]) {
      const opts = { model: 'gpt-test', opaqueProvider: 'chatgpt', replayReasoning: true, namespace }
      const before = buildResponsesBody(request([user('dig there')], { deferredTools }), opts)
      const after = buildResponsesBody(request(searched, { deferredTools }), opts)
      assert.deepEqual(after.tools, before.tools)
      assert.equal(JSON.stringify(after.tools).includes('dig_blocks'), false)
      assert.deepEqual((after.input as unknown[]).at(-1), { type: 'function_call_output', call_id: 'call_f', output: 'Found 1 tool.\n\n## dig_blocks (terrain)' })
    }
  })

  it('Leaves out what is not set: no instructions without a system prompt, no tools, no effort, no cache key', async (t) => {
    const s = setup(t)
    s.fake.replies.push(answer('pong'))
    await s.client().generate({ system: '', messages: [user('ping')], tools: [] })
    assert.deepEqual(s.sent(), { model: 'gpt-test', input: [{ role: 'user', content: [{ type: 'input_text', text: 'ping' }] }], store: false, stream: true })
  })

  it('The connection test goes through the same route, with a small picture for a model that sees', async (t) => {
    const s = setup(t)
    s.fake.replies.push(answer('pong'))
    const records: UsageRecord[] = []
    const result = await testConnection(config({ vision: true }), { fetch: s.fake.fetch, chatgptAccount: s.account, onUsage: (r) => records.push(r) })
    assert.deepEqual({ ok: result.ok, model: result.model, reply: result.reply, picture: result.withPicture }, { ok: true, model: 'gpt-test', reply: 'pong', picture: true })
    const content = (s.sent().input as { content: { type: string }[] }[])[0]?.content.map((p) => p.type)
    assert.deepEqual(content, ['input_text', 'input_image'])
    assert.deepEqual(records.map((r) => ({ kind: r.kind, model: r.model, usage: r.usage })), [{ kind: 'chatgpt', model: 'gpt-test', usage: { inputTokens: 20, outputTokens: 4, cacheReadTokens: 8 } }])

    const signedOut = setup(t, null)
    const refusedResult = await testConnection(config(), { fetch: signedOut.fake.fetch, chatgptAccount: signedOut.account })
    assert.deepEqual({ ok: refusedResult.ok, kind: refusedResult.error?.kind }, { ok: false, kind: 'auth' })
    assert.match(refusedResult.error?.message ?? '', /not signed in to ChatGPT/)
    assert.equal(signedOut.calls(), 0)
  })
})

describe('the ChatGPT plan adapter: the reply, read from the stream', () => {
  it('A plain reply: the message item of the stream, the usage and the model of response.completed', async (t) => {
    const s = setup(t)
    const text = 'Blue.'
    s.fake.replies.push(
      sse(
        { type: 'response.created', response: { status: 'in_progress', output: [] } },
        { type: 'response.in_progress', response: { status: 'in_progress' } },
        { type: 'response.output_item.added', output_index: 0, item: { id: 'msg_1', type: 'message', status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', output_index: 0, part: { type: 'output_text', text: '' } },
        { type: 'response.output_text.delta', output_index: 0, delta: 'Bl' },
        { type: 'response.output_text.delta', output_index: 0, delta: 'ue.' },
        { type: 'response.output_text.done', output_index: 0, text },
        { type: 'response.content_part.done', output_index: 0, part: { type: 'output_text', text } },
        { type: 'response.output_item.done', output_index: 0, item: messageItem(text) },
        completed([messageItem(text)], { input_tokens: 12, output_tokens: 3, input_tokens_details: { cached_tokens: 0 } }, { model: 'gpt-test-2026-12-01' }),
      ),
    )
    const result = await s.client().generate(request([user('colour?')]))
    assert.deepEqual(result, { message: { role: 'assistant', content: [{ type: 'text', text }] }, stopReason: 'end', usage: { inputTokens: 12, outputTokens: 3, cacheReadTokens: 0 }, model: 'gpt-test-2026-12-01' })
  })

  it('A reply behind a reasoning item, with an EMPTY output in response.completed: read from the stream, and the reasoning and the phase go back in the next request', async (t) => {
    const s = setup(t)
    const text = 'jade'
    s.fake.replies.push(
      sse(
        { type: 'response.created', response: { status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { id: 'rs_1', type: 'reasoning', status: 'in_progress', summary: [] } },
        { type: 'response.output_item.done', output_index: 0, item: REASONING },
        { type: 'response.output_item.added', output_index: 1, item: { id: 'msg_1', type: 'message', status: 'in_progress', content: [] } },
        { type: 'response.output_text.delta', output_index: 1, delta: 'ja' },
        { type: 'response.output_text.done', output_index: 1, text },
        { type: 'response.output_item.done', output_index: 1, item: messageItem(text, { phase: 'final_answer' }) },
        { type: 'response.completed', response: { status: 'completed', error: null, incomplete_details: null, output: [], usage: PLAN_USAGE } },
      ),
      answer('and then'),
    )
    const client = s.client()
    const first = await client.generate(request([user('stone?')]))
    assert.deepEqual(first.message.content, [
      { type: 'opaque', provider: 'chatgpt', data: REASONING },
      { type: 'opaque', provider: 'chatgpt', data: { type: 'message_phase', phase: 'final_answer' } },
      { type: 'text', text },
    ])
    assert.deepEqual({ stop: first.stopReason, usage: first.usage, model: first.model }, { stop: 'end', usage: { inputTokens: 83, outputTokens: 123, cacheReadTokens: 0 }, model: 'gpt-test' })

    await client.generate(request([user('stone?'), first.message, user('more')]))
    assert.deepEqual((s.sent(1).input as unknown[]).slice(1, 3), [REASONING, { role: 'assistant', content: text, phase: 'final_answer' }])

    // With the option off the reasoning stays out and the rest goes as before
    s.fake.replies.push(answer('ok'))
    await s.client({ options: { replayReasoning: false } }).generate(request([user('stone?'), first.message, user('more')]))
    assert.deepEqual((s.sent(2).input as unknown[])[1], { role: 'assistant', content: text, phase: 'final_answer' })
  })

  it('A reasoning item without its encrypted content cannot be given back and is not kept', async (t) => {
    const s = setup(t)
    s.fake.replies.push(sse({ type: 'response.output_item.done', output_index: 0, item: { id: 'rs_1', type: 'reasoning', status: 'completed', summary: [] } }, { type: 'response.output_item.done', output_index: 1, item: messageItem('hi') }, completed([])))
    assert.deepEqual((await s.client().generate(request([user('hello')]))).message.content, [{ type: 'text', text: 'hi' }])
  })

  it('A message the stream never finished as an item is taken from output_text.done', async (t) => {
    const s = setup(t)
    s.fake.replies.push(sse({ type: 'response.output_text.delta', output_index: 1, delta: 'te' }, { type: 'response.output_text.done', output_index: 1, text: 'text' }, completed([], PLAN_USAGE)))
    assert.deepEqual((await s.client().generate(request([user('hello')]))).message.content, [{ type: 'text', text: 'text' }])
  })

  it('Tool calls are read from the stream in output order, and the usage from the attribution when the totals are absent', async (t) => {
    const s = setup(t)
    s.fake.replies.push(
      sse(
        { type: 'response.output_item.done', output_index: 2, item: { id: 'fc_2', type: 'function_call', call_id: 'call_2', name: 'look', arguments: '{bad' } },
        { type: 'response.output_item.added', output_index: 1, item: { id: 'fc_1', type: 'function_call', call_id: 'call_1', name: 'say', arguments: '' } },
        { type: 'response.function_call_arguments.delta', output_index: 1, delta: '{"message":' },
        { type: 'response.function_call_arguments.done', output_index: 1, arguments: '{"message":"hi"}' },
        { type: 'response.output_item.done', output_index: 0, item: messageItem('Let me look.') },
        { type: 'response.output_item.done', output_index: 3, item: { id: 'fc_3', type: 'function_call', call_id: 'call_3', name: 'look', arguments: '' } },
        { type: 'response.completed', response: { status: 'completed', output: [], usage: { attribution: { items: { fc_1: { input_tokens: 40, output_tokens: 9, cached_tokens: 5 }, rs_1: { input_tokens: 1, output_tokens: 20, cached_tokens: 0 } } } } } },
      ),
    )
    const result = await s.client().generate(request([user('hello')]))
    assert.equal(result.stopReason, 'tool_use')
    assert.deepEqual(result.usage, { inputTokens: 41, outputTokens: 29, cacheReadTokens: 5 })
    const [said, first, second, third] = result.message.content
    assert.deepEqual(said, { type: 'text', text: 'Let me look.' })
    assert.deepEqual(first, { type: 'tool_call', id: 'call_1', name: 'say', input: { message: 'hi' } })
    assert.ok(second?.type === 'tool_call' && second.invalid)
    assert.deepEqual({ id: second.id, name: second.name, input: second.input, raw: second.invalid.raw }, { id: 'call_2', name: 'look', input: {}, raw: '{bad' })
    assert.deepEqual(third, { type: 'tool_call', id: 'call_3', name: 'look', input: {} })
  })

  it('A stream that carried no items falls back to the output of response.completed', async (t) => {
    const s = setup(t)
    s.fake.replies.push(sse({ type: 'response.created', response: {} }, completed([messageItem('from completed')])))
    assert.deepEqual((await s.client().generate(request([user('hello')]))).message.content, [{ type: 'text', text: 'from completed' }])
  })

  it('Events are read across chunk boundaries, with CRLF and data on several lines', async (t) => {
    const s = setup(t)
    const item = JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: messageItem('split') }, null, 1).split('\n')
    const raw = `: comment\r\nevent: x\r\n${item.map((line) => `data: ${line}`).join('\r\n')}\r\n\r\ndata: not json\r\n\r\ndata: ${JSON.stringify(completed([]))}`
    const bytes = new TextEncoder().encode(raw)
    s.fake.replies.push(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              // Seven bytes at a time: every line and every multi-byte boundary is cut somewhere
              for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7))
              controller.close()
            },
          }),
          { status: 200 },
        ),
    )
    assert.deepEqual((await s.client().generate(request([user('hello')]))).message.content, [{ type: 'text', text: 'split' }])
  })

  it('A reply cut at the output limit is given as far as it got; what the model declines is its text', async (t) => {
    const s = setup(t)
    s.fake.replies.push(
      sse({ type: 'response.output_text.done', output_index: 0, text: 'Once upon a' }, { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output: [], usage: { input_tokens: 5, output_tokens: 9 } } }),
      sse({ type: 'response.output_item.done', output_index: 0, item: { type: 'message', content: [{ type: 'refusal', refusal: 'I cannot help with that.' }] } }, completed([])),
    )
    const cut = await s.client().generate(request([user('story')]))
    assert.deepEqual({ content: cut.message.content, stop: cut.stopReason, usage: cut.usage }, { content: [{ type: 'text', text: 'Once upon a' }], stop: 'max_tokens', usage: { inputTokens: 5, outputTokens: 9 } })
    assert.deepEqual((await s.client().generate(request([user('x')]))).message.content, [{ type: 'text', text: 'I cannot help with that.' }])
  })

  it('Success is response.completed only: a stream that ends without it is a failure worth another try', async (t) => {
    const s = setup(t)
    s.fake.replies.push(sse({ type: 'response.output_item.done', output_index: 0, item: messageItem('half') }))
    const error = await failure(s.client().generate(request([user('hello')])))
    assert.deepEqual({ kind: error.kind, retryable: error.retryable }, { kind: 'network', retryable: true })
    assert.match(error.message, /without response\.completed/)
  })
})

describe('the ChatGPT plan adapter: errors and recovery', () => {
  it('Each documented code becomes the error the brain acts on, with OpenAI\'s code and parameter in the message', async (t) => {
    const cases: [Response, { kind: string; retryable: boolean; status?: number }, RegExp][] = [
      [apiError(429, 'subscription_sharing_usage_limit_exceeded', 'cap reached'), { kind: 'rate_limit', retryable: false, status: 429 }, /usage_limit_exceeded: cap reached.*chatgpt\.com\/settings\/usage/],
      [apiError(403, 'subscription_sharing_user_not_eligible', 'not for this workspace'), { kind: 'auth', retryable: false, status: 403 }, /user_not_eligible/],
      [apiError(503, 'subscription_sharing_usage_unavailable', 'later'), { kind: 'overloaded', retryable: true, status: 503 }, /usage_unavailable: later/],
      [apiError(503, 'subscription_sharing_user_unavailable', 'later'), { kind: 'overloaded', retryable: true, status: 503 }, /user_unavailable/],
      [apiError(400, 'subscription_sharing_unsupported_capability', 'not on this route', 'temperature'), { kind: 'bad_request', retryable: false, status: 400 }, /unsupported_capability: not on this route \(param temperature\)/],
      [apiError(403, 'subscription_sharing_route_not_supported', 'wrong route'), { kind: 'bad_request', retryable: false, status: 403 }, /route_not_supported/],
      [apiError(403, 'chatpass_v2_scope_not_authorized', 'no scope'), { kind: 'auth', retryable: false, status: 403 }, /scope_not_authorized/],
      [apiError(403, 'chatpass_v2_invalid_authorization_context', 'no context'), { kind: 'auth', retryable: false, status: 403 }, /invalid_authorization_context/],
      [apiError(400, 'context_length_exceeded', 'Your input exceeds the context window of this model'), { kind: 'context_length', retryable: false, status: 400 }, /context window/],
      [apiError(400, 'unsupported_value', "Unsupported value: 'minimal' is not supported with the 'gpt-test' model. Supported values are: 'low', 'medium'.", 'reasoning.effort'), { kind: 'bad_request', retryable: false, status: 400 }, /Supported values are: 'low', 'medium'\. \(param reasoning\.effort\)/],
      [apiError(429, 'rate_limit_exceeded', 'slow down', undefined, { 'retry-after': '7' }), { kind: 'rate_limit', retryable: true, status: 429 }, /slow down/],
      [apiError(500, 'server_error', 'oops'), { kind: 'server', retryable: true, status: 500 }, /oops/],
      // Admission before the request starts answers with a bare detail: text to show, never a code
      [jsonResponse(403, { detail: 'region not served' }), { kind: 'auth', retryable: false, status: 403 }, /^region not served$/],
      [jsonResponse(503, { detail: 'direct routing unavailable' }), { kind: 'overloaded', retryable: true, status: 503 }, /^direct routing unavailable$/],
      // After the stream opened
      [sse({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'cap reached' } } }), { kind: 'rate_limit', retryable: false }, /cap reached/],
      [sse({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_unavailable', message: 'later' } } }), { kind: 'overloaded', retryable: true }, /later/],
      [sse({ type: 'response.failed', response: { error: { code: 'context_length_exceeded', message: 'too long' } } }), { kind: 'context_length', retryable: false }, /too long/],
      [sse({ type: 'response.failed', response: { error: { code: 'server_error', message: 'boom' } } }), { kind: 'server', retryable: true }, /boom/],
      [sse({ type: 'error', code: 'rate_limit_exceeded', message: 'busy' }), { kind: 'rate_limit', retryable: true }, /busy/],
      [sse({ type: 'error', error: { code: 'invalid_prompt', message: 'no' } }), { kind: 'bad_request', retryable: false }, /invalid_prompt: no/],
    ]
    for (const [reply, expected, message] of cases) {
      const s = setup(t)
      s.fake.replies.push(reply)
      const error = await failure(s.client().generate(request([user('hello')])))
      assert.deepEqual({ kind: error.kind, retryable: error.retryable, ...(error.status !== undefined ? { status: error.status } : {}) }, expected, error.message)
      assert.match(error.message, message)
      assert.equal(s.calls(), 1, error.message)
      // None of them is a reason to forget the account
      assert.equal(s.account.status().signedIn, true)
    }
    const s = setup(t)
    s.fake.replies.push(apiError(429, 'rate_limit_exceeded', 'slow down', undefined, { 'retry-after': '7' }))
    assert.equal((await failure(s.client().generate(request([user('hello')])))).retryAfterMs, 7000)
  })

  it('The usage limit is remembered for the panel until a request succeeds, is not asked again by the retries, and pauses requests for a few minutes; an outage is retried', async (t) => {
    let now = Date.now()
    const s = setup(t, credentials(), () => now)
    const waits: number[] = []
    const client = createClient(config(), { fetch: s.fake.fetch, chatgptAccount: s.account, retry: { sleep: async (ms) => void waits.push(ms), random: () => 0 } })
    s.fake.replies.push(apiError(429, 'subscription_sharing_usage_limit_exceeded', 'cap reached'))
    await failure(client.generate(request([user('hello')])))
    assert.equal(s.calls(), 1)
    assert.deepEqual({ code: s.account.status().limit?.code, message: s.account.status().limit?.message.includes('cap reached') }, { code: 'subscription_sharing_usage_limit_exceeded', message: true })
    // OpenAI's recovery is to pause: the next turn's request is not sent at all
    const paused = await failure(client.generate(request([user('hello')])))
    assert.deepEqual({ kind: paused.kind, retryable: paused.retryable, calls: s.calls() }, { kind: 'rate_limit', retryable: false, calls: 1 })
    assert.match(paused.message, /cap reached.*Requests are paused until \d\d:\d\d UTC/)
    now += LIMIT_PAUSE_MS + 1000

    s.fake.replies.push(apiError(503, 'subscription_sharing_usage_unavailable', 'later'), jsonResponse(503, { detail: 'direct routing unavailable' }), answer('back'))
    const result = await client.generate(request([user('hello')]))
    assert.equal(result.message.content[0]?.type === 'text' && result.message.content[0].text, 'back')
    assert.deepEqual({ calls: s.calls(), waits }, { calls: 4, waits: [1000, 2000] })
    assert.equal(s.account.status().limit, null)
  })

  it('Signed out, nothing is sent', async (t) => {
    const s = setup(t, null)
    const error = await failure(s.client().generate(request([user('hello')])))
    assert.deepEqual({ kind: error.kind, retryable: error.retryable }, { kind: 'auth', retryable: false })
    assert.match(error.message, /not signed in to ChatGPT: open the panel's Settings → Models/)
    assert.equal(s.fake.requests.length, 0)
  })

  it('A refused token is refreshed once and the request repeated with the new one; a second refusal is an auth error', async (t) => {
    const s = setup(t)
    const rotated = jsonResponse(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 })
    s.fake.tokens.push(rotated)
    s.fake.replies.push(jsonResponse(401, { detail: 'token not accepted' }), answer('after refresh'))
    const result = await s.client().generate(request([user('hello')]))
    assert.equal(result.message.content[0]?.type === 'text' && result.message.content[0].text, 'after refresh')
    assert.deepEqual(s.fake.to(RESPONSES_URL).map((r) => r.headers.get('authorization')), ['Bearer access-1', 'Bearer access-2'])
    assert.equal(s.fake.to(TOKEN_URL).length, 1)

    s.fake.tokens.push(jsonResponse(200, { access_token: 'access-3', refresh_token: 'refresh-3', expires_in: 3600 }))
    s.fake.replies.push(apiError(401, 'subscription_sharing_invalid_user', 'no subscriber'), apiError(401, 'subscription_sharing_invalid_user', 'no subscriber'))
    const error = await failure(s.client().generate(request([user('hello')])))
    assert.deepEqual({ kind: error.kind, status: error.status, calls: s.calls() }, { kind: 'auth', status: 401, calls: 4 })
    // The account stays: OpenAI's page says to sign in again only after a confirmed revocation or a terminal refresh error
    assert.equal(s.account.status().signedIn, true)
  })

  it('When the refresh itself says the session is over, the account is signed out and the error says to sign in again', async (t) => {
    const s = setup(t)
    s.fake.tokens.push(jsonResponse(400, { error: 'refresh_token_reused' }))
    s.fake.replies.push(jsonResponse(401, { detail: 'token not accepted' }))
    const error = await failure(s.client().generate(request([user('hello')])))
    assert.equal(error.kind, 'auth')
    assert.match(error.message, /sign-in has ended \(refresh_token_reused\).*sign in with ChatGPT again/)
    assert.equal(s.account.status().signedIn, false)

    const offline = setup(t, credentials({ saved_at: new Date(Date.now() - 2 * 3600_000).toISOString() }))
    offline.fake.down = true
    const unreachable = await failure(offline.client().generate(request([user('hello')])))
    assert.deepEqual({ kind: unreachable.kind, retryable: unreachable.retryable, signedIn: offline.account.status().signedIn }, { kind: 'network', retryable: true, signedIn: true })
  })

  it('Two requests refused at the same moment for the same reason both go on in the form the route takes', async (t) => {
    const s = setup(t)
    const client = s.client()
    const refusal = () => apiError(400, 'subscription_sharing_unsupported_capability', 'unsupported tool', 'tools')
    s.fake.replies.push(refusal, refusal, answer('one'), answer('two'))
    const results = await Promise.all([client.generate(request([user('a')])), client.generate(request([user('b')]))])
    assert.deepEqual(results.map((r) => r.stopReason), ['end', 'end'])
    assert.deepEqual([0, 1, 2, 3].map((n) => (s.sent(n).tools as { type: string }[])[0]?.type), ['function', 'function', 'namespace', 'namespace'])
  })

  it('A token endpoint in trouble is worth another try and says nothing against the sign-in; a token that still works is used meanwhile', async (t) => {
    const expired = setup(t, credentials({ saved_at: new Date(Date.now() - 2 * 3600_000).toISOString() }))
    expired.fake.tokens.push(jsonResponse(503, { error: 'temporarily_unavailable' }), jsonResponse(429, { error: 'slow_down' }))
    const down = await failure(expired.client().generate(request([user('hello')])))
    assert.deepEqual({ kind: down.kind, retryable: down.retryable }, { kind: 'server', retryable: true })
    const throttled = await failure(expired.client().generate(request([user('hello')])))
    assert.deepEqual({ kind: throttled.kind, retryable: throttled.retryable, signedIn: expired.account.status().signedIn, calls: expired.calls() }, { kind: 'rate_limit', retryable: true, signedIn: true, calls: 0 })

    // One minute left: inside the refresh margin, but the token is good until it expires
    const soon = setup(t, credentials({ saved_at: new Date(Date.now() - 59 * 60_000).toISOString() }))
    soon.fake.tokens.push(jsonResponse(503, { error: 'temporarily_unavailable' }))
    soon.fake.replies.push(answer('still fine'))
    await soon.client().generate(request([user('hello')]))
    assert.equal(soon.fake.to(RESPONSES_URL)[0]?.headers.get('authorization'), 'Bearer access-1')
  })

  it('Top-level function tools the route refuses go in one namespace from then on, and earlier calls are replayed in it', async (t) => {
    const s = setup(t)
    const client = s.client()
    s.fake.replies.push(apiError(400, 'subscription_sharing_unsupported_capability', 'unsupported tool', 'tools[0]'), answer('ok'), answer('again'))
    const history: Message[] = [user('hello'), { role: 'assistant', content: [{ type: 'tool_call', id: 'call_a', name: 'look', input: {} }] }, { role: 'user', content: [{ type: 'tool_result', toolCallId: 'call_a', content: 'grass' }] }]
    await client.generate(request(history))
    await client.generate(request(history))
    assert.equal(s.calls(), 3)
    assert.equal((s.sent(0).tools as { type: string }[])[0]?.type, 'function')
    for (const n of [1, 2]) {
      const tools = s.sent(n).tools as { type: string; name: string; description: string; tools: { name: string; strict: boolean }[] }[]
      assert.deepEqual({ count: tools.length, type: tools[0]?.type, name: tools[0]?.name, inner: tools[0]?.tools.map((x) => x.name) }, { count: 1, type: 'namespace', name: 'player', inner: ['say', 'look'] })
      assert.deepEqual((s.sent(n).input as unknown[])[1], { type: 'function_call', call_id: 'call_a', name: 'look', namespace: 'player', arguments: '{}' })
    }
    // Another refused capability is not this: it fails with its parameter named
    s.fake.replies.push(apiError(400, 'subscription_sharing_unsupported_capability', 'unsupported', 'input[2].content'))
    assert.match((await failure(client.generate(request(history)))).message, /param input\[2\]\.content/)
    assert.equal(s.calls(), 4)
  })

  it('A refused cache key is left out from then on, and reasoning the API refuses is left out of that request', async (t) => {
    const s = setup(t)
    const client = s.client()
    s.fake.replies.push(apiError(400, 'unknown_parameter', "Unknown parameter: 'prompt_cache_key'.", 'prompt_cache_key'), answer('ok'), answer('again'))
    await client.generate(request([user('hello')]))
    await client.generate(request([user('hello')]))
    assert.deepEqual([0, 1, 2].map((n) => 'prompt_cache_key' in s.sent(n)), [true, false, false])

    const history: Message[] = [user('a'), { role: 'assistant', content: [{ type: 'opaque', provider: 'chatgpt', data: REASONING }, { type: 'text', text: 'b' }] }, user('c')]
    s.fake.replies.push(apiError(400, 'invalid_encrypted_content', 'The encrypted content for item rs_1 could not be verified.'), answer('ok'))
    await client.generate(request(history))
    const types = (n: number) => (s.sent(n).input as { type?: string; role?: string }[]).map((i) => i.type ?? i.role)
    assert.deepEqual([types(3), types(4)], [['user', 'reasoning', 'assistant', 'user'], ['user', 'assistant', 'user']])
  })

  it('A call can be given up while the reply streams, and a reply that takes too long is a timeout', async (t) => {
    const s = setup(t)
    /** Answers with the start of a stream that never ends, until the request is aborted. */
    const hanging: typeof fetch = async (_input, init) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"response.created"}\n\n'))
            init?.signal?.addEventListener('abort', () => controller.error(init.signal?.reason))
          },
        }),
        { status: 200 },
      )
    const client = createClient(config({ timeoutMs: 60 }), { retry: false, fetch: hanging, chatgptAccount: s.account })
    const stop = new AbortController()
    setTimeout(() => stop.abort(), 20)
    assert.equal((await failure(client.generate(request([user('hello')], { signal: stop.signal })))).kind, 'aborted')
    const late = await failure(client.generate(request([user('hello')])))
    assert.deepEqual({ kind: late.kind, retryable: late.retryable }, { kind: 'timeout', retryable: true })
  })
})

describe("the ChatGPT plan adapter: the account's models", () => {
  it('Lists the models the account shows in a picker, with their display names', async (t) => {
    const s = setup(t)
    const listed = await listRemoteModels(config({ model: '' }), { fetch: s.fake.fetch, chatgptAccount: s.account })
    assert.deepEqual(listed, { ok: true, models: [{ id: 'gpt-a', label: 'GPT A' }, { id: 'gpt-b' }] })
    assert.equal(s.fake.to(MODELS_URL)[0]?.headers.get('authorization'), 'Bearer access-1')

    // The shape of the ordinary API works too
    s.fake.models = () => jsonResponse(200, { object: 'list', data: [{ id: 'gpt-z', object: 'model' }] })
    assert.deepEqual((await listRemoteModels(config(), { fetch: s.fake.fetch, chatgptAccount: s.account })).models, [{ id: 'gpt-z' }])
  })

  it('Refreshes a refused token once, and says why when it cannot list', async (t) => {
    const s = setup(t)
    let asked = 0
    s.fake.models = () => (asked++ === 0 ? jsonResponse(401, { detail: 'token not accepted' }) : jsonResponse(200, { models: [{ slug: 'gpt-a' }] }))
    s.fake.tokens.push(jsonResponse(200, { access_token: 'access-2', refresh_token: 'refresh-2', expires_in: 3600 }))
    assert.deepEqual((await listRemoteModels(config(), { fetch: s.fake.fetch, chatgptAccount: s.account })).models, [{ id: 'gpt-a' }])
    assert.deepEqual(s.fake.to(MODELS_URL).map((r) => r.headers.get('authorization')), ['Bearer access-1', 'Bearer access-2'])

    const signedOut = setup(t, null)
    const refusedResult = await listRemoteModels(config(), { fetch: signedOut.fake.fetch, chatgptAccount: signedOut.account })
    assert.deepEqual({ ok: refusedResult.ok, kind: refusedResult.error?.kind }, { ok: false, kind: 'auth' })
    assert.match(refusedResult.error?.message ?? '', /not signed in to ChatGPT/)
  })
})
