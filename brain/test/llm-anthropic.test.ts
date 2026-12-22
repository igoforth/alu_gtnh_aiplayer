import assert from 'node:assert/strict'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'
import { LlmError, createClient } from '../src/llm/index.ts'
import type { GenerateRequest, Message, ToolSpec } from '../src/llm/index.ts'
import { anthropicConfig, user } from './helpers.ts'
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

describe('Anthropic 兼容适配器', () => {
  const llm = new MockLlm()
  beforeAll(async () => {
    await llm.start()
  })
  afterAll(() => llm.stop())
  beforeEach(() => {
    llm.requests.length = 0
  })

  const client = (extra = {}) => createClient(anthropicConfig(llm.anthropicBaseUrl, extra), { retry: false })

  it('发到 /v1/messages，带版本头和 x-api-key；system 和最后一个工具带缓存标记', async () => {
    llm.enqueue({ text: 'hi' })
    await client({ extraBody: { top_k: 5 } }).generate(request([user('hello')]))
    const sent = llm.requests[0]!
    assert.equal(sent.path, '/v1/messages')
    assert.equal(sent.headers['anthropic-version'], '2023-06-01')
    assert.equal(sent.headers['x-api-key'], 'sk-ant-test-5678')
    assert.equal(sent.headers.authorization, undefined)
    assert.equal(sent.body.model, 'claude-mock')
    assert.equal(sent.body.max_tokens, 4096)
    assert.equal(sent.body.top_k, 5)
    assert.deepEqual(sent.body.system, [{ type: 'text', text: 'You are a test bot.', cache_control: { type: 'ephemeral' } }])
    assert.deepEqual(sent.body.tools, [
      { name: 'say', description: 'Say something', input_schema: TOOLS[0]!.inputSchema },
      { name: 'go_to', description: 'Walk', input_schema: TOOLS[1]!.inputSchema, cache_control: { type: 'ephemeral' } },
    ])
    // Some upstreams accept only auto and answer 400 to the whole request for any other value: by default the field
    // isn't set
    assert.equal(sent.body.tool_choice, undefined)
    assert.deepEqual(sent.body.messages, [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }])
  })

  it('authStyle=bearer 改用 Authorization 头；关掉 promptCaching 后不带缓存标记', async () => {
    llm.enqueue({ text: 'hi' })
    await client({ maxOutputTokens: 900, options: { authStyle: 'bearer', promptCaching: false } }).generate(request([user('hello')]))
    const sent = llm.requests[0]!
    assert.equal(sent.headers.authorization, 'Bearer sk-ant-test-5678')
    assert.equal(sent.headers['x-api-key'], undefined)
    assert.equal(sent.body.max_tokens, 900)
    assert.equal(sent.body.system, 'You are a test bot.')
    assert.equal(JSON.stringify(sent.body).includes('cache_control'), false)
  })

  it('这次调用要求“输出至少给这么多”（写交接记录的调用）：配置的上限比它小或者没配就用它，配置得更大的照配置', async () => {
    llm.enqueue({ text: 'a' }, { text: 'b' }, { text: 'c' })
    await client({ maxOutputTokens: 900 }).generate(request([user('hello')], { minOutputTokens: 30_000 }))
    await client({}).generate(request([user('hello')], { minOutputTokens: 30_000 }))
    await client({ maxOutputTokens: 64_000 }).generate(request([user('hello')], { minOutputTokens: 30_000 }))
    assert.deepEqual(llm.requests.map((r) => r.body.max_tokens), [30_000, 30_000, 64_000])
  })

  it('连续的同角色消息合并，工具结果紧跟工具调用并排在文本前面', async () => {
    llm.enqueue({ text: 'ok' })
    await client().generate(
      request([
        user('first'),
        user('second'),
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'working' },
            { type: 'tool_call', id: 'tu_1', name: 'say', input: { message: 'a' } },
            { type: 'tool_call', id: 'tu_2', name: 'go_to', input: { x: 1 } },
          ],
        },
        // Text before the results and results in the wrong order: the adapter has to put them right
        {
          role: 'user',
          content: [
            { type: 'text', text: 'step limit reached' },
            { type: 'tool_result', toolCallId: 'tu_2', content: 'unreachable', isError: true },
            { type: 'tool_result', toolCallId: 'tu_1', content: 'Said.' },
          ],
        },
        user('new event'),
      ]),
    )
    assert.deepEqual(llm.requests[0]!.body.messages, [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'first' },
          { type: 'text', text: 'second' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'working' },
          { type: 'tool_use', id: 'tu_1', name: 'say', input: { message: 'a' } },
          { type: 'tool_use', id: 'tu_2', name: 'go_to', input: { x: 1 } },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu_1', content: 'Said.' },
          { type: 'tool_result', tool_use_id: 'tu_2', content: 'unreachable', is_error: true },
          { type: 'text', text: 'step limit reached' },
          { type: 'text', text: 'new event' },
        ],
      },
    ])
  })

  it('历史里缺了结果的工具调用会被补上一个错误结果，接口不会因为配对不上而拒绝', async () => {
    llm.enqueue({ text: 'ok' })
    await client().generate(
      request([
        user('go'),
        { role: 'assistant', content: [{ type: 'tool_call', id: 'tu_lost', name: 'go_to', input: { x: 1 } }] },
        user('next event'),
      ]),
    )
    const last = llm.requests[0]!.body.messages[2]
    assert.equal(last.role, 'user')
    assert.equal(last.content[0].type, 'tool_result')
    assert.equal(last.content[0].tool_use_id, 'tu_lost')
    assert.equal(last.content[0].is_error, true)
    assert.deepEqual(last.content[1], { type: 'text', text: 'next event' })
  })

  it('解析出文本、工具调用、结束原因；用量把缓存读写算进输入', async () => {
    llm.enqueue({
      text: 'Starting.',
      toolCalls: [
        { id: 'tu_a', name: 'say', input: { message: '好' } },
        { id: 'tu_b', name: 'go_to', input: { x: 2 } },
      ],
      usage: { input: 50, output: 30, cacheRead: 2000, cacheWrite: 400 },
    })
    const result = await client().generate(request([user('hi')]))
    assert.deepEqual(result.message.content, [
      { type: 'text', text: 'Starting.' },
      { type: 'tool_call', id: 'tu_a', name: 'say', input: { message: '好' } },
      { type: 'tool_call', id: 'tu_b', name: 'go_to', input: { x: 2 } },
    ])
    assert.equal(result.stopReason, 'tool_use')
    assert.deepEqual(result.usage, { inputTokens: 2450, outputTokens: 30, cacheReadTokens: 2000, cacheWriteTokens: 400 })
  })

  it('thinking 和 redacted_thinking 块在下一次请求里原样、原位置回传', async () => {
    llm.enqueue({
      thinking: { thinking: 'I should flatten first.', signature: 'sig-abc123' },
      redactedThinking: 'ENCRYPTED==',
      text: 'Let me do it.',
      toolCalls: [{ id: 'tu_t', name: 'go_to', input: { x: 9 } }],
    })
    const first = await client().generate(request([user('flatten please')]))
    assert.deepEqual(
      first.message.content.map((p) => p.type),
      ['opaque', 'opaque', 'text', 'tool_call'],
    )

    llm.enqueue({ text: 'done' })
    await client().generate(
      request([
        user('flatten please'),
        first.message,
        { role: 'user', content: [{ type: 'tool_result', toolCallId: 'tu_t', content: 'started' }] },
      ]),
    )
    assert.deepEqual(llm.requests[1]!.body.messages[1], {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'I should flatten first.', signature: 'sig-abc123' },
        { type: 'redacted_thinking', data: 'ENCRYPTED==' },
        { type: 'text', text: 'Let me do it.' },
        { type: 'tool_use', id: 'tu_t', name: 'go_to', input: { x: 9 } },
      ],
    })
  })

  it('别的适配器产生的 OpaquePart 被丢弃', async () => {
    llm.enqueue({ text: 'ok' })
    await client().generate(
      request([
        user('q'),
        {
          role: 'assistant',
          content: [
            { type: 'opaque', provider: 'openai-chat', data: { reasoning_content: 'private reasoning' } },
            { type: 'text', text: 'answer' },
          ],
        },
        user('next'),
      ]),
    )
    assert.deepEqual(llm.requests[0]!.body.messages[1], { role: 'assistant', content: [{ type: 'text', text: 'answer' }] })
  })

  it('cacheConversation 打开后最后一条消息也带缓存标记', async () => {
    llm.enqueue({ text: 'ok' })
    await client({ options: { cacheConversation: true } }).generate(request([user('one'), { role: 'assistant', content: [{ type: 'text', text: 'two' }] }, user('three')]))
    const messages = llm.requests[0]!.body.messages
    assert.deepEqual(messages[2].content[0], { type: 'text', text: 'three', cache_control: { type: 'ephemeral' } })
    assert.equal(messages[0].content[0].cache_control, undefined)
  })

  it('cacheTtl=1h 给所有缓存标记加上 ttl: "1h" 并合并 extended-cache-ttl beta 头', async () => {
    llm.enqueue({ text: 'ok' }, { text: 'ok' })
    await client({
      extraHeaders: { 'Anthropic-Beta': 'interleaved-thinking-2025-05-14' },
      options: { cacheConversation: true, cacheTtl: '1h', dropMismatchedThinking: true },
    }).generate(request([user('one')]))
    const sent = llm.requests[0]!
    assert.equal(
      sent.headers['anthropic-beta'],
      'interleaved-thinking-2025-05-14,extended-cache-ttl-2025-04-11,thinking-binding-controls-2026-08-01',
    )
    assert.deepEqual(sent.body.system[0].cache_control, { type: 'ephemeral', ttl: '1h' })
    assert.deepEqual(sent.body.tools[1].cache_control, { type: 'ephemeral', ttl: '1h' })
    assert.deepEqual(sent.body.messages[0].content[0].cache_control, { type: 'ephemeral', ttl: '1h' })

    // The default 5m adds no ttl and sends no extended-cache-ttl beta header
    await client({ options: { cacheTtl: '5m' } }).generate(request([user('two')]))
    const def = llm.requests[1]!
    assert.equal(def.headers['anthropic-beta'], undefined)
    assert.deepEqual(def.body.system[0].cache_control, { type: 'ephemeral' })
  })

  it('解析响应里的 input_transformations（空数组或缺失时省略）', async () => {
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
    const emptyTransform = { ...withTransform, input_transformations: [] }
    llm.enqueue(
      { rawBody: JSON.stringify(withTransform) },
      { rawBody: JSON.stringify(emptyTransform) },
      { text: 'plain' },
    )
    const r1 = await client().generate(request([user('hi')]))
    assert.deepEqual(r1.inputTransformations, [
      { type: 'thinking_dropped', path: 'messages.3.content.0', reason: 'prefix_binding_mismatch' },
      { type: 'thinking_mismatch_allowed', path: 'messages.5.content.0' },
    ])
    const r2 = await client().generate(request([user('hi')]))
    assert.equal(r2.inputTransformations, undefined)
    const r3 = await client().generate(request([user('hi')]))
    assert.equal(r3.inputTransformations, undefined)
  })

  it('dropMismatchedThinking 打开后带上 beta 头；已配置 thinking 时合并 block_binding，不覆盖原有字段', async () => {
    llm.enqueue({ text: 'ok' }, { text: 'ok' }, { text: 'ok' })
    await client({
      extraHeaders: { 'Anthropic-Beta': 'interleaved-thinking-2025-05-14' },
      extraBody: { thinking: { type: 'enabled', budget_tokens: 2048 } },
      options: { dropMismatchedThinking: true },
    }).generate(request([user('hi')]))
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
    }).generate(request([user('hi')]))
    assert.equal(llm.requests[1]!.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01')
    // Without extraBody.thinking no incomplete thinking object is put in
    assert.equal(llm.requests[1]!.body.thinking, undefined)

    // With this switch off, neither the beta header nor thinking is changed
    await client({ extraBody: { thinking: { type: 'adaptive' } } }).generate(request([user('hi')]))
    assert.equal(llm.requests[2]!.headers['anthropic-beta'], undefined)
    assert.deepEqual(llm.requests[2]!.body.thinking, { type: 'adaptive' })
  })

  it('thinking 和 effort 选项：adaptive 与 dropMismatchedThinking 配合，extraBody 可覆盖', async () => {
    llm.enqueue({ text: 'ok' }, { text: 'ok' }, { text: 'ok' }, { text: 'ok' })

    // By default none is sent
    await client().generate(request([user('hi')]))
    assert.equal(llm.requests[0]!.body.thinking, undefined)
    assert.equal(llm.requests[0]!.body.output_config, undefined)

    // thinking=adaptive + effort=medium + dropMismatchedThinking=true brings block_binding along
    await client({
      options: { thinking: 'adaptive', effort: 'medium', dropMismatchedThinking: true },
    }).generate(request([user('hi')]))
    assert.deepEqual(llm.requests[1]!.body.thinking, {
      type: 'adaptive',
      block_binding: { prefix_mismatch_behavior: 'drop_block' },
    })
    assert.deepEqual(llm.requests[1]!.body.output_config, { effort: 'medium' })
    assert.equal(llm.requests[1]!.headers['anthropic-beta'], 'thinking-binding-controls-2026-08-01')

    // thinking=disabled
    await client({ options: { thinking: 'disabled' } }).generate(request([user('hi')]))
    assert.deepEqual(llm.requests[2]!.body.thinking, { type: 'disabled' })

    // extraBody.thinking and extraBody.output_config.effort override the options; the other fields of output_config
    // are kept
    await client({
      options: { thinking: 'adaptive', effort: 'low' },
      extraBody: { thinking: { type: 'enabled', budget_tokens: 2048 }, output_config: { format: 'json' } },
    }).generate(request([user('hi')]))
    assert.deepEqual(llm.requests[3]!.body.thinking, { type: 'enabled', budget_tokens: 2048 })
    assert.deepEqual(llm.requests[3]!.body.output_config, { format: 'json', effort: 'low' })
  })

  it('收到 thinking signature 前缀不匹配的 400 时，自动去掉 Anthropic thinking 块重试一次', async () => {
    llm.enqueue(
      {
        status: 400,
        errorType: 'invalid_request_error',
        errorMessage: 'messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation.',
      },
      { text: 'recovered' },
    )
    const res = await client().generate(
      request([
        user('go'),
        {
          role: 'assistant',
          content: [
            { type: 'opaque', provider: 'anthropic-messages', data: { type: 'thinking', thinking: 'old thought', signature: 'stale-sig' } },
            { type: 'opaque', provider: 'anthropic-messages', data: { type: 'redacted_thinking', data: 'ENC==' } },
            { type: 'text', text: 'working' },
            { type: 'tool_call', id: 'tu_1', name: 'go_to', input: { x: 1 } },
          ],
        },
        { role: 'user', content: [{ type: 'tool_result', toolCallId: 'tu_1', content: 'done' }] },
      ]),
    )
    assert.equal(llm.requests.length, 2)
    assert.deepEqual(llm.requests[0]!.body.messages[1].content.map((b: { type: string }) => b.type), ['thinking', 'redacted_thinking', 'text', 'tool_use'])
    assert.deepEqual(llm.requests[1]!.body.messages[1].content, [
      { type: 'text', text: 'working' },
      { type: 'tool_use', id: 'tu_1', name: 'go_to', input: { x: 1 } },
    ])
    assert.deepEqual(res.message.content, [{ type: 'text', text: 'recovered' }])
  })

  it('请求里没有 thinking 块或其他 400 错误时，不触发签名回退重试', async () => {
    llm.enqueue({
      status: 400,
      errorType: 'invalid_request_error',
      errorMessage: 'Invalid `signature` in `thinking` block.',
    })
    const e1 = await failure(client().generate(request([user('hi')])))
    assert.equal(e1.kind, 'bad_request')
    assert.equal(llm.requests.length, 1)

    llm.enqueue({ status: 400, errorType: 'invalid_request_error', errorMessage: 'malformed tool input' })
    const e2 = await failure(
      client().generate(
        request([
          user('go'),
          {
            role: 'assistant',
            content: [
              { type: 'opaque', provider: 'anthropic-messages', data: { type: 'thinking', thinking: 't', signature: 's' } },
              { type: 'text', text: 'a' },
            ],
          },
          user('next'),
        ]),
      ),
    )
    assert.equal(e2.kind, 'bad_request')
    assert.equal(llm.requests.length, 2)
  })

  describe('错误分类', () => {
    it('529 overloaded_error 是 overloaded，可重试', async () => {
      llm.enqueue({ status: 529, errorType: 'overloaded_error', errorMessage: 'Overloaded' })
      const e = await failure(client().generate(request([user('hi')])))
      assert.deepEqual([e.kind, e.retryable, e.status], ['overloaded', true, 529])
    })

    it('401 authentication_error 是 auth', async () => {
      llm.enqueue({ status: 401, errorType: 'authentication_error', errorMessage: 'invalid x-api-key' })
      const e = await failure(client().generate(request([user('hi')])))
      assert.deepEqual([e.kind, e.retryable], ['auth', false])
    })

    it('400 且说 prompt is too long 是 context_length', async () => {
      llm.enqueue({ status: 400, errorType: 'invalid_request_error', errorMessage: 'prompt is too long: 210000 tokens > 200000 maximum' })
      const e = await failure(client().generate(request([user('hi')])))
      assert.deepEqual([e.kind, e.retryable], ['context_length', false])
    })

    it('429 rate_limit_error 是 rate_limit', async () => {
      llm.enqueue({ status: 429, errorType: 'rate_limit_error', errorMessage: 'rate limited', headers: { 'retry-after': '3' } })
      const e = await failure(client().generate(request([user('hi')])))
      assert.deepEqual([e.kind, e.retryable, e.retryAfterMs], ['rate_limit', true, 3000])
    })
  })
})
