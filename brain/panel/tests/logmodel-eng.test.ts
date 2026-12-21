// The log model in English: the panel's words in English, and still reading the brain's log lines in either language
// (old logs and Chinese-speaking bots write Chinese).

import assert from 'node:assert/strict'
import { beforeAll, describe, it } from 'vitest'
import { t } from '@/i18n'
import { type LogEntry, type TimelineItem, RELAY_LABELS, buildTimeline, describeArgs, msgLabel, recentActivity, relayLabel, turnTag } from '@/lib/logmodel'
import { useLanguage } from './catalog'

beforeAll(() => useLanguage('eng'))

let nextId = 1
let clock = 1_000_000
const e = (kind: string, text: string, extra: Partial<LogEntry> = {}): LogEntry => ({ id: nextId++, time: (clock += 1000), kind, text, ...extra })
const ofType = <T extends TimelineItem['type']>(items: TimelineItem[], type: T): Extract<TimelineItem, { type: T }>[] =>
  items.filter((i): i is Extract<TimelineItem, { type: T }> => i.type === type)

describe('the log model in English', () => {
  it('labels the lines, the speakers and the relays in English', () => {
    const { items } = buildTimeline([
      e('turn', 'Turn 1 started: the owner said: flatten', { turn: 1 }),
      e('turn', 'Turn 2 started: Steve said: hi', { agent: 'talk', turn: 2 }),
      e('turn', 'Turn 3 started: from the talk line: flatten', { agent: 'work', turn: 3 }),
      e('turn', 'Helper h1 started: look up steel', { agent: 'helper', helper: 'h1' }),
    ])
    assert.deepEqual(
      ofType(items, 'work').map((i) => turnTag(i)),
      ['Model', 'Talk line', 'Work line', 'Helper'],
    )
    assert.equal(msgLabel({ role: 'bot', channel: 'whisper', to: 'Steve' }), 'It · whisper to Steve')
    assert.equal(msgLabel({ role: 'player', channel: 'public', who: 'Steve' }), 'Steve · public chat')
    // The table holds keys; relayLabel() translates them
    assert.equal(t(RELAY_LABELS.question), 'Work line question')
    assert.equal(relayLabel('question'), 'Work line question')
    assert.equal(relayLabel('constructor'), 'constructor')
  })

  it('reads English log lines: turn start and end with a model name in parentheses, relays, helper endings', () => {
    const { items, turns } = buildTimeline([
      e('turn', 'Turn 5 started (Official (new) / gpt-x): Steve said: design a hut', { agent: 'talk', turn: 5 }),
      e('turn', 'Turn 5 ended (2 model calls, Official (new) / gpt-x): Reached the 1-step limit per turn; step 2 was the closing step', {
        agent: 'talk',
        turn: 5,
      }),
      e('turn', 'Turn 6 started: Steve said: ok', { agent: 'talk', turn: 6 }),
      e('turn', 'Turn 6 ended (1 model call)', { agent: 'talk', turn: 6 }),
      e('relay', 'Work line → talk line (progress note, background only, did not wake it): Still hauling', {
        agent: 'work',
        relay: { type: 'progress', from: 'work', to: 'talk' },
      }),
      e('turn', 'Helper h2 started (gpt-x): compare two recipes', { agent: 'helper', helper: 'h2' }),
      e('turn', 'Helper h2 ended (3 model calls, 2 min 05 s): finished thinking', { agent: 'helper', helper: 'h2' }),
      e('relay', 'Helper h2 → talk line (finished thinking): The cheaper one is the first', {
        agent: 'helper',
        helper: 'h2',
        relay: { type: 'helper', from: 'helper', to: 'talk' },
      }),
    ])
    const cut = turns.get(5)
    assert.ok(cut)
    assert.deepEqual(
      [cut.model, cut.trigger, cut.calls, cut.ending],
      ['Official (new) / gpt-x', 'Steve said: design a hut', 2, 'Reached the 1-step limit per turn; step 2 was the closing step'],
    )
    assert.deepEqual([turns.get(6)?.calls, turns.get(6)?.ending], [1, undefined])
    assert.deepEqual(
      ofType(items, 'relay').map((r) => [r.text, r.background, r.ending]),
      [
        ['Still hauling', true, undefined],
        ['The cheaper one is the first', false, 'finished thinking'],
      ],
    )
    const helper = turns.get('h:h2')
    assert.ok(helper)
    assert.deepEqual([helper.model, helper.trigger, helper.calls, helper.ending], ['gpt-x', 'compare two recipes', 3, 'finished thinking'])
  })

  it('still reads the Chinese log lines that old logs and Chinese-speaking bots write', () => {
    const { turns } = buildTimeline([
      e('turn', '第 7 轮开始（官方 / gpt-x）：Steve 说：在吗', { agent: 'talk', turn: 7 }),
      e('turn', '第 7 轮结束（调了 4 次模型，官方 / gpt-x）', { agent: 'talk', turn: 7 }),
    ])
    assert.deepEqual([turns.get(7)?.model, turns.get(7)?.calls], ['官方 / gpt-x', 4])
  })

  it('describes tool arguments and recent activity in English', () => {
    assert.equal(describeArgs('{"from":{"x":1,"y":2,"z":3,"slot":2},"to":{"x":4,"y":5,"z":6}}'), 'from (1,2,3) slot 2 · to (4,5,6)')
    assert.equal(describeArgs('{"code":"const a = 1\\nreturn a","dry":false}'), 'Program (2 lines) · dry=no')
    assert.equal(
      describeArgs('{"items":[{"id":"a:b"},{"id":"a:c"},{"id":"a:d"},{"id":"a:e"}],"spots":[{"x":1,"y":2,"z":3}]}'),
      'a:b, a:c, a:d, etc. (4 in all) · 1 position',
    )
    const { items } = buildTimeline([
      e('run', '', {
        agent: 'work',
        source: 'routine',
        runId: 'r1',
        run: { id: 'r1', kind: 'routine', name: '', status: 'done', startedAt: clock, endedAt: clock + 10, calls: 1 },
      }),
    ])
    assert.deepEqual(
      recentActivity(items).map((r) => [r.label, r.text]),
      [['Routine r1', '(no name): 1 call']],
    )
  })
})
