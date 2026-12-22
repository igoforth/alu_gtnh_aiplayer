import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { LlmError, createClient } from '../src/llm/index.ts'
import type { Message, ProviderConfig, ToolSpec } from '../src/llm/index.ts'
import { REPLAY_NOTE, childEnv, classifyClaudeCodeError, promptContent } from '../src/llm/claude-code.ts'
import type { QueryFn } from '../src/llm/claude-code.ts'
import { sanitizeProvider } from '../src/store/config.ts'

const CONFIG: ProviderConfig = { id: 'cc', label: 'Claude', kind: 'claude-code', baseUrl: '', apiKey: '', model: 'sonnet' }
const TOOLS: ToolSpec[] = [{ name: 'say', description: 'Say something', inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } }]

function init(apiKeySource = 'none', status = 'connected'): SDKMessage {
  return { type: 'system', subtype: 'init', apiKeySource, mcp_servers: [{ name: 'brain', status }] } as unknown as SDKMessage
}

function event(e: Record<string, unknown>): SDKMessage {
  return { type: 'stream_event', event: e, parent_tool_use_id: null } as unknown as SDKMessage
}

/** The stream events of one model message that says `text` and calls `say`. */
function toolTurn(json: string[]): SDKMessage[] {
  return [
    event({ type: 'message_start', message: { model: 'claude-sonnet-test', usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 1 } } }),
    event({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }),
    event({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } }),
    event({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'On ' } }),
    event({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'it.' } }),
    event({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_1', name: 'mcp__brain__say', input: {} } }),
    ...json.map((partial_json) => event({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json } })),
    event({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 42 } }),
    event({ type: 'message_stop' }),
  ]
}

/** A query() that records what it was given and plays back `messages`. */
function fakeQuery(messages: SDKMessage[]): { fn: QueryFn; calls: { prompt: SDKUserMessage[]; options: Options }[]; closed: () => boolean } {
  const calls: { prompt: SDKUserMessage[]; options: Options }[] = []
  let closed = false
  const fn: QueryFn = ({ prompt, options }) => {
    const call = { prompt: [] as SDKUserMessage[], options: options ?? {} }
    calls.push(call)
    async function* run(): AsyncGenerator<SDKMessage> {
      if (typeof prompt !== 'string') for await (const m of prompt) call.prompt.push(m)
      yield* messages
    }
    const it = run()
    return Object.assign(it, { close: () => void (closed = true) }) as unknown as Query
  }
  return { fn, calls, closed: () => closed }
}

