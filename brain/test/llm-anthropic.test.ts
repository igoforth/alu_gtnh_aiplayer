import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { buildAnthropicBody } from '../src/llm/anthropic-messages.ts'
import { createClient } from '../src/llm/index.ts'
import type { Message, ToolSpec } from '../src/llm/index.ts'
import { anthropicConfig, assistant, has, thinking, toolCall, toolResult, user } from './helpers.ts'
import type { MockReply } from './mock-llm.ts'
import { GO_TO, SAY, fails, mockLlm, request } from './llm-harness.ts'

describe('the Anthropic-compatible adapter', () => {
  const llm = mockLlm()

  const client = (extra = {}) => createClient(anthropicConfig(llm.anthropicBaseUrl, extra), { retry: false })

  const toolUse = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input })

  it('Sent to /v1/messages with the version header and x-api-key; system and the last tool carry cache markers', async () => {
    llm.enqueue({ text: 'hi' })
    await client({ extraBody: { top_k: 5 } }).generate(request('hello'))
    const sent = llm.requests[0]!
    assert.deepEqual([sent.path, sent.headers['anthropic-version'], sent.headers['x-api-key'], sent.headers.authorization], ['/v1/messages', '2023-06-01', 'sk-ant-test-5678', undefined])
    assert.deepEqual([sent.body.model, sent.body.max_tokens, sent.body.top_k], ['claude-mock', 4096, 5])
    assert.deepEqual(sent.body.system, [{ type: 'text', text: 'You are a test bot.', cache_control: { type: 'ephemeral' } }])
    assert.deepEqual(sent.body.tools, [
      { name: 'say', description: 'Say something', input_schema: SAY.inputSchema },
      { name: 'go_to', description: 'Walk', input_schema: GO_TO.inputSchema, cache_control: { type: 'ephemeral' } },
    ])
    // Some upstreams accept only auto and answer 400 to the whole request for any other value: by default the field
    // isn't set
    has(sent.body, { tool_choice: undefined, messages: [user('hello')] })
  })

  it('authStyle=bearer uses the Authorization header instead; with promptCaching off there are no cache markers', async () => {
    llm.enqueue({ text: 'hi' })
    await client({ maxOutputTokens: 900, options: { authStyle: 'bearer', promptCaching: false } }).generate(request('hello'))
    const sent = llm.requests[0]!
    assert.equal(sent.headers.authorization, 'Bearer sk-ant-test-5678')
    assert.equal(sent.headers['x-api-key'], undefined)
    has(sent.body, { max_tokens: 900, system: 'You are a test bot.' })
    assert.equal(JSON.stringify(sent.body).includes('cache_control'), false)
  })

  it('This call asks for "at least this much output" (the calls that write handoff notes): used when the configured limit is smaller or missing, while a larger configured one stays', async () => {
    for (const configured of [{ maxOutputTokens: 900 }, {}, { maxOutputTokens: 64_000 }]) await client(configured).generate(request('hello', { minOutputTokens: 30_000 }))
    assert.deepEqual(llm.requests.map((r) => r.body.max_tokens), [30_000, 30_000, 64_000])
  })

  it('Consecutive messages of the same role are merged, and tool results follow the tool calls directly, before the text', async () => {
    await client().generate(request([
      user('first'),
      user('second'),
      assistant('working', toolCall('tu_1', 'say', { message: 'a' }), toolCall('tu_2', 'go_to', { x: 1 })),
      // Text before the results and results in the wrong order: the adapter has to put them right
      user('step limit reached', toolResult('tu_2', 'unreachable', { isError: true }), toolResult('tu_1', 'Said.')),
      user('new event'),
    ]))
    assert.deepEqual(llm.requests[0]!.body.messages, [
      user('first', 'second'),
      { role: 'assistant', content: [{ type: 'text', text: 'working' }, toolUse('tu_1', 'say', { message: 'a' }), toolUse('tu_2', 'go_to', { x: 1 })] },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: 'Said.' },
          { type: 'tool_result', tool_use_id: 'tu_2', content: 'unreachable', is_error: true },
          ...user('step limit reached', 'new event').content,
        ],
      },
    ])
  })

  it("A tool call in the history without a result gets an error result, so that the API doesn't refuse because the pairs don't match", async () => {
    await client().generate(request([user('go'), assistant(toolCall('tu_lost', 'go_to', { x: 1 })), user('next event')]))
    const last = llm.requests[0]!.body.messages[2]
    const { type, tool_use_id, is_error } = last.content[0]
    assert.deepEqual([last.role, type, tool_use_id, is_error], ['user', 'tool_result', 'tu_lost', true])
    assert.deepEqual(last.content[1], { type: 'text', text: 'next event' })
  })

  it('Parses text, tool calls and the reason for ending; usage counts cache reads and writes as input', async () => {
    llm.enqueue({
      text: 'Starting.',
      toolCalls: [
        { id: 'tu_a', name: 'say', input: { message: 'OK' } },
        { id: 'tu_b', name: 'go_to', input: { x: 2 } },
      ],
      usage: { input: 50, output: 30, cacheRead: 2000, cacheWrite: 400 },
    })
    const result = await client().generate(request('hi'))
    assert.deepEqual(result.message, assistant('Starting.', toolCall('tu_a', 'say', { message: 'OK' }), toolCall('tu_b', 'go_to', { x: 2 })))
    assert.equal(result.stopReason, 'tool_use')
    assert.deepEqual(result.usage, { inputTokens: 2450, outputTokens: 30, cacheReadTokens: 2000, cacheWriteTokens: 400 })
  })

  it('thinking and redacted_thinking blocks go back unchanged and in the same place in the next request', async () => {
    llm.enqueue({
      thinking: { thinking: 'I should flatten first.', signature: 'sig-abc123' },
      redactedThinking: 'ENCRYPTED==',
      text: 'Let me do it.',
      toolCalls: [{ id: 'tu_t', name: 'go_to', input: { x: 9 } }],
    })
    const first = await client().generate(request('flatten please'))
    assert.deepEqual(first.message.content.map((p) => p.type), ['opaque', 'opaque', 'text', 'tool_call'])

    await client().generate(request([user('flatten please'), first.message, user(toolResult('tu_t', 'started'))]))
    assert.deepEqual(llm.requests[1]!.body.messages[1], {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'I should flatten first.', signature: 'sig-abc123' },
        { type: 'redacted_thinking', data: 'ENCRYPTED==' },
        { type: 'text', text: 'Let me do it.' },
        toolUse('tu_t', 'go_to', { x: 9 }),
      ],
    })
  })

  it('An OpaquePart made by another adapter is dropped', async () => {
    await client().generate(request([
      user('q'),
      assistant({ type: 'opaque', provider: 'openai-chat', data: { reasoning_content: 'private reasoning' } }, 'answer'),
      user('next'),
    ]))
    assert.deepEqual(llm.requests[0]!.body.messages[1], assistant('answer'))
  })

  it('With cacheConversation on, the last message carries a cache marker too', async () => {
    await client({ options: { cacheConversation: true } }).generate(request([user('one'), assistant('two'), user('three')]))
    const messages = llm.requests[0]!.body.messages
    assert.deepEqual(messages[2].content[0], { type: 'text', text: 'three', cache_control: { type: 'ephemeral' } })
    assert.equal(messages[0].content[0].cache_control, undefined)
  })

  it('cacheTtl=1h adds ttl: "1h" to all cache markers and merges in the extended-cache-ttl beta header', async () => {
    await client({
      extraHeaders: { 'Anthropic-Beta': 'interleaved-thinking-2025-05-14' },
      options: { cacheConversation: true, cacheTtl: '1h', dropMismatchedThinking: true },
    }).generate(request('one'))
    const sent = llm.requests[0]!
    assert.equal(
      sent.headers['anthropic-beta'],
      'interleaved-thinking-2025-05-14,extended-cache-ttl-2025-04-11,thinking-binding-controls-2026-08-01',
    )
    assert.deepEqual(sent.body.system[0].cache_control, { type: 'ephemeral', ttl: '1h' })
    assert.deepEqual(sent.body.tools[1].cache_control, { type: 'ephemeral', ttl: '1h' })
    assert.deepEqual(sent.body.messages[0].content[0].cache_control, { type: 'ephemeral', ttl: '1h' })

    // The default 5m adds no ttl and sends no extended-cache-ttl beta header
    await client({ options: { cacheTtl: '5m' } }).generate(request('two'))
    const def = llm.requests[1]!
    assert.equal(def.headers['anthropic-beta'], undefined)
    assert.deepEqual(def.body.system[0].cache_control, { type: 'ephemeral' })
  })

  it('Parses input_transformations in the response (left out when the array is empty or missing)', async () => {
    const withTransform = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      model: 'claude-mock',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 2 },
      input_transformations: [
        { type: 'thinking_dropped', path: 'messages.3.content.0', reason: 'prefix_binding_mismatch' },
        { type: 'thinking_mismatch_allowed', path: 'messages.5.content.0' },
        { path: 'missing-type' },
      ],
    }
    llm.enqueue({ rawBody: JSON.stringify(withTransform) }, { rawBody: JSON.stringify({ ...withTransform, input_transformations: [] }) }, { text: 'plain' })
    const transformations = async () => (await client().generate(request('hi'))).inputTransformations
    assert.deepEqual(await transformations(), withTransform.input_transformations.slice(0, 2))
    assert.equal(await transformations(), undefined)
    assert.equal(await transformations(), undefined)
  })

  it('With dropMismatchedThinking on, the beta header is sent; when thinking is configured, block_binding is merged in without overwriting existing fields', async () => {
    await client({
      extraHeaders: { 'Anthropic-Beta': 'interleaved-thinking-2025-05-14' },
      extraBody: { thinking: { type: 'enabled', budget_tokens: 2048 } },
      options: { dropMismatchedThinking: true },
    }).generate(request('hi'))
    assert.equal(llm.requests[0]!.headers['anthropic-beta'], 'interleaved-thinking-2025-05-14,thinking-binding-controls-2026-08-01')
    assert.deepEqual(llm.requests[0]!.body.thinking, {
      type: 'enabled',
      budget_tokens: 2048,
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    })

    // A beta of the same name that is there already isn't added again
    await client({
      extraHeaders: { 'anthropic-beta': 'thinking-binding-controls-2026-08-01' },
      options: { dropMismatchedThinking: true },
    }).generate(request('hi'))
    assert.equal(llm.requests[1]!.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01')
    // Without extraBody.thinking no incomplete thinking object is put in
    assert.equal(llm.requests[1]!.body.thinking, undefined)

    // With this switch off, neither the beta header nor thinking is changed
    await client({ extraBody: { thinking: { type: 'adaptive' } } }).generate(request('hi'))
    assert.equal(llm.requests[2]!.headers['anthropic-beta'], undefined)
    assert.deepEqual(llm.requests[2]!.body.thinking, { type: 'adaptive' })
  })

  it('The thinking and effort options: adaptive works together with dropMismatchedThinking, and extraBody can override', async () => {
    // By default none is sent
    await client().generate(request('hi'))
    has(llm.requests[0]!.body, { thinking: undefined, output_config: undefined })

    // thinking=adaptive + effort=medium + dropMismatchedThinking=true brings block_binding along
    await client({
      options: { thinking: 'adaptive', effort: 'medium', dropMismatchedThinking: true },
    }).generate(request('hi'))
    has(llm.requests[1]!.body, { thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } }, output_config: { effort: 'medium' } })
    assert.equal(llm.requests[1]!.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01')

    // thinking=disabled
    await client({ options: { thinking: 'disabled' } }).generate(request('hi'))
    assert.deepEqual(llm.requests[2]!.body.thinking, { type: 'disabled' })

    // extraBody.thinking and extraBody.output_config.effort override the options; the other fields of output_config
    // are kept
    await client({
      options: { thinking: 'adaptive', effort: 'low' },
      extraBody: { thinking: { type: 'enabled', budget_tokens: 2048 }, output_config: { format: 'json' } },
    }).generate(request('hi'))
    has(llm.requests[3]!.body, { thinking: { type: 'enabled', budget_tokens: 2048 }, output_config: { format: 'json', effort: 'low' } })
  })

  it('On a 400 about a thinking signature with the wrong prefix it removes the Anthropic thinking blocks by itself and retries once', async () => {
    llm.enqueue(
      {
        status: 400,
        errorType: 'invalid_request_error',
        errorMessage: 'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.',
      },
      { text: 'recovered' },
    )
    const res = await client().generate(request([
      user('go'),
      assistant(thinking('old thought', 'stale-sig'), { type: 'opaque', provider: 'anthropic-messages', data: { type: 'redacted_thinking', data: 'ENC==' } }, 'working', toolCall('tu_1', 'go_to', { x: 1 })),
      user(toolResult('tu_1', 'done')),
    ]))
    assert.equal(llm.requests.length, 2)
    assert.deepEqual(llm.requests[0]!.body.messages[1].content.map((b: { type: string }) => b.type), ['thinking', 'redacted_thinking', 'text', 'tool_use'])
    assert.deepEqual(llm.requests[1]!.body.messages[1].content, [
      { type: 'text', text: 'working' },
      toolUse('tu_1', 'go_to', { x: 1 }),
    ])
    assert.deepEqual(res.message.content, [{ type: 'text', text: 'recovered' }])
  })

  it("Without thinking blocks in the request, or on other 400 errors, the retry for signatures isn't triggered", async () => {
    llm.enqueue({ status: 400, errorType: 'invalid_request_error', errorMessage: 'Invalid `signature` in `thinking` block.' })
    await fails(client().generate(request('hi')), { kind: 'bad_request' })
    assert.equal(llm.requests.length, 1)

    llm.enqueue({ status: 400, errorType: 'invalid_request_error', errorMessage: 'malformed tool input' })
    await fails(client().generate(request([user('go'), assistant(thinking('t', 's'), 'a'), user('next')])), { kind: 'bad_request' })
    assert.equal(llm.requests.length, 2)
  })

  describe('tools found by search (toolSearch)', () => {
    const DEFERRED: ToolSpec[] = [
      { name: 'dig_blocks', description: 'Dig', inputSchema: { type: 'object', properties: { blocks: { type: 'array' } } } },
      { name: 'fill_area', description: 'Fill', inputSchema: { type: 'object', properties: {} } },
    ]
    const SEARCHED: Message[] = [
      user('dig there'),
      { role: 'assistant', content: [{ type: 'tool_call', id: 'tu_f', name: 'say', input: { message: 'looking' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 'tu_f', content: 'Found 1 tool.\n\n## dig_blocks (terrain)…', toolReferences: ['dig_blocks'] }] },
    ]

    it('native: every deferred definition is sent with defer_loading after the loaded tools, the cache marker stays on the last loaded tool, and a search result goes as tool_reference blocks', async () => {
      llm.enqueue({ text: 'ok' })
      const c = client({ options: { toolSearch: 'native' } })
      assert.equal(c.loadsFoundTools, true)
      await c.generate(request(SEARCHED, { deferredTools: DEFERRED }))
      const body = llm.requests[0]!.body
      assert.deepEqual(body.tools, [
        { name: 'say', description: 'Say something', input_schema: SAY.inputSchema },
        { name: 'go_to', description: 'Walk', input_schema: GO_TO.inputSchema, cache_control: { type: 'ephemeral' } },
        { name: 'dig_blocks', description: 'Dig', input_schema: DEFERRED[0]!.inputSchema, defer_loading: true },
        { name: 'fill_area', description: 'Fill', input_schema: DEFERRED[1]!.inputSchema, defer_loading: true },
      ])
      assert.deepEqual(body.messages[2], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_f', content: [{ type: 'tool_reference', tool_name: 'dig_blocks' }] }] })
    })

    it('native: the loaded part of the request is the same before and after a search, so the cached prefix (tools, then system) still matches', () => {
      const config = anthropicConfig('https://api.anthropic.com')
      const before = buildAnthropicBody(config, request([user('dig there')], { deferredTools: DEFERRED }))
      const after = buildAnthropicBody(config, request(SEARCHED, { deferredTools: DEFERRED }))
      assert.deepEqual([after.tools, after.system], [before.tools, before.system])
      assert.deepEqual((after.messages as unknown[])[0], (before.messages as unknown[])[0])
    })

    it('native: a reference to a name that is not among the deferred definitions is not sent (the API answers 400 to one); that result goes as its text, and so does a failed search', () => {
      const config = anthropicConfig('https://api.anthropic.com')
      const result = (part: object) => {
        const messages: Message[] = [SEARCHED[0]!, SEARCHED[1]!, { role: 'user', content: [{ type: 'tool_result', toolCallId: 'tu_f', content: 'as text', ...part }] }]
        return ((buildAnthropicBody(config, request(messages, { deferredTools: DEFERRED })).messages as { content: object[] }[])[2]!.content[0] as { content: unknown }).content
      }
      assert.deepEqual(result({ toolReferences: ['gone_tool', 'fill_area'] }), [{ type: 'tool_reference', tool_name: 'fill_area' }])
      assert.equal(result({ toolReferences: ['gone_tool'] }), 'as text')
      assert.equal(result({ toolReferences: ['say'] }), 'as text')
      assert.equal(result({ toolReferences: ['dig_blocks'], isError: true }), 'as text')
      // Without deferred definitions in the request nothing is a reference
      const plain = buildAnthropicBody(config, request(SEARCHED)).messages as { content: { content: unknown }[] }[]
      assert.equal(plain[2]!.content[0]!.content, 'Found 1 tool.\n\n## dig_blocks (terrain)…')
    })

    it("auto is native for Anthropic's own address and call for any other; call sends no deferred definition and gives the search result as its text", async () => {
      assert.equal(createClient(anthropicConfig('https://api.anthropic.com'), { retry: false }).loadsFoundTools, true)
      assert.equal(createClient(anthropicConfig('https://api.anthropic.com/v1/messages'), { retry: false }).loadsFoundTools, true)
      assert.equal(createClient(anthropicConfig('https://api.deepseek.com/anthropic'), { retry: false }).loadsFoundTools, false)
      assert.equal(createClient(anthropicConfig('https://api.anthropic.com', { options: { toolSearch: 'call' } }), { retry: false }).loadsFoundTools, false)
      assert.equal(client().loadsFoundTools, false)
      llm.enqueue({ text: 'ok' })
      await client().generate(request(SEARCHED, { deferredTools: DEFERRED }))
      const body = llm.requests[0]!.body
      assert.deepEqual(body.tools.map((tool: { name: string; defer_loading?: boolean }) => [tool.name, tool.defer_loading]), [['say', undefined], ['go_to', undefined]])
      assert.equal(body.messages[2].content[0].content, 'Found 1 tool.\n\n## dig_blocks (terrain)…')
    })

    it('native refused by the API (an older model): the same request goes again without deferred definitions, and the client says from then on that found tools are not loaded', async () => {
      llm.enqueue({ status: 400, errorType: 'invalid_request_error', errorMessage: 'tools.2.defer_loading: Extra inputs are not permitted' }, { text: 'ok' }, { text: 'again' })
      const c = client({ options: { toolSearch: 'native' } })
      const result = await c.generate(request(SEARCHED, { deferredTools: DEFERRED }))
      assert.deepEqual(result.message.content, [{ type: 'text', text: 'ok' }])
      assert.equal(c.loadsFoundTools, false)
      assert.equal(llm.requests[1]!.body.tools.length, 2)
      assert.equal(llm.requests[1]!.body.messages[2].content[0].content, 'Found 1 tool.\n\n## dig_blocks (terrain)…')
      await c.generate(request(SEARCHED, { deferredTools: DEFERRED }))
      assert.equal(llm.requests.length, 3)
      assert.equal(llm.requests[2]!.body.tools.length, 2)
      // Any other 400 is not taken for that refusal
      llm.enqueue({ status: 400, errorType: 'invalid_request_error', errorMessage: 'max_tokens: must be positive' })
      const other = client({ options: { toolSearch: 'native' } })
      await fails(other.generate(request(SEARCHED, { deferredTools: DEFERRED })), { kind: 'bad_request' })
      assert.equal(other.loadsFoundTools, true)
    })
  })

  const answers: [string, MockReply, Parameters<typeof fails>[1]][] = [
    ['529 overloaded_error is overloaded and can be retried', { status: 529, errorType: 'overloaded_error', errorMessage: 'Overloaded' }, { kind: 'overloaded', retryable: true, status: 529 }],
    ['401 authentication_error is auth', { status: 401, errorType: 'authentication_error', errorMessage: 'invalid x-api-key' }, { kind: 'auth', retryable: false }],
    ['400 saying prompt is too long is context_length', { status: 400, errorType: 'invalid_request_error', errorMessage: 'prompt is too long: 210000 tokens > 200000 maximum' }, { kind: 'context_length', retryable: false }],
    ['429 rate_limit_error is rate_limit', { status: 429, errorType: 'rate_limit_error', errorMessage: 'rate limited', headers: { 'retry-after': '3' } }, { kind: 'rate_limit', retryable: true, retryAfterMs: 3000 }],
  ]
  it.each(answers)('classes of errors › %s', async (_, answer, error) => {
    llm.enqueue(answer)
    await fails(client().generate(request('hi')), error)
  })
})
