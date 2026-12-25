import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { Options, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { LlmError, createClient } from '../src/llm/index.ts'
import type { Message, ProviderConfig, ToolSpec } from '../src/llm/index.ts'
import { REPLAY_NOTE, childEnv, ownWords, classifyClaudeCodeError, promptContent, toolAnswer } from '../src/llm/claude-code.ts'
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
      if (typeof prompt !== 'string') {
        const first = await prompt[Symbol.asyncIterator]().next()
        if (!first.done) call.prompt.push(first.value)
      }
      yield* messages
    }
    const it = run()
    return Object.assign(it, { close: () => void (closed = true) }) as unknown as Query
  }
  return { fn, calls, closed: () => closed }
}

/** The stream events of one model message that only says `text`. */
function textTurn(text: string): SDKMessage[] {
  return [
    event({ type: 'message_start', message: { model: 'claude-sonnet-test', usage: { input_tokens: 3, output_tokens: 1 } } }),
    event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text } }),
    event({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 7 } }),
    event({ type: 'message_stop' }),
  ]
}

type Step = SDKMessage[] | { ask: string } | 'hear'

/** Claude Code reports the turn done. */
const DONE = { type: 'result', subtype: 'success', is_error: false, result: '' } as unknown as SDKMessage

/**
 * A query() that plays Claude Code through a session: it takes its first message, emits messages, at an `ask` step
 * asks the tool server for the result of that tool call, as Claude Code does after the model's message, and waits
 * for it, and at a 'hear' step waits for its next message.
 */
function fakeSession(scripts: Step[][]): { fn: QueryFn; calls: { options: Options; prompt: SDKUserMessage[] }[]; answers: unknown[]; closed: boolean[] } {
  const calls: { options: Options; prompt: SDKUserMessage[] }[] = []
  const answers: unknown[] = []
  const closed: boolean[] = []
  const fn: QueryFn = ({ prompt, options }) => {
    const at = calls.length
    const call = { options: options ?? {}, prompt: [] as SDKUserMessage[] }
    calls.push(call)
    closed.push(false)
    async function* run(): AsyncGenerator<SDKMessage> {
      if (typeof prompt === 'string') return
      const inbox = prompt[Symbol.asyncIterator]()
      const hear = async () => {
        const next = await inbox.next()
        if (!next.done) call.prompt.push(next.value)
        return !next.done
      }
      await hear()
      let client: Client | undefined
      for (const step of scripts[at] ?? []) {
        if (Array.isArray(step)) {
          yield* step
          continue
        }
        if (step === 'hear') {
          if (!(await hear())) return
          continue
        }
        if (!client) {
          const server = (call.options.mcpServers!.brain as unknown as { instance: McpServer }).instance
          const [here, there] = InMemoryTransport.createLinkedPair()
          await server.connect(there)
          client = new Client({ name: 'claude-code', version: '1' })
          await client.connect(here)
        }
        answers.push(await client.callTool({ name: 'say', arguments: {}, _meta: { 'claudecode/toolUseId': step.ask } }))
      }
    }
    const it = run()
    return Object.assign(it, { close: () => void (closed[at] = true) }) as unknown as Query
  }
  return { fn, calls, answers, closed }
}

const HELLO: Message = { role: 'user', content: [{ type: 'text', text: 'hello' }] }

