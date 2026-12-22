// The system prompt stays fixed through a conversation (agent/shown.ts): when memory, manuals or base methods change,
// the prompt cache must stay valid, and the changes are written at the start of the next turn.

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { dropOldStates } from '../src/agent/compaction.ts'
import { lineCalls, llmDown, makeAgent, told } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { waitFor } from './helpers.ts'

const HEADING = '[记忆、手册、基地的做法有改动]'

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
async function workTurn(h: AgentHarness, text = '接着干'): Promise<{ system: string; changes: string | undefined }> {
  const n = h.llm.requests.length
  h.agent.handleEvent(told(text))
  await h.agent.whenIdle()
  const opening = h.llm.lastUserText(n)
  return { system: h.llm.requests[n]!.system ?? '', changes: opening.split('\n\n').find((p) => p.startsWith(HEADING)) }
}

describe('系统提示词在一段对话里不变', () => {
  it('任一条线记了、改了、删了笔记：两条线的系统提示词都一字不变，改动在各自下一轮开头说一次', async (t) => {
    const h = setup(t)
    h.memory.set('仓库', '在东边')
    h.memory.set('旧矿', '挖空了')
    const first = await workTurn(h)
    assert.match(first.system, /- 仓库 \(.*\): 在东边/)
    assert.equal(first.changes, undefined)

    await lineCalls(h, 'talk', 'remember', { key: '仓库', text: '搬到西边了' })
    await lineCalls(h, 'talk', 'forget', { key: '旧矿' })
    const talkSystems = new Set(h.talk.requests.map((r) => r.system))
    assert.equal(talkSystems.size, 1)

    const second = await workTurn(h)
    assert.equal(second.system, first.system)
    assert.match(second.changes ?? '', /^\[记忆、手册、基地的做法有改动\]\n记忆，新记的和改过的：\n- 仓库 \(\d{4}-\d\d-\d\d\): 搬到西边了\n记忆，删掉了的：\n- 旧矿$/)
    // Once said it isn't said again
    const third = await workTurn(h)
    assert.equal(third.system, first.system)
    assert.equal(third.changes, undefined)
  })

  it('手册和基地的做法也一样', async (t) => {
    const h = setup(t)
    const first = await workTurn(h)
    h.manuals.save({ name: 'oil-line', summary: '炼油那条线怎么开', body: '先开泵。' })
    h.methods.set({ kind: 'part', key: 'part:plate', by: 'owner', at: 1, why: '一锭一板', prefix: 'plate', way: '卷板机', from: 'ingot' })
    const second = await workTurn(h)
    assert.equal(second.system, first.system)
    assert.match(second.changes ?? '', /手册，新写的和改过的：\n- oil-line.*炼油那条线怎么开/)
    assert.match(second.changes ?? '', /基地的做法，新记的和改过的：\n.*\n- plate ← 卷板机/)
    h.manuals.remove('oil-line')
    h.methods.remove('part:plate')
    const third = await workTurn(h)
    assert.match(third.changes ?? '', /手册，删掉了的：\n- oil-line\n基地的做法，不再算数的：\n/)
    assert.match(third.changes ?? '', /- plate ← 卷板机/)
  })

  it('说了改动的那一轮没走成（模型出错，没记进历史）：重试的那一轮照样说', async (t) => {
    const h = setup(t)
    await workTurn(h)
    h.memory.set('仓库', '在东边')
    h.llm.enqueue(llmDown())
    const n = h.llm.requests.length
    h.agent.handleEvent(told('接着干'))
    // The first try fails, and after a while it retries by itself
    await waitFor('the failed turn was retried', () => h.llm.requests.length === n + 2)
    await h.agent.whenIdle()
    for (const request of [n, n + 1]) assert.match(h.llm.lastUserText(request), /有改动\]\n记忆，新记的和改过的：\n- 仓库 /)
    assert.equal(h.history.get().turns.length, 2)
    assert.equal((await workTurn(h)).changes, undefined)
  })

  it('历史被整个换过（压缩、清空）、主人改了设置：系统提示词照现在的重写，不再另说改动', async (t) => {
    const h = setup(t)
    await workTurn(h)
    h.memory.set('仓库', '在东边')
    h.history.clear()
    const cleared = await workTurn(h)
    assert.match(cleared.system, /- 仓库 \(.*\): 在东边/)
    assert.equal(cleared.changes, undefined)
    h.memory.set('仓库', '在西边')
    h.settings.owners = ['Steve']
    const renamed = await workTurn(h)
    assert.match(renamed.system, /- 仓库 \(.*\): 在西边/)
    assert.equal(renamed.changes, undefined)
  })

  it('改动写在状态前面：以后拿掉旧状态时它还在', async (t) => {
    const h = setup(t)
    await workTurn(h)
    h.memory.set('仓库', '在东边')
    await workTurn(h)
    const { turns, dropped } = dropOldStates(h.history.get().turns, 0)
    assert.equal(dropped, 2)
    const text = JSON.stringify(turns[1]!.messages)
    assert.ok(text.includes(HEADING) && text.includes('在东边'))
    assert.equal(text.includes('Real time:'), false)
  })
})
