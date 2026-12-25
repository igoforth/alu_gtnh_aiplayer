// What the tests of the model interfaces share: a mock model service for a whole describe, a request to send, and how a
// failure is checked. The messages are built with user, assistant, toolCall and toolResult of helpers.ts.

import assert from 'node:assert/strict'
import { afterAll, beforeAll, beforeEach } from 'vitest'
import { LlmError } from '../src/llm/index.ts'
import type { GenerateRequest, Message, ToolSpec } from '../src/llm/index.ts'
import { assistant, toolCall, toolResult, user } from './helpers.ts'
import { MockLlm } from './mock-llm.ts'

export const SAY: ToolSpec = { name: 'say', description: 'Say something', inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] } }
export const GO_TO: ToolSpec = { name: 'go_to', description: 'Walk', inputSchema: { type: 'object', properties: { x: { type: 'integer' } } } }

/** A request with these messages, or with this one text of the user, from a bot with the tools say and go_to. */
export function request(messages: Message[] | string, extra: Partial<GenerateRequest> = {}): GenerateRequest {
  return { system: 'You are a test bot.', messages: typeof messages === 'string' ? [user(messages)] : messages, tools: [SAY, GO_TO], ...extra }
}

/** The mock model service of a describe: every test finds it without requests and without a script. */
export function mockLlm(): MockLlm {
  const llm = new MockLlm()
  beforeAll(async () => {
    await llm.start()
  })
  afterAll(() => llm.stop())
  beforeEach(() => {
    llm.requests.length = 0
    llm.rejected.length = 0
    llm.modelListRequests.length = 0
    llm.clearScript()
  })
  return llm
}

type Failure = Partial<Pick<LlmError, 'kind' | 'retryable' | 'status' | 'retryAfterMs'>>

/** The call fails with an LlmError that has these properties and a message like this one. */
export async function fails(call: Promise<unknown>, expected: Failure, message = /(?:)/): Promise<LlmError> {
  const e = await call.then(() => assert.fail('expected the call to fail'), (error: unknown) => error)
  assert.ok(e instanceof LlmError, `expected LlmError, got ${String(e)}`)
  assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, e[key as keyof Failure]])), expected, e.message)
  assert.match(e.message, message)
  return e
}

/** A conversation in which a search found the tool dig_blocks; the result says so in this text. */
export const foundBySearch = (callId: string, text: string): Message[] => [
  user('dig there'),
  assistant(toolCall(callId, 'say', { message: 'looking' })),
  user(toolResult(callId, text, { toolReferences: ['dig_blocks'] })),
]