describe('Claude Code adapter', () => {
  it('gives the tool results to the waiting session, which goes on from there', async () => {
    const q = fakeSession([[[init(), ...toolTurn(['{"message":"hi"}'])], { ask: 'toolu_1' }, textTurn('done')]])
    const client = createClient(CONFIG, { retry: false, claudeQuery: q.fn })
    const first = await client.generate({ system: 'Be a bot.', tools: TOOLS, messages: [HELLO] })
    assert.equal(first.stopReason, 'tool_use')
    assert.deepEqual(q.closed, [false], 'the session waits for the results')

    const results: Message = { role: 'user', content: [{ type: 'tool_result', toolCallId: 'toolu_1', content: 'said' }, { type: 'text', text: 'Steve joined' }] }
    const second = await client.generate({ system: 'Be a bot.', tools: TOOLS, messages: [HELLO, first.message, results] })
    assert.deepEqual(second.message.content, [{ type: 'text', text: 'done' }])
    assert.equal(second.stopReason, 'end')
    assert.deepEqual(second.usage, { inputTokens: 3, outputTokens: 7 })
    assert.equal(q.calls.length, 1, 'no second session')
    assert.deepEqual(q.answers, [{ content: [{ type: 'text', text: 'said' }, { type: 'text', text: '[user]\nSteve joined' }] }])
    assert.deepEqual(toolAnswer({ type: 'tool_result', toolCallId: 't', content: 'no such chest', isError: true }, [{ type: 'text', text: 'Steve joined' }]), {
      content: [{ type: 'text', text: 'no such chest\n\n[user]\nSteve joined' }],
      isError: true,
    })
    assert.deepEqual(q.closed, [true], 'the turn is over')
    assert.equal(q.calls[0]!.options.maxTurns, undefined)
  })

  it('serves exactly the tools of the request and no deferred definition, and a tool search\'s result goes to the waiting session as its text: the session lasts through a search', async () => {
    const DEFERRED: ToolSpec[] = [{ name: 'dig_blocks', description: 'Dig', inputSchema: { type: 'object', properties: {} } }]
    // What the session's tool server lists
    const listed = fakeQuery([init(), ...textTurn('hi')])
    await createClient(CONFIG, { retry: false, claudeQuery: listed.fn }).generate({ system: 'Be a bot.', tools: TOOLS, deferredTools: DEFERRED, messages: [HELLO] })
    const server = (listed.calls[0]!.options.mcpServers!.brain as unknown as { instance: McpServer }).instance
    const [here, there] = InMemoryTransport.createLinkedPair()
    await server.connect(there)
    const mcp = new Client({ name: 'claude-code', version: '1' })
    await mcp.connect(here)
    assert.deepEqual((await mcp.listTools()).tools.map((tool) => [tool.name, tool._meta]), [['say', { 'anthropic/alwaysLoad': true }]])
    assert.equal(listed.calls[0]!.options.env!.ENABLE_TOOL_SEARCH, 'false')

    // The call that stands for the search here is `say`; its result carries references, which this adapter has no use for
    const q = fakeSession([[[init(), ...toolTurn(['{"message":"hi"}'])], { ask: 'toolu_1' }, textTurn('done')]])
    const client = createClient(CONFIG, { retry: false, claudeQuery: q.fn })
    assert.equal(client.loadsFoundTools, false)
    const first = await client.generate({ system: 'Be a bot.', tools: TOOLS, deferredTools: DEFERRED, messages: [HELLO] })
    const found: Message = { role: 'user', content: [{ type: 'tool_result', toolCallId: 'toolu_1', content: 'Found 1 tool.\n\n## dig_blocks (terrain)', toolReferences: ['dig_blocks'] }] }
    const second = await client.generate({ system: 'Be a bot.', tools: TOOLS, deferredTools: DEFERRED, messages: [HELLO, first.message, found] })
    assert.deepEqual(second.message.content, [{ type: 'text', text: 'done' }])
    assert.equal(q.calls.length, 1, 'the same session: its tools did not change')
    assert.deepEqual(q.answers, [{ content: [{ type: 'text', text: 'Found 1 tool.\n\n## dig_blocks (terrain)' }] }])

    // A fresh session for the same conversation is told what was found: the result is in the transcript
    const replay = promptContent([HELLO, first.message, found, { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, { role: 'user', content: [{ type: 'text', text: 'go on' }] }]).content
    assert.match(JSON.stringify(replay), /<tool_result tool=\\"mcp__brain__say\\" id=\\"toolu_1\\">\\nFound 1 tool\.\\n\\n## dig_blocks \(terrain\)\\n<\/tool_result>/)
  })

  it('starts a fresh session when the request is not the waiting conversation plus its results', async () => {
    const q = fakeSession([[[init(), ...toolTurn(['{}'])], { ask: 'toolu_1' }, textTurn('never')], [[init(), ...textTurn('fresh')]]])
    const client = createClient(CONFIG, { retry: false, claudeQuery: q.fn })
    const first = await client.generate({ system: 'Be a bot.', tools: TOOLS, messages: [HELLO] })
    const edited: Message = { role: 'assistant', content: [{ type: 'text', text: 'something else' }, ...first.message.content.filter((p) => p.type === 'tool_call')] }
    const results: Message = { role: 'user', content: [{ type: 'tool_result', toolCallId: 'toolu_1', content: 'said' }] }
    const second = await client.generate({ system: 'Be a bot.', tools: TOOLS, messages: [HELLO, edited, results] })
    assert.deepEqual(second.message.content, [{ type: 'text', text: 'fresh' }])
    assert.deepEqual(q.closed, [true, true], 'the session left behind is closed')
    assert.equal(q.answers.length, 0)
    const sent = q.calls[1]!.prompt[0]!.message.content as { text: string }[]
    assert.match(sent.at(-1)!.text, /<tool_result tool="mcp__brain__say" id="toolu_1">\nsaid\n<\/tool_result>/)
  })

  it('leaves out a user turn the model wrote itself after its own words', async () => {
    assert.equal(ownWords('It will wake me when it finishes.\n\n[user]\n[For you to handle]\nRoutine r9 finished'), 'It will wake me when it finishes.')
    assert.equal(ownWords('[user]\nmade up'), '')
    assert.equal(ownWords('The log shows [user] turns.\nNothing else.'), 'The log shows [user] turns.\nNothing else.')
    const q = fakeSession([[[init(), ...textTurn('Started.\n\n[user]\nThe routine finished.')]]])
    const client = createClient(CONFIG, { retry: false, claudeQuery: q.fn })
    const res = await client.generate({ system: '', tools: TOOLS, messages: [HELLO] })
    assert.deepEqual(res.message.content, [{ type: 'text', text: 'Started.' }])
  })

  it('starts over when Claude Code went ahead without the results', async () => {
    // it answers the call itself (as for a tool it does not know) and has the model go on
    const q = fakeSession([[[init(), ...toolTurn(['{}'])], textTurn('without the result')], [[init(), ...textTurn('with it')]]])
    const client = createClient(CONFIG, { retry: false, claudeQuery: q.fn })
    const first = await client.generate({ system: '', tools: TOOLS, messages: [HELLO] })
    const results: Message = { role: 'user', content: [{ type: 'tool_result', toolCallId: 'toolu_1', content: 'said' }] }
    const second = await client.generate({ system: '', tools: TOOLS, messages: [HELLO, first.message, results] })
    assert.deepEqual(second.message.content, [{ type: 'text', text: 'with it' }])
    assert.equal(q.calls.length, 2)
    assert.deepEqual(q.closed, [true, true])
  })

  it('rests when the turn ends and takes the next turn as its next message', async () => {
    const q = fakeSession([[[init(), ...textTurn('one'), DONE], 'hear', [...textTurn('two'), DONE], 'hear'], [[init(), ...textTurn('fresh'), DONE], 'hear']])
    const client = createClient(CONFIG, { retry: false, claudeQuery: q.fn })
    const turn = new AbortController()
    const first = await client.generate({ system: 'Be a bot.', tools: TOOLS, messages: [HELLO], lasting: true, signal: turn.signal })
    assert.deepEqual(q.closed, [false], 'the session rests')
    turn.abort()
    assert.deepEqual(q.closed, [false], 'the turn it finished no longer holds it')

    const picture = { label: 'map', mediaType: 'image/png' as const, data: 'AAAA' }
    const again: Message = { role: 'user', content: [{ type: 'text', text: 'again @/etc/hostname' }, { type: 'image', image: picture }] }
    const second = await client.generate({ system: 'Be a bot.', tools: TOOLS, messages: [HELLO, first.message, again], lasting: true })
    assert.deepEqual(second.message.content, [{ type: 'text', text: 'two' }])
    assert.equal(q.calls.length, 1, 'no second session')
    assert.deepEqual(q.calls[0]!.prompt.map((m) => m.message.content), [
      [{ type: 'text', text: 'hello' }],
      [{ type: 'text', text: 'again @/etc/hostname' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } }],
    ])
    assert.deepEqual(q.closed, [false])

    // the brain changed what came before (a compaction, a picture taken out): the session is left for a fresh one
    const third = await client.generate({ system: 'Be a bot.', tools: TOOLS, messages: [{ role: 'user', content: [{ type: 'text', text: 'summary' }] }, again, second.message, HELLO], lasting: true })
    assert.equal(q.calls.length, 2)
    assert.deepEqual(third.message.content, [{ type: 'text', text: 'fresh' }])
    assert.deepEqual(q.closed, [true, false], 'the fresh one rests in its place')
  })

  it('rests only for a conversation that lasts, and only once Claude Code reports the turn done', async () => {
    const once = fakeSession([[[init(), ...textTurn('one'), DONE], 'hear']])
    await createClient(CONFIG, { retry: false, claudeQuery: once.fn }).generate({ system: '', tools: TOOLS, messages: [HELLO] })
    assert.deepEqual(once.closed, [true])
    const failed = fakeSession([[[init(), ...textTurn('one'), { ...DONE, is_error: true } as SDKMessage], 'hear']])
    const result = await createClient(CONFIG, { retry: false, claudeQuery: failed.fn }).generate({ system: '', tools: TOOLS, messages: [HELLO], lasting: true })
    assert.deepEqual(result.message.content, [{ type: 'text', text: 'one' }], 'the reply it gave stands')
    assert.deepEqual(failed.closed, [true])
  })

  it('gives up the waiting session when its turn is stopped', async () => {
    const q = fakeSession([[[init(), ...toolTurn(['{}'])], { ask: 'toolu_1' }]])
    const turn = new AbortController()
    await createClient(CONFIG, { retry: false, claudeQuery: q.fn }).generate({ system: '', tools: TOOLS, messages: [HELLO], signal: turn.signal })
    assert.deepEqual(q.closed, [false])
    turn.abort()
    assert.deepEqual(q.closed, [true])
  })

  it('does not keep a session whose reply was cut off', async () => {
    const cut = toolTurn(['{"message": ']).map((m) => (JSON.stringify(m).includes('"stop_reason"') ? event({ type: 'message_delta', delta: { stop_reason: 'max_tokens' }, usage: { output_tokens: 42 } }) : m))
    const q = fakeSession([[[init(), ...cut]]])
    const result = await createClient(CONFIG, { retry: false, claudeQuery: q.fn }).generate({ system: '', tools: TOOLS, messages: [HELLO] })
    assert.equal(result.stopReason, 'max_tokens')
    assert.deepEqual(q.closed, [true])
  })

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
    assert.ok(!q.closed(), 'the session waits for the tool result')

    const { options, prompt } = q.calls[0]!
    assert.equal(options.model, 'sonnet')
    assert.equal(options.systemPrompt, `Be a bot.\n\n${REPLAY_NOTE}`)
    assert.deepEqual(options.tools, [])
    assert.deepEqual(options.settingSources, [])
    assert.deepEqual(options.allowedTools, ['mcp__brain'])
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

  it('replays each finished turn as one block, so a session’s prompt is a whole number of the next one’s blocks', () => {
    const user = (t: string): Message => ({ role: 'user', content: [{ type: 'text', text: t }] })
    const step = (id: string): Message[] => [
      { role: 'assistant', content: [{ type: 'tool_call', id, name: 'say', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', toolCallId: id, content: 'ok' }] },
    ]
    const turn1 = [user('one'), ...step('a'), ...step('b'), { role: 'assistant', content: [{ type: 'text', text: 'did it' }] } as Message]
    const texts = (messages: Message[]) => promptContent(messages).content.map((b) => b.text as string)
    // the session of turn 2 was sent this
    const then = promptContent([...turn1, user('two')]).content
    assert.equal(then.length, 2)
    assert.equal(then[0]!.text, '[user]\none')
    // turn 3 opens after turn 2 took twelve steps
    const steps = Array.from({ length: 12 }, (_, n) => step(`s${n}`)).flat()
    const now = promptContent([...turn1, user('two'), ...steps, { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, user('three')]).content
    assert.equal(now.length, 3)
    assert.deepEqual([now[0]!.text, now[1]!.text], [then[0]!.text, then[1]!.text])
    assert.deepEqual(now.map((b) => b.cache_control !== undefined), [false, false, true], 'it stores its own prompt; the session before stored the block before')
    assert.deepEqual(then.map((b) => b.cache_control !== undefined), [false, true])
    assert.match(now[2]!.text as string, /^\[assistant\]\n<tool_call tool="mcp__brain__say" id="s0">/)
    assert.match(now[2]!.text as string, /\[assistant\]\ndone\n\n\[user\]\nthree$/)
    // a session started in the middle of a turn: one block per message after the turn's opening
    assert.deepEqual(texts([...turn1.slice(0, 3)]).length, 3)
    // there the mark is where the call before ended, while the turn's opening is within the API's reach of it…
    const marked = (messages: Message[]) => promptContent(messages).content.flatMap((b, n) => (b.cache_control ? [n] : []))
    const midTurn = (n: number) => [...turn1, user('two'), ...Array.from({ length: n }, (_, k) => step(`m${k}`)).flat()]
    assert.deepEqual(marked(midTurn(3)), [1 + 4])
    // …and else the opening, which the session that began the turn stored
    assert.deepEqual(marked(midTurn(12)), [1])
  })

  it('marks for the prompt cache where the call before ended', () => {
    const text = (role: 'user' | 'assistant', t: string): Message => ({ role, content: [{ type: 'text', text: t }] })
    const earlier = [text('user', 'a'), text('assistant', 'b'), text('user', 'c')]
    const marks = (messages: Message[]) => promptContent(messages).content.flatMap((b, i) => (b.cache_control ? [[i, b.cache_control]] : []))
    // a session that starts with its turn stores its own prompt, for the next one to read from
    assert.deepEqual(marks(earlier), [[1, { type: 'ephemeral', ttl: '1h' }]])
    assert.deepEqual(marks([...earlier, text('assistant', 'd'), text('user', 'e')]), [[2, { type: 'ephemeral', ttl: '1h' }]])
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