describe('Claude Code adapter', () => {
  it('turns stream events into text and a tool call, strips the MCP prefix, drops thinking', async () => {
    const q = fakeQuery([init(), ...toolTurn(['{"mess', 'age":"hi"}'])])
    const result = await createClient(CONFIG, { retry: false, claudeQuery: q.fn }).generate({ system: 'Be a bot.', tools: TOOLS, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })
    assert.deepEqual(result.message.content, [
      { type: 'text', text: 'On it.' },
      { type: 'tool_call', id: 'toolu_1', name: 'say', input: { message: 'hi' } },
    ])
    assert.equal(result.stopReason, 'tool_use')
    assert.equal(result.model, 'claude-sonnet-test')
    assert.deepEqual(result.usage, { inputTokens: 115, outputTokens: 42, cacheReadTokens: 100, cacheWriteTokens: 5 })
    assert.ok(q.closed(), 'the session is closed once the message is complete')

    const { options, prompt } = q.calls[0]!
    assert.equal(options.model, 'sonnet')
    assert.equal(options.systemPrompt, `Be a bot.\n\n${REPLAY_NOTE}`)
    assert.deepEqual(options.tools, [])
    assert.deepEqual(options.settingSources, [])
    assert.deepEqual(options.allowedTools, ['mcp__brain'])
    assert.equal(options.maxTurns, 1)
    assert.equal(options.persistSession, false)
    // without one, a second model is sent the whole conversation to name the session
    assert.equal(options.title, 'aiplayer')
    // without it, a player who writes @/some/file has Claude Code read that file to the model
    assert.equal(options.verbatimPrompts, true)
    assert.ok(options.mcpServers?.brain)
    assert.deepEqual(prompt[0]!.message.content, [{ type: 'text', text: 'hello' }])
  })

  it('marks a tool call whose arguments are not JSON as invalid', async () => {
    const q = fakeQuery([init(), ...toolTurn(['{"message": '])])
    const result = await createClient(CONFIG, { retry: false, claudeQuery: q.fn }).generate({ system: '', tools: TOOLS, messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] })
    const call = result.message.content[1]
    assert.equal(call?.type, 'tool_call')
    assert.ok(call?.type === 'tool_call' && call.invalid?.raw === '{"message": ')
  })

  it('refuses a session that would bill an API key', async () => {
    const q = fakeQuery([init('ANTHROPIC_API_KEY'), ...toolTurn(['{}'])])
    await assert.rejects(
      createClient(CONFIG, { retry: false, claudeQuery: q.fn }).generate({ system: '', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (e: unknown) => e instanceof LlmError && e.kind === 'auth',
    )
  })

  it('reports an error result in the brain’s error kinds', async () => {
    const q = fakeQuery([init(), { type: 'result', subtype: 'success', is_error: true, result: 'Claude AI usage limit reached|1766300000' } as unknown as SDKMessage])
    await assert.rejects(
      createClient(CONFIG, { retry: false, claudeQuery: q.fn }).generate({ system: '', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (e: unknown) => e instanceof LlmError && e.kind === 'rate_limit' && !e.retryable,
    )
  })

  it('classifies Claude Code failures', () => {
    assert.equal(classifyClaudeCodeError('Invalid API key · Please run /login').kind, 'auth')
    assert.equal(classifyClaudeCodeError('Prompt is too long').kind, 'context_length')
    assert.equal(classifyClaudeCodeError('API Error: 529 Overloaded').kind, 'overloaded')
    assert.equal(classifyClaudeCodeError('API Error: 429 rate limit').retryable, true)
    for (const text of ["You've hit your session limit · resets 3am", "You've hit your limit", "You're out of extra usage", 'Credit balance is too low']) {
      const e = classifyClaudeCodeError(text)
      assert.equal(e.kind, 'rate_limit', text)
      assert.equal(e.retryable, false, text)
    }
    // what Claude Code printed last is shown, and does not decide the kind
    const crash = classifyClaudeCodeError('spawn claude EAGAIN', 'oauth token refreshed')
    assert.equal(crash.kind, 'server')
    assert.equal(crash.retryable, true)
    assert.match(crash.message, /oauth token refreshed/)
    assert.equal(classifyClaudeCodeError('spawn claude ENOENT').kind, 'bad_request')
  })

  it('does not wait out the usage window inside Claude Code', async () => {
    const waiting = { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 3_600_000, error_status: 429, error: 'rate_limit', usage_limit: { resets_at: 1_798_000_000 } } as unknown as SDKMessage
    const q = fakeQuery([init(), waiting, ...toolTurn(['{}'])])
    await assert.rejects(
      createClient(CONFIG, { retry: false, claudeQuery: q.fn }).generate({ system: '', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }] }] }),
      (e: unknown) => e instanceof LlmError && e.kind === 'rate_limit' && !e.retryable,
    )
    assert.ok(q.closed())
  })

  it('keeps Claude Code from falling back, compacting or shortening the cache on its own', () => {
    const env = childEnv({})
    assert.equal(env.CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK, '1')
    assert.equal(env.DISABLE_AUTO_COMPACT, '1')
    assert.equal(env.CLAUDE_CODE_PROMPT_CACHE_TTL, '1h')
  })

  it('replays earlier turns as one block per message, results under their tool names, pictures after their block', () => {
    const picture = { label: 'map', mediaType: 'image/png' as const, data: 'AAAA' }
    const messages: Message[] = [
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }, { type: 'tool_call', id: 't1', name: 'say', input: { message: 'hi' } }] },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: 't1', content: 'said', isError: true, images: [picture] }] },
    ]
    const { content, replayed } = promptContent(messages)
    assert.ok(replayed)
    assert.deepEqual(content, [
      { type: 'text', text: '[user]\ngo', cache_control: { type: 'ephemeral', ttl: '1h' } },
      { type: 'text', text: '[assistant]\nok\n<tool_call tool="mcp__brain__say" id="t1">{"message":"hi"}</tool_call>' },
      { type: 'text', text: '[user]\n<tool_result tool="mcp__brain__say" id="t1" error="true">\nsaid\n(picture: map)\n</tool_result>' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
    ])
  })

  it('marks for the prompt cache where the call before ended', () => {
    const text = (role: 'user' | 'assistant', t: string): Message => ({ role, content: [{ type: 'text', text: t }] })
    const earlier = [text('user', 'a'), text('assistant', 'b'), text('user', 'c')]
    const marks = (messages: Message[]) => promptContent(messages).content.flatMap((b, i) => (b.cache_control ? [[i, b.cache_control]] : []))
    assert.deepEqual(marks([...earlier, text('assistant', 'd'), text('user', 'e')]), [[2, { type: 'ephemeral', ttl: '1h' }]])
    assert.equal(promptContent(earlier).content.length - 1, 2)
    assert.equal(childEnv({}).ENABLE_PROMPT_CACHING_1H, '1')
  })

  it('keeps API keys and cloud switches out of the Claude Code environment', () => {
    process.env.ANTHROPIC_API_KEY = 'sk-ant-should-not-pass'
    try {
      const env = childEnv({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: '8000' })
      assert.equal(env.ANTHROPIC_API_KEY, undefined)
      assert.equal(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS, '8000')
    } finally {
      delete process.env.ANTHROPIC_API_KEY
    }
  })

  it('extracts input_transformations from message_start (omits when empty or absent)', async () => {
    const q1 = fakeQuery([
      init(),
      event({
        type: 'message_start',
        message: {
          model: 'claude-sonnet-test',
          usage: { input_tokens: 10, output_tokens: 1 },
          input_transformations: [
            { type: 'thinking_dropped', path: 'messages.2.content.0', reason: 'prefix_binding_mismatch' },
            { path: 'missing-type' },
          ],
        },
      }),
      event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'ok' } }),
      event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } }),
      event({ type: 'message_stop' }),
    ])
    const r1 = await createClient(CONFIG, { retry: false, claudeQuery: q1.fn }).generate({ system: '', tools: [], messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
    assert.deepEqual(r1.inputTransformations, [
      { type: 'thinking_dropped', path: 'messages.2.content.0', reason: 'prefix_binding_mismatch' },
    ])

    const q2 = fakeQuery([init(), ...toolTurn(['{"message":"hi"}'])])
    const r2 = await createClient(CONFIG, { retry: false, claudeQuery: q2.fn }).generate({ system: '', tools: TOOLS, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })
    assert.equal(r2.inputTransformations, undefined)
  })

  it('stores a Claude Code provider without an address or key', () => {
    const p = sanitizeProvider({ id: 'cc', kind: 'claude-code', baseUrl: 'ignored', apiKey: 'ignored', models: [{ id: 'm1', name: 'sonnet' }] })
    assert.equal(p.baseUrl, '')
    assert.equal(p.apiKey, '')
    assert.equal(p.models[0]?.name, 'sonnet')
  })
})
