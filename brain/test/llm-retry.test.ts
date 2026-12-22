import assert from 'node:assert/strict'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'
import { LlmError, createClient, testConnection } from '../src/llm/index.ts'
import type { UsageRecord } from '../src/llm/index.ts'
import { anthropicConfig, openaiConfig, user } from './helpers.ts'
import { MockLlm } from './mock-llm.ts'

const REQ = { system: 's', messages: [user('hi')], tools: [] }

describe('retries, usage callback, testing the connection', () => {
  const llm = new MockLlm()
  beforeAll(async () => {
    await llm.start()
  })
  afterAll(() => llm.stop())
  beforeEach(() => {
    llm.requests.length = 0
  })

  it('The API recovers after being overloaded twice: the caller gets the result, with three requests in all', async () => {
    llm.enqueue({ status: 529, errorType: 'overloaded_error' }, { status: 529, errorType: 'overloaded_error' }, { text: 'finally' })
    const client = createClient(anthropicConfig(llm.anthropicBaseUrl), { retry: { baseDelayMs: 5, maxDelayMs: 20 } })
    const result = await client.generate(REQ)
    assert.deepEqual(result.message.content, [{ type: 'text', text: 'finally' }])
    assert.equal(llm.requests.length, 3)
  })

  it("Failed authentication isn't retried: only one request", async () => {
    llm.enqueue({ status: 401, errorMessage: 'bad key' }, { text: 'should not be reached' })
    const client = createClient(openaiConfig(llm.openaiBaseUrl), { retry: { baseDelayMs: 5 } })
    await assert.rejects(client.generate(REQ), (e: unknown) => e instanceof LlmError && e.kind === 'auth')
    assert.equal(llm.requests.length, 1)
    // Clear the script entry that wasn't used
    await createClient(openaiConfig(llm.openaiBaseUrl), { retry: false }).generate(REQ)
  })

  it('When it keeps failing it gives up after maxAttempts and hands the last error to the caller', async () => {
    llm.enqueue({ status: 500 }, { status: 500 }, { status: 500 })
    const client = createClient(openaiConfig(llm.openaiBaseUrl), { retry: { maxAttempts: 3, baseDelayMs: 5 } })
    await assert.rejects(client.generate(REQ), (e: unknown) => e instanceof LlmError && e.kind === 'server')
    assert.equal(llm.requests.length, 3)
  })

  it('When the server gave Retry-After it waits at least that long', async () => {
    llm.enqueue({ status: 429, headers: { 'retry-after': '2' } }, { text: 'ok' })
    const waits: number[] = []
    const client = createClient(openaiConfig(llm.openaiBaseUrl), {
      retry: {
        baseDelayMs: 5,
        sleep: async (ms) => {
          waits.push(ms)
        },
      },
    })
    await client.generate(REQ)
    assert.equal(waits.length, 1)
    assert.ok(waits[0]! >= 2000, `waited ${waits[0]} ms`)
  })

  it('Interrupted by an AbortSignal while waiting to retry, it ends at once with aborted and makes no more requests', async () => {
    llm.enqueue({ status: 503 }, { text: 'should not be reached' })
    const client = createClient(openaiConfig(llm.openaiBaseUrl), { retry: { baseDelayMs: 60_000, maxDelayMs: 60_000 } })
    const ctl = new AbortController()
    const started = Date.now()
    setTimeout(() => ctl.abort(), 50)
    await assert.rejects(client.generate({ ...REQ, signal: ctl.signal }), (e: unknown) => e instanceof LlmError && e.kind === 'aborted')
    assert.ok(Date.now() - started < 2000)
    assert.equal(llm.requests.length, 1)
    await createClient(openaiConfig(llm.openaiBaseUrl), { retry: false }).generate(REQ)
  })

  it('Timeouts are retried as usual; a call that said "don\'t retry timeouts" (the kind that writes handoff notes) makes only one request, while other retryable errors are still retried', async () => {
    // The model's timeout is 60 ms and the API answers after 400 ms: every try times out
    const slow = { text: 'too late', delayMs: 400 }
    const client = (kind: 'openai' | 'anthropic') =>
      createClient(kind === 'openai' ? openaiConfig(llm.openaiBaseUrl, { timeoutMs: 60 }) : anthropicConfig(llm.anthropicBaseUrl, { timeoutMs: 60 }), { retry: { baseDelayMs: 5, maxDelayMs: 10, maxAttempts: 3 } })
    llm.enqueue(slow, slow, slow)
    await assert.rejects(client('openai').generate(REQ), (e: unknown) => e instanceof LlmError && e.kind === 'timeout' && e.message === 'no response within 60 ms')
    assert.equal(llm.requests.length, 3)

    llm.requests.length = 0
    llm.enqueue(slow, { text: 'never asked' })
    await assert.rejects(client('anthropic').generate({ ...REQ, noRetryOnTimeout: true }), (e: unknown) => e instanceof LlmError && e.kind === 'timeout')
    assert.equal(llm.requests.length, 1)

    // A call that says "no retries on timeout" still retries when it meets an overload
    await new Promise((r) => setTimeout(r, 450))
    llm.requests.length = 0
    llm.clearScript()
    llm.enqueue({ status: 529, errorType: 'overloaded_error' }, { text: 'ok now' })
    const result = await client('anthropic').generate({ ...REQ, noRetryOnTimeout: true })
    assert.deepEqual([result.message.content, llm.requests.length], [[{ type: 'text', text: 'ok now' }], 2])
  })

  it('This call asks to "wait at least this long" (the kind that writes handoff notes): used when the model\'s configured timeout is shorter, while a longer one stays; when the wait is longer than fetch\'s own five minutes, a connector without a limit is used', async () => {
    // The model's timeout is 60 ms and the API answers after 300 ms: normally a timeout; this call asks to wait at
    // least 2 seconds, so it gets the answer
    llm.enqueue({ text: 'slow but fine', delayMs: 300 })
    const short = createClient(openaiConfig(llm.openaiBaseUrl, { timeoutMs: 60 }), { retry: { maxAttempts: 1 } })
    assert.deepEqual((await short.generate({ ...REQ, minTimeoutMs: 2000 })).message.content, [{ type: 'text', text: 'slow but fine' }])
    // The 2 seconds configured for the model are longer than the 60 ms this call asks for: wait as configured
    llm.enqueue({ text: 'also fine', delayMs: 300 })
    const long = createClient(anthropicConfig(llm.anthropicBaseUrl, { timeoutMs: 2000 }), { retry: { maxAttempts: 1 } })
    assert.deepEqual((await long.generate({ ...REQ, minTimeoutMs: 60 })).message.content, [{ type: 'text', text: 'also fine' }])

    // See which connector the request uses: normally none (the global one, which waits only five minutes for response
    // headers); one that may wait twenty minutes has one without that limit
    const seen: unknown[] = []
    const spy: typeof fetch = (url, init) => {
      seen.push((init as { dispatcher?: unknown } | undefined)?.dispatcher)
      return fetch(url, init)
    }
    llm.enqueue({ text: 'a' }, { text: 'b' })
    const watched = createClient(openaiConfig(llm.openaiBaseUrl), { fetch: spy })
    await watched.generate(REQ)
    await watched.generate({ ...REQ, minTimeoutMs: 20 * 60_000 })
    assert.equal(seen[0], undefined)
    const usual = (globalThis as unknown as Record<symbol, object>)[Symbol.for('undici.globalDispatcher.1')]!
    assert.ok(typeof seen[1] === 'object' && seen[1] !== null && seen[1] !== usual && seen[1].constructor === usual.constructor, 'a dispatcher of its own, of the same kind as the global one')
  })

  it("The usage of every successful call goes to the callback; failed attempts don't count", async () => {
    llm.enqueue({ status: 500 }, { text: 'a', usage: { input: 300, output: 12 } })
    const records: UsageRecord[] = []
    const client = createClient(openaiConfig(llm.openaiBaseUrl), { retry: { baseDelayMs: 5 }, onUsage: (r) => records.push(r) })
    await client.generate(REQ)
    assert.equal(records.length, 1)
    assert.equal(records[0]!.providerId, 'oa')
    assert.equal(records[0]!.model, 'gpt-mock')
    assert.deepEqual(records[0]!.usage, { inputTokens: 300, outputTokens: 12 })
  })

  it('Testing the connection: when it works it returns the model name and the time it took', async () => {
    llm.enqueue({ text: 'pong' })
    const res = await testConnection(anthropicConfig(llm.anthropicBaseUrl))
    assert.equal(res.ok, true)
    assert.equal(res.model, 'claude-mock')
    assert.equal(res.reply, 'pong')
    assert.ok(res.durationMs >= 0)
    // The smallest request: without tools
    assert.equal(llm.requests[0]!.body.tools, undefined)
  })

  it('Testing the connection: with a wrong key it returns the reason, without throwing or retrying', async () => {
    llm.enqueue({ status: 401, errorMessage: 'Incorrect API key provided' })
    const res = await testConnection(openaiConfig(llm.openaiBaseUrl))
    assert.equal(res.ok, false)
    assert.equal(res.error?.kind, 'auth')
    assert.equal(res.error?.status, 401)
    assert.match(res.error?.message ?? '', /Incorrect API key/)
    assert.equal(llm.requests.length, 1)
  })

  it("The mock model service refuses tool calls and results that don't match, as a real API does (so a test fails when an adapter forgets to tidy them up)", async () => {
    const post = async (path: string, body: unknown) => {
      const res = await fetch(`http://127.0.0.1:${llm.port}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
      return { status: res.status, json: (await res.json()) as any }
    }
    // Anthropic: a tool was called and its result doesn't follow immediately
    const a = await post('/v1/messages', {
      model: 'm',
      max_tokens: 10,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'go' }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 'tu_1', name: 'say', input: {} }] },
        { role: 'user', content: [{ type: 'text', text: 'next' }] },
      ],
    })
    assert.equal(a.status, 400)
    assert.match(a.json.error.message, /tu_1 were found without tool_result/)
    // Anthropic: two user messages in a row
    const b = await post('/v1/messages', { model: 'm', max_tokens: 10, messages: [{ role: 'user', content: 'a' }, { role: 'user', content: 'b' }] })
    assert.match(b.json.error.message, /roles must alternate/)
    // OpenAI: no matching call before the tool message
    const c = await post('/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'hi' }, { role: 'tool', tool_call_id: 'call_x', content: 'r' }] })
    assert.equal(c.status, 400)
    assert.match(c.json.error.message, /must follow an assistant message with a matching tool_call/)
    assert.equal(llm.rejected.length, 3)
  })
})
