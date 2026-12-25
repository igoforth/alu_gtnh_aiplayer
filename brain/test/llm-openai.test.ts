import assert from 'node:assert/strict'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'
import { LlmError, createClient } from '../src/llm/index.ts'
import { buildOpenAiBody } from '../src/llm/openai-chat.ts'
import type { GenerateRequest, Message, ToolSpec } from '../src/llm/index.ts'
import { freePort, openaiConfig, user } from './helpers.ts'
import { MockLlm } from './mock-llm.ts'

const TOOLS: ToolSpec[] = [
  { name: 'say', description: 'Say something', inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } },
  { name: 'go_to', description: 'Walk', inputSchema: { type: 'object', properties: { x: { type: 'integer' } } } },
]

function request(messages: Message[], extra: Partial<GenerateRequest> = {}): GenerateRequest {
  return { system: 'You are a test bot.', messages, tools: TOOLS, ...extra }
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

describe('the OpenAI-compatible adapter', () => {
  const llm = new MockLlm()
  beforeAll(async () => {
    await llm.start()
  })
  afterAll(() => llm.stop())
  beforeEach(() => {
    llm.requests.length = 0
  })

  const client = (extra = {}) => createClient(openaiConfig(llm.openaiBaseUrl, extra), { retry: false })

  it('Translates the system prompt, tool definitions, earlier tool calls and results into a chat completions request', async () => {
    llm.enqueue({ text: 'done' })
    const history: Message[] = [
      user('Steve: flatten here'),
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'On it.' },
          { type: 'tool_call', id: 'call_a', name: 'say', input: { message: 'ok' } },
          { type: 'tool_call', id: 'call_b', name: 'go_to', input: { x: 5 } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', toolCallId: 'call_a', content: 'Said.' },
          { type: 'tool_result', toolCallId: 'call_b', content: 'no path', isError: true },
          { type: 'text', text: 'task t1 failed' },
        ],
      },
    ]
    await client({ maxOutputTokens: 777, temperature: 0.3, extraBody: { top_p: 0.9 }, extraHeaders: { 'x-extra': 'yes' } }).generate(
      request(history),
    )

    const sent = llm.requests[0]!
    assert.equal(sent.path, '/v1/chat/completions')
    assert.equal(sent.headers.authorization, 'Bearer sk-test-openai-1234')
    assert.equal(sent.headers['x-extra'], 'yes')
    assert.equal(sent.body.model, 'gpt-mock')
    assert.equal(sent.body.max_tokens, 777)
    assert.equal(sent.body.temperature, 0.3)
    assert.equal(sent.body.top_p, 0.9)
    // Some upstreams accept only auto and answer 400 to the whole request for any other value: by default the field
    // isn't set
    assert.equal(sent.body.tool_choice, undefined)
    assert.deepEqual(sent.body.tools[0], {
      type: 'function',
      function: { name: 'say', description: 'Say something', parameters: TOOLS[0]!.inputSchema },
    })
    assert.deepEqual(sent.body.messages, [
      { role: 'system', content: 'You are a test bot.' },
      { role: 'user', content: 'Steve: flatten here' },
      {
        role: 'assistant',
        content: 'On it.',
        tool_calls: [
          { id: 'call_a', type: 'function', function: { name: 'say', arguments: '{"message":"ok"}' } },
          { id: 'call_b', type: 'function', function: { name: 'go_to', arguments: '{"x":5}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_a', content: 'Said.' },
      { role: 'tool', tool_call_id: 'call_b', content: 'ERROR: no path' },
      { role: 'user', content: 'task t1 failed' },
    ])
  })

  it('Tools found by search: the tools array is the same before and after a search (the cached prefix starts with it), no deferred definition is sent, and the search result goes as its text', () => {
    const deferredTools: ToolSpec[] = [{ name: 'dig_blocks', description: 'Dig', inputSchema: { type: 'object', properties: {} } }]
    const config = openaiConfig('http://127.0.0.1:1/v1')
    const searched: Message[] = [
      user('dig there'),
      { role: 'assistant', content: [{ type: 'tool_call', id: 'call_f', name: 'say', input: { message: 'looking' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 'call_f', content: 'Found 1 tool.\n\n## dig_blocks (terrain)', toolReferences: ['dig_blocks'] }] },
    ]
    assert.equal(createClient(config, { retry: false }).loadsFoundTools, false)
    const before = buildOpenAiBody(config, request([user('dig there')], { deferredTools }))
    const after = buildOpenAiBody(config, request(searched, { deferredTools }))
    assert.deepEqual(after.tools, before.tools)
    assert.deepEqual((after.tools as { function: { name: string } }[]).map((tool) => tool.function.name), ['say', 'go_to'])
    assert.deepEqual((after.messages as unknown[]).slice(0, 2), before.messages)
    assert.deepEqual((after.messages as unknown[]).at(-1), { role: 'tool', tool_call_id: 'call_f', content: 'Found 1 tool.\n\n## dig_blocks (terrain)' })
  })

  it('This call asks for "at least this much output" (the calls that write handoff notes): used when the configured limit is smaller or missing, while a larger configured one stays', async () => {
    llm.enqueue({ text: 'a' }, { text: 'b' }, { text: 'c' })
    await client({ maxOutputTokens: 777 }).generate(request([user('hi')], { minOutputTokens: 30_000 }))
    await client({}).generate(request([user('hi')], { minOutputTokens: 30_000 }))
    await client({ maxOutputTokens: 128_000 }).generate(request([user('hi')], { minOutputTokens: 30_000 }))
    assert.deepEqual(llm.requests.map((r) => r.body.max_tokens), [30_000, 30_000, 128_000])
  })

  it('The switches maxTokensField and systemRole change the field name of the output limit and the role of the system prompt', async () => {
    llm.enqueue({ text: 'ok' })
    await client({ maxOutputTokens: 500, options: { maxTokensField: 'max_completion_tokens', systemRole: 'developer' } }).generate(
      request([user('hi')]),
    )
    const body = llm.requests[0]!.body
    assert.equal(body.max_completion_tokens, 500)
    assert.equal(body.max_tokens, undefined)
    assert.equal(body.messages[0].role, 'developer')
  })

  it('Parses text, several tool calls, the reason for ending and the usage', async () => {
    llm.enqueue({
      text: 'Starting.',
      toolCalls: [
        { id: 'c1', name: 'say', input: { message: 'OK' } },
        { id: 'c2', name: 'go_to', input: { x: 1 } },
      ],
      usage: { input: 1200, output: 34, cacheRead: 1000 },
    })
    const result = await client().generate(request([user('hi')]))
    assert.deepEqual(result.message.content, [
      { type: 'text', text: 'Starting.' },
      { type: 'tool_call', id: 'c1', name: 'say', input: { message: 'OK' } },
      { type: 'tool_call', id: 'c2', name: 'go_to', input: { x: 1 } },
    ])
    assert.equal(result.stopReason, 'tool_use')
    assert.deepEqual(result.usage, { inputTokens: 1200, outputTokens: 34, cacheReadTokens: 1000 })
    assert.equal(result.model, 'gpt-mock')
  })

  it('Without tool calls the reason for ending is end; when cut off by length it is max_tokens', async () => {
    llm.enqueue({ text: 'bye' }, { text: 'cut o', stop: 'length' })
    assert.equal((await client().generate(request([user('a')]))).stopReason, 'end')
    assert.equal((await client().generate(request([user('b')]))).stopReason, 'max_tokens')
  })

  it("Tool arguments that aren't valid JSON don't throw; the call is marked instead", async () => {
    llm.enqueue({ toolCalls: [{ id: 'bad1', name: 'say', rawArguments: '{"message": "oops' }] })
    const result = await client().generate(request([user('hi')]))
    const call = result.message.content.find((p) => p.type === 'tool_call')
    assert.ok(call && call.type === 'tool_call')
    assert.equal(call.name, 'say')
    assert.equal(call.invalid?.raw, '{"message": "oops')
    assert.equal(result.stopReason, 'tool_use')
  })

  it('reasoning_content is stored as an OpaquePart and not sent back by default, only with replayReasoning on', async () => {
    llm.enqueue({ text: 'answer', thinking: { thinking: 'let me think', signature: '' } })
    const first = await client().generate(request([user('q')]))
    assert.deepEqual(first.message.content[0], {
      type: 'opaque',
      provider: 'openai-chat',
      data: { reasoning_content: 'let me think' },
    })

    const history: Message[] = [user('q'), first.message, user('again')]
    llm.enqueue({ text: 'x' }, { text: 'y' })
    await client().generate(request(history))
    await client({ options: { replayReasoning: true } }).generate(request(history))
    const withoutReplay = llm.requests[1]!.body.messages.find((m: { role: string }) => m.role === 'assistant')
    const withReplay = llm.requests[2]!.body.messages.find((m: { role: string }) => m.role === 'assistant')
    assert.equal(withoutReplay.reasoning_content, undefined)
    assert.equal(withReplay.reasoning_content, 'let me think')
    assert.equal(withReplay.content, 'answer')
  })

  it("An OpaquePart made by another adapter isn't sent to the OpenAI API", async () => {
    llm.enqueue({ text: 'ok' })
    await client({ options: { replayReasoning: true } }).generate(
      request([
        user('q'),
        {
          role: 'assistant',
          content: [
            { type: 'opaque', provider: 'anthropic-messages', data: { type: 'thinking', thinking: 'secret', signature: 'sig' } },
            { type: 'text', text: 'a' },
          ],
        },
        user('next'),
      ]),
    )
    assert.equal(JSON.stringify(llm.requests[0]!.body).includes('secret'), false)
  })

  describe('classes of errors', () => {
    it("401 is auth and can't be retried", async () => {
      llm.enqueue({ status: 401, errorMessage: 'Incorrect API key', errorType: 'invalid_api_key' })
      const e = await failure(client().generate(request([user('hi')])))
      assert.equal(e.kind, 'auth')
      assert.equal(e.status, 401)
      assert.equal(e.retryable, false)
      assert.match(e.message, /Incorrect API key/)
    })

    it('429 is rate_limit, can be retried and carries Retry-After', async () => {
      llm.enqueue({ status: 429, errorMessage: 'slow down', headers: { 'retry-after': '7' } })
      const e = await failure(client().generate(request([user('hi')])))
      assert.equal(e.kind, 'rate_limit')
      assert.equal(e.retryable, true)
      assert.equal(e.retryAfterMs, 7000)
    })

    it("429 because the balance is used up can't be retried", async () => {
      llm.enqueue({ status: 429, errorType: 'insufficient_quota', errorMessage: 'You exceeded your current quota' })
      const e = await failure(client().generate(request([user('hi')])))
      assert.equal(e.kind, 'rate_limit')
      assert.equal(e.retryable, false)
    })

    it('400 saying the context is too long is context_length; an ordinary 400 is bad_request', async () => {
      llm.enqueue(
        { status: 400, errorType: 'context_length_exceeded', errorMessage: "This model's maximum context length is 8192 tokens" },
        { status: 400, errorMessage: 'unknown parameter: foo' },
      )
      assert.equal((await failure(client().generate(request([user('a')])))).kind, 'context_length')
      const e = await failure(client().generate(request([user('b')])))
      assert.equal(e.kind, 'bad_request')
      assert.equal(e.retryable, false)
    })

    it('500 is server and 503 is overloaded, both can be retried', async () => {
      llm.enqueue({ status: 500, errorMessage: 'boom' }, { status: 503, errorMessage: 'busy' })
      const a = await failure(client().generate(request([user('a')])))
      const b = await failure(client().generate(request([user('b')])))
      assert.deepEqual([a.kind, a.retryable], ['server', true])
      assert.deepEqual([b.kind, b.retryable], ['overloaded', true])
    })

    it('Failing to connect is network and can be retried', async () => {
      const port = await freePort()
      const c = createClient(openaiConfig(`http://127.0.0.1:${port}/v1`), { retry: false })
      const e = await failure(c.generate(request([user('hi')])))
      assert.equal(e.kind, 'network')
      assert.equal(e.retryable, true)
    })

    it('No answer within timeoutMs is timeout', async () => {
      llm.enqueue({ hang: true })
      const e = await failure(client({ timeoutMs: 80 }).generate(request([user('hi')])))
      assert.equal(e.kind, 'timeout')
      assert.equal(e.retryable, true)
    })

    it("Interrupted by an AbortSignal is aborted and can't be retried", async () => {
      llm.enqueue({ hang: true })
      const ctl = new AbortController()
      setTimeout(() => ctl.abort(), 30)
      const e = await failure(client().generate(request([user('hi')], { signal: ctl.signal })))
      assert.equal(e.kind, 'aborted')
      assert.equal(e.retryable, false)
    })

    it("A 200 that isn't JSON is a server error instead of a crash", async () => {
      llm.enqueue({ rawBody: '<html>gateway</html>' })
      const e = await failure(client().generate(request([user('hi')])))
      assert.equal(e.kind, 'server')
    })

    it("A key with characters that can't go into a request header is bad_request, instead of being retried as a network failure", async () => {
      const c = createClient(openaiConfig(llm.openaiBaseUrl, { apiKey: '密钥\n换行' }), { retry: false })
      const e = await failure(c.generate(request([user('hi')])))
      assert.equal(e.kind, 'bad_request')
      assert.equal(e.retryable, false)
      assert.equal(llm.requests.length, 0)
    })
  })
})
