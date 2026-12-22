// The system prompt stays fixed through a conversation (agent/shown.ts): when memory, manuals or base methods change,
// the prompt cache must stay valid, and the changes are written at the start of the next turn.

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { dropOldStates } from '../src/agent/compaction.ts'
import { lineCalls, llmDown, makeAgent, told } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { waitFor } from './helpers.ts'

const HEADING = '[Changed in your memory, manuals and base methods]'

function setup(t: { onTestFinished(fn: () => void | Promise<void>): void }) {
  const h = makeAgent()
  t.onTestFinished(async () => {
    await h.agent.stop()
    h.cleanup()
  })
  return h
}

/**
 * Runs a turn of the work line and returns this turn's system prompt and the changes written at its start (undefined
 * when there are none).
 */
async function workTurn(h: AgentHarness, text = 'Carry on'): Promise<{ system: string; changes: string | undefined }> {
  const n = h.llm.requests.length
  h.agent.handleEvent(told(text))
  await h.agent.whenIdle()
  const opening = h.llm.lastUserText(n)
  return { system: h.llm.requests[n]!.system ?? '', changes: opening.split('\n\n').find((p) => p.startsWith(HEADING)) }
}

describe('the system prompt stays the same through a conversation', () => {
  it("Either line sets, changes or deletes a memory note: neither line's system prompt changes by a character, and the change is told once at the start of each line's next turn", async (t) => {
    const h = setup(t)
    h.memory.set('storage', 'in the east')
    h.memory.set('old mine', 'mined out')
    const first = await workTurn(h)
    assert.match(first.system, /- storage \(.*\): in the east/)
    assert.equal(first.changes, undefined)

    await lineCalls(h, 'talk', 'remember', { key: 'storage', text: 'moved to the west' })
    await lineCalls(h, 'talk', 'forget', { key: 'old mine' })
    const talkSystems = new Set(h.talk.requests.map((r) => r.system))
    assert.equal(talkSystems.size, 1)

    const second = await workTurn(h)
    assert.equal(second.system, first.system)
    assert.match(second.changes ?? '', /^\[Changed in your memory, manuals and base methods\]\nMemory, new or changed:\n- storage \(\d{4}-\d\d-\d\d\): moved to the west\nMemory, deleted:\n- old mine$/)
    // Once said it isn't said again
    const third = await workTurn(h)
    assert.equal(third.system, first.system)
    assert.equal(third.changes, undefined)
  })

  it('The same for manuals and base methods', async (t) => {
    const h = setup(t)
    const first = await workTurn(h)
    h.manuals.save({ name: 'oil-line', summary: 'how to start the oil line', body: 'Start the pump first.' })
    h.methods.set({ kind: 'part', key: 'part:plate', by: 'owner', at: 1, why: 'one ingot per plate', prefix: 'plate', way: '卷板机', from: 'ingot' })
    const second = await workTurn(h)
    assert.equal(second.system, first.system)
    assert.match(second.changes ?? '', /Manuals, new or changed:\n- oil-line.*how to start the oil line/)
    assert.match(second.changes ?? '', /Base methods, new or changed:\n.*\n- plate ← 卷板机/)
    h.manuals.remove('oil-line')
    h.methods.remove('part:plate')
    const third = await workTurn(h)
    assert.match(third.changes ?? '', /Manuals, deleted:\n- oil-line\nBase methods, no longer true:\n/)
    assert.match(third.changes ?? '', /- plate ← 卷板机/)
  })

  it("The turn that told the change didn't go through (the model failed and it isn't in the history): the turn that retries tells it again", async (t) => {
    const h = setup(t)
    await workTurn(h)
    h.memory.set('storage', 'in the east')
    h.llm.enqueue(llmDown())
    const n = h.llm.requests.length
    h.agent.handleEvent(told('Carry on'))
    // The first try fails, and after a while it retries by itself
    await waitFor('the failed turn was retried', () => h.llm.requests.length === n + 2)
    await h.agent.whenIdle()
    for (const request of [n, n + 1]) assert.match(h.llm.lastUserText(request), /Changed in your memory, manuals and base methods\]\nMemory, new or changed:\n- storage /)
    assert.equal(h.history.get().turns.length, 2)
    assert.equal((await workTurn(h)).changes, undefined)
  })

  it("The history was replaced as a whole (compacted, cleared) or the owner changed the settings: the system prompt is written anew as things are now, and the changes aren't told separately", async (t) => {
    const h = setup(t)
    await workTurn(h)
    h.memory.set('storage', 'in the east')
    h.history.clear()
    const cleared = await workTurn(h)
    assert.match(cleared.system, /- storage \(.*\): in the east/)
    assert.equal(cleared.changes, undefined)
    h.memory.set('storage', 'in the west')
    h.settings.owners = ['Steve']
    const renamed = await workTurn(h)
    assert.match(renamed.system, /- storage \(.*\): in the west/)
    assert.equal(renamed.changes, undefined)
  })

  it('Changes are written before the state: when old state is removed later they are still there', async (t) => {
    const h = setup(t)
    await workTurn(h)
    h.memory.set('storage', 'in the east')
    await workTurn(h)
    const { turns, dropped } = dropOldStates(h.history.get().turns, 0)
    assert.equal(dropped, 2)
    const text = JSON.stringify(turns[1]!.messages)
    assert.ok(text.includes(HEADING) && text.includes('in the east'))
    assert.equal(text.includes('Real time:'), false)
  })
})
