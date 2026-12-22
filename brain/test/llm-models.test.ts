// Asking a provider's API which models it has (used when filling in the model name on the panel). Against the mock
// model service: two wire formats, with and without an answer.

import assert from 'node:assert/strict'
import { afterAll, beforeAll, beforeEach, describe, it } from 'vitest'
import { listRemoteModels } from '../src/llm/index.ts'
import { anthropicConfig, freePort, openaiConfig } from './helpers.ts'
import { MockLlm } from './mock-llm.ts'

describe('fetching the list of models', () => {
  const llm = new MockLlm()
  beforeAll(async () => {
    await llm.start()
  })
  afterAll(() => llm.stop())
  beforeEach(() => {
    llm.modelList = [{ id: 'zeta-large' }, { id: 'alpha-mini', displayName: 'Alpha Mini' }, { id: 'zeta-large' }]
    llm.modelListRequests.length = 0
  })

  it('OpenAI-compatible: GET {address}/models with the key; the model names come back sorted by name without repeats', async () => {
    const res = await listRemoteModels(openaiConfig(llm.openaiBaseUrl, { model: '', extraHeaders: { 'x-team': 'gtnh' } }))
    assert.deepEqual(res, { ok: true, models: [{ id: 'alpha-mini' }, { id: 'zeta-large' }] })
    assert.equal(llm.modelListRequests.length, 1)
    const sent = llm.modelListRequests[0]!
    assert.equal(sent.path, '/v1/models')
    assert.equal(sent.headers.authorization, 'Bearer sk-test-openai-1234')
    assert.equal(sent.headers['x-team'], 'gtnh')
  })

  it('Anthropic-compatible: GET {address}/v1/models with the key in x-api-key (or as Bearer when set so); the display names the API gives come along', async () => {
    const res = await listRemoteModels(anthropicConfig(llm.anthropicBaseUrl, { model: '' }))
    assert.deepEqual(res, { ok: true, models: [{ id: 'alpha-mini', label: 'Alpha Mini' }, { id: 'zeta-large' }] })
    const sent = llm.modelListRequests[0]!
    assert.equal(sent.path, '/v1/models')
    assert.deepEqual([sent.headers['x-api-key'], sent.headers['anthropic-version'], sent.headers.authorization], ['sk-ant-test-5678', '2023-06-01', undefined])

    await listRemoteModels(anthropicConfig(llm.anthropicBaseUrl, { model: '', options: { authStyle: 'bearer' } }))
    assert.deepEqual([llm.modelListRequests[1]!.headers['x-api-key'], llm.modelListRequests[1]!.headers.authorization], [undefined, 'Bearer sk-ant-test-5678'])
  })

  it("A failure doesn't throw but says why: wrong key, the API doesn't have this feature, the answer isn't a list of models, can't connect", async () => {
    llm.modelList = { status: 401, message: 'Incorrect API key provided' }
    const denied = await listRemoteModels(openaiConfig(llm.openaiBaseUrl))
    assert.deepEqual([denied.ok, denied.error?.kind, denied.error?.status, denied.models], [false, 'auth', 401, undefined])
    assert.match(denied.error!.message, /Incorrect API key provided/)

    // Third-party gateways often don't have this endpoint
    llm.modelList = { status: 404, message: 'no route GET /v1/models' }
    const missing = await listRemoteModels(anthropicConfig(llm.anthropicBaseUrl))
    assert.deepEqual([missing.ok, missing.error?.status], [false, 404])

    llm.modelList = { status: 200, message: '', rawBody: '{"hello":"world"}' }
    const odd = await listRemoteModels(openaiConfig(llm.openaiBaseUrl))
    assert.deepEqual([odd.ok, odd.error?.kind], [false, 'server'])
    llm.modelList = { status: 200, message: '', rawBody: '<html>login</html>' }
    assert.equal((await listRemoteModels(openaiConfig(llm.openaiBaseUrl))).ok, false)

    const nobody = await listRemoteModels(openaiConfig(`http://127.0.0.1:${await freePort()}/v1`))
    assert.deepEqual([nobody.ok, nobody.error?.kind], [false, 'network'])
  })
})
