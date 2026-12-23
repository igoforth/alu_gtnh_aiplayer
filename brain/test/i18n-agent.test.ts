// The agent area in English: event lines, turn messages, status lines and activity-log text read as English when
// the bot's language is English, and switch back to Chinese with it. The rest of the suites check the Chinese.
import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { modelCallText } from '../src/agent/agent.ts'
import { composeArrivals, composeTurnMessage, manualStatusLine, talkClosing } from '../src/agent/context.ts'
import { HELPER_END_WORD, agoText, describeEvent, speakerLine } from '../src/agent/events.ts'
import type { AgentEvent } from '../src/agent/events.ts'
import { runSummaryText } from '../src/agent/run-log.ts'
import { t } from '../src/i18n/agent.ts'
import { setFallbackLanguage } from '../src/i18n/index.ts'

const NOW = new Date(2026, 11, 20, 12, 0, 0).getTime()
const chat: AgentEvent = { type: 'chat', time: NOW, player: 'Steve', message: 'come here', isBot: false }

describe('agent text in English', () => {
  beforeEach(() => setFallbackLanguage('eng'))
  afterEach(() => setFallbackLanguage('eng'))

  it('describes events, with singular and plural counts', () => {
    assert.equal(describeEvent({ type: 'task_ended', time: NOW, task: { id: 't3', type: 'walk', state: 'done' } }), 'Task t3 (walk) finished.')
    assert.equal(describeEvent({ type: 'player_join', time: NOW, player: 'Steve', lastLeft: NOW - 1000 }), 'Steve joined the server (1 second since they last left the server)')
    assert.equal(describeEvent({ type: 'player_leave', time: NOW, player: 'Steve' }), 'Steve left the server')
    assert.equal(describeEvent({ type: 'bot_message', time: NOW, text: 'Welcome' }), 'System message: Welcome')
    assert.match(describeEvent({ type: 'todo', time: NOW, open: [{ id: 1, text: 'dig' }] }), /but 1 item on the todo list is not done .*: #1 dig$/)
    assert.match(describeEvent({ type: 'todo', time: NOW, open: [{ id: 1, text: 'dig' }, { id: 2, text: 'fill' }] }), /but 2 items on the todo list .*: #1 dig, #2 fill$/)
    assert.match(describeEvent({ type: 'told', time: NOW, text: 'get iron', said: [] }), /^From the talk line \(it wrote this sentence\): get iron\n {2}\(Nothing said is attached/)
    assert.equal(agoText(5 * 60_000), '5 minutes')
  })

  it('says under a message where the speaker stood and in which dimension, and nothing of what they faced or pointed at', () => {
    const view = { dim: -1, pos: { x: 1, y: 64, z: 2 }, facing: 'north', lookingAt: { x: 1, y: 64, z: 1, name: '箱子', kind: 'container' } }
    assert.equal(speakerLine('Steve', view), 'Steve standing at (1,64,2) in nether (dim -1)')
    // A view without a dimension: the position alone
    assert.equal(speakerLine('Steve', { pos: { x: 1, y: 64, z: 2 } }), 'Steve standing at (1,64,2)')
  })

  it('labels the sections of a turn message the way the prompts name them', () => {
    const text = composeTurnMessage([chat], [{ type: 'player_leave', time: NOW, player: 'Alex' }], 'Alu: online', NOW, talkClosing([chat]))
    assert.equal(
      text,
      [
        '[For you to handle]\n[12:00:00] Steve says: come here',
        '[Recent events (background only; no response needed)]\n[12:00:00] Alex left the server',
        '[Current state]\nAlu: online',
        '[Who is talking to you] Steve spoke to you in the game chat. To answer them, use say (everyone sees it) or whisper (only that person sees it); they cannot see text you only write.',
      ].join('\n\n'),
    )
    assert.match(composeArrivals([chat], NOW), /^\[For you to handle \(arrived while you were on your last step\)\]\n/)
    assert.equal(manualStatusLine([{ name: 'build' }, { name: 'craft' }] as never, ['build']), 'Manuals: the text of build is still in this conversation, so no need to read it again; read_manual the others before you use them.')
  })

  it('writes the activity-log lines the panel parses', () => {
    const run = { kind: 'routine', id: 'r3', name: 'dig', status: 'running', startedAt: 0, calls: 1, tasks: 1, errors: 0, waiting: 'walk' } as const
    assert.equal(runSummaryText({ ...run }, 12_000), 'Routine r3 (dig): running, tool calls so far: 1, tasks started: 1, errors: 0, 12 s; waiting for walk')
    assert.equal(
      modelCallText({ state: 'done', purpose: 'turn', step: 2, startedAt: 0, ms: 1500, inputTokens: 900, outputTokens: 40, cacheReadTokens: 800, stop: 'tool_calls', toolCalls: 1 }),
      'Step 2: 1.5 s, 900 (800 from cache) in / 40 out tokens, wants to call 1 tool',
    )
    // The panel tells a helper's ending by these words: "finished" only for done; error, context and usage for the failures.
    const words = Object.fromEntries(Object.entries(HELPER_END_WORD).map(([k, v]) => [k, t(v)]))
    assert.match(words.done!, /finished/)
    for (const [k, w] of Object.entries(words)) if (k !== 'done') assert.doesNotMatch(w, /finished/)
    assert.match(words.failed!, /error/)
    assert.match(words.context!, /context/)
    assert.match(words.budget!, /usage/)
    for (const w of Object.values(words)) assert.doesNotMatch(w, /:/)
  })

  it('follows the bot language as it changes', () => {
    assert.equal(describeEvent({ type: 'spawned', time: NOW }), 'You came online')
    setFallbackLanguage('zho')
    assert.equal(describeEvent({ type: 'spawned', time: NOW }), '你上线了')
  })
})
