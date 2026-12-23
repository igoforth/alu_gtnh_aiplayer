import assert from 'node:assert/strict'
import { it } from 'vitest'
import { createClient } from '../src/llm/index.ts'
import { makeAgent, reply, told } from './agent-harness.ts'
import { anthropicConfig, openaiConfig, waitFor } from './helpers.ts'
import { MockLlm } from './mock-llm.ts'

for (const api of ['openai', 'anthropic'] as const) {
  for (const line of ['work', 'helper'] as const) {
    it(`${line} can finish at the step limit through an auto-only ${api} provider`, async (t) => {
      const server = new MockLlm()
      await server.start()
      t.onTestFinished(() => server.stop())
      server.enqueue(({ body }) => {
        const choice = api === 'openai' ? body.tool_choice : body.tool_choice?.type
        return choice === undefined || choice === 'auto'
          ? { text: 'Closing report received.' }
          : { status: 400, errorMessage: 'Only auto tool choice is supported.' }
      })

      const h = makeAgent({ settings: { maxSteps: 1 }, helper: true, helperSteps: 1 })
      t.onTestFinished(async () => { await h.agent.stop(); h.cleanup() })
      const client = createClient(api === 'openai' ? openaiConfig(server.openaiBaseUrl) : anthropicConfig(server.anthropicBaseUrl))
      const model = line === 'work' ? h.llm : h.helper!
      model.enqueue(reply('', [{ name: 'get_status' }]), req => client.generate(req))

      if (line === 'work') h.agent.handleEvent(told('Check the status.'))
      else h.agent.helpers.access('talk').start('Check the status.')
      await waitFor('closing request reached provider', () => server.requests.length > 0)
      const { tools, tool_choice } = server.requests[0]!.body
      assert.ok(Array.isArray(tools) && tools.length > 0, 'closing request must carry the tool list')
      assert.equal(tool_choice, undefined)
      await waitFor('closing report reached talk line', () => h.talk.requests.some((_, index) => h.talk.lastUserText(index).includes('Closing report received.')))
      assert.equal(model.requests.length, 2)
    })
  }
}
