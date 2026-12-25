import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { createClient } from '../src/llm/index.ts'
import { buildOpenAiBody } from '../src/llm/openai-chat.ts'
import type { Message, ToolSpec } from '../src/llm/index.ts'
import { assistant, freePort, has, openaiConfig, thinking, toolCall, toolResult, user } from './helpers.ts'
import type { MockReply } from './mock-llm.ts'
import { SAY, fails, mockLlm, request } from './llm-harness.ts'

describe('the OpenAI-compatible adapter', () => {
  const llm = mockLlm()

  const client = (extra = {}) => createClient(openaiConfig(llm.openaiBaseUrl, extra), { retry: false })

  it('Translates the system prompt, tool definitions, earlier tool calls and results into a chat completions request', async () => {
    llm.enqueue({ text: 'done' })
    const history: Message[] = [
      user('Steve: flatten here'),
      assistant('On it.', toolCall('call_a', 'say', { message: 'ok' }), toolCall('call_b', 'go_to', { x: 5 })),
      user(toolResult('call_a', 'Said.'), toolResult('call_b', 'no path', { isError: true }), 'task t1 failed'),
    ]
    await client({ maxOutputTokens: 777, temperature: 0.3, extraBody: { top_p: 0.9 }, extraHeaders: { 'x-extra': 'yes' } }).generate(
      request(history),
    )

    const sent = llm.requests[0]!
    assert.deepEqual([sent.path, sent.headers.authorization, sent.headers['x-extra']], ['/v1/chat/completions', 'Bearer sk-test-openai-1234', 'yes'])
    const { model, max_tokens, temperature, top_p } = sent.body
    assert.deepEqual({ model, max_tokens, temperature, top_p }, { model: 'gpt-mock', max_tokens: 777, temperature: 0.3, top_p: 0.9 })
    // Some upstreams accept only auto and answer 400 to the whole request for any other value: by default the field
    // isn't set
    assert.equal(sent.body.tool_choice, undefined)
    assert.deepEqual(sent.body.tools[0], {
      type: 'function',
      function: { name: 'say', description: 'Say something', parameters: SAY.inputSchema },
    })
    const wireCall = (id: string, name: string, args: string) => ({ id, type: 'function', function: { name, arguments: args } })
    assert.deepEqual(sent.body.messages, [
      { role: 'system', content: 'You are a test bot.' },
      { role: 'user', content: 'Steve: flatten here' },
      { role: 'assistant', content: 'On it.', tool_calls: [wireCall('call_a', 'say', '{"message":"ok"}'), wireCall('call_b', 'go_to', '{"x":5}')] },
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
    for (const configured of [{ maxOutputTokens: 777 }, {}, { maxOutputTokens: 128_000 }]) await client(configured).generate(request('hi', { minOutputTokens: 30_000 }))
    assert.deepEqual(llm.requests.map((r) => r.body.max_tokens), [30_000, 30_000, 128_000])
  })

  it('The switches maxTokensField and systemRole change the field name of the output limit and the role of the system prompt', async () => {
    llm.enqueue({ text: 'ok' })
    await client({ maxOutputTokens: 500, options: { maxTokensField: 'max_completion_tokens', systemRole: 'developer' } }).generate(
      request('hi'),
    )
    const body = llm.requests[0]!.body
    assert.deepEqual([body.max_completion_tokens, body.max_tokens, body.messages[0].role], [500, undefined, 'developer'])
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
    const result = await client().generate(request('hi'))
    assert.deepEqual(result.message, assistant('Starting.', toolCall('c1', 'say', { message: 'OK' }), toolCall('c2', 'go_to', { x: 1 })))
    assert.equal(result.stopReason, 'tool_use')
    assert.deepEqual(result.usage, { inputTokens: 1200, outputTokens: 34, cacheReadTokens: 1000 })
    assert.equal(result.model, 'gpt-mock')
  })

  it('Without tool calls the reason for ending is end; when cut off by length it is max_tokens', async () => {
    llm.enqueue({ text: 'bye' }, { text: 'cut o', stop: 'length' })
    assert.equal((await client().generate(request('a'))).stopReason, 'end')
    assert.equal((await client().generate(request('b'))).stopReason, 'max_tokens')
  })

  it("Tool arguments that aren't valid JSON don't throw; the call is marked instead", async () => {
    llm.enqueue({ toolCalls: [{ id: 'bad1', name: 'say', rawArguments: '{"message": "oops' }] })
    const result = await client().generate(request('hi'))
    const call = result.message.content.find((p) => p.type === 'tool_call')
    assert.ok(call && call.type === 'tool_call')
    assert.equal(call.name, 'say')
    assert.equal(call.invalid?.raw, '{"message": "oops')
    assert.equal(result.stopReason, 'tool_use')
  })

  it('reasoning_content is stored as an OpaquePart and not sent back by default, only with replayReasoning on', async () => {
    llm.enqueue({ text: 'answer', thinking: { thinking: 'let me think', signature: '' } })
    const first = await client().generate(request('q'))
    assert.deepEqual(first.message.content[0], { type: 'opaque', provider: 'openai-chat', data: { reasoning_content: 'let me think' } })

    const history: Message[] = [user('q'), first.message, user('again')]
    llm.enqueue({ text: 'x' }, { text: 'y' })
    await client().generate(request(history))
    await client({ options: { replayReasoning: true } }).generate(request(history))
    const [withoutReplay, withReplay] = llm.requests.slice(1).map((r) => r.body.messages.find((m: { role: string }) => m.role === 'assistant'))
    assert.equal(withoutReplay.reasoning_content, undefined)
    has(withReplay, { reasoning_content: 'let me think', content: 'answer' })
  })

  it("An OpaquePart made by another adapter isn't sent to the OpenAI API", async () => {
    llm.enqueue({ text: 'ok' })
    await client({ options: { replayReasoning: true } }).generate(request([
      user('q'),
      assistant(thinking('secret', 'sig'), 'a'),
      user('next'),
    ]))
    assert.equal(JSON.stringify(llm.requests[0]!.body).includes('secret'), false)
  })

  describe('classes of errors', () => {
    // Which answer of the API becomes which error; a 200 that isn't JSON is a server error instead of a crash
    const answers: [string, MockReply, Parameters<typeof fails>[1], RegExp?][] = [
      ["401 is auth and can't be retried", { status: 401, errorMessage: 'Incorrect API key', errorType: 'invalid_api_key' }, { kind: 'auth', status: 401, retryable: false }, /Incorrect API key/],
      ['429 is rate_limit, can be retried and carries Retry-After', { status: 429, errorMessage: 'slow down', headers: { 'retry-after': '7' } }, { kind: 'rate_limit', retryable: true, retryAfterMs: 7000 }],
      ["429 because the balance is used up can't be retried", { status: 429, errorType: 'insufficient_quota', errorMessage: 'You exceeded your current quota' }, { kind: 'rate_limit', retryable: false }],
      ['400 saying the context is too long is context_length', { status: 400, errorType: 'context_length_exceeded', errorMessage: "This model's maximum context length is 8192 tokens" }, { kind: 'context_length' }],
      ['an ordinary 400 is bad_request', { status: 400, errorMessage: 'unknown parameter: foo' }, { kind: 'bad_request', retryable: false }],
      ['500 is server and can be retried', { status: 500, errorMessage: 'boom' }, { kind: 'server', retryable: true }],
      ['503 is overloaded and can be retried', { status: 503, errorMessage: 'busy' }, { kind: 'overloaded', retryable: true }],
      ["a 200 that isn't JSON is server", { rawBody: '<html>gateway</html>' }, { kind: 'server' }],
    ]
    it.each(answers)('%s', async (_, answer, error, message) => {
      llm.enqueue(answer)
      await fails(client().generate(request('hi')), error, message)
    })

    it('Failing to connect is network and can be retried', async () => {
      const port = await freePort()
      const c = createClient(openaiConfig(`http://127.0.0.1:${port}/v1`), { retry: false })
      await fails(c.generate(request('hi')), { kind: 'network', retryable: true })
    })

    it('No answer within timeoutMs is timeout', async () => {
      llm.enqueue({ hang: true })
      await fails(client({ timeoutMs: 80 }).generate(request('hi')), { kind: 'timeout', retryable: true })
    })

    it("Interrupted by an AbortSignal is aborted and can't be retried", async () => {
      llm.enqueue({ hang: true })
      const ctl = new AbortController()
      setTimeout(() => ctl.abort(), 30)
      await fails(client().generate(request('hi', { signal: ctl.signal })), { kind: 'aborted', retryable: false })
    })

    it("A key with characters that can't go into a request header is bad_request, instead of being retried as a network failure", async () => {
      const c = createClient(openaiConfig(llm.openaiBaseUrl, { apiKey: '密钥\n换行' }), { retry: false })
      await fails(c.generate(request('hi')), { kind: 'bad_request', retryable: false })
      assert.equal(llm.requests.length, 0)
    })
  })
})
