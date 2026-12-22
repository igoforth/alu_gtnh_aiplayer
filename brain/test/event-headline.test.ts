// What the log line of a turn's start says of the events that set it off.

import { describe, it } from 'vitest'
import assert from 'node:assert/strict'
import { eventHeadline } from '../src/agent/events.ts'
import type { AgentEvent } from '../src/agent/events.ts'

describe('the headline of an event', () => {
  const headline = (ev: AgentEvent, max = 60) => eventHeadline(ev, max)

  it('says what the other line wrote, without the words around it', () => {
    assert.equal(headline({ type: 'told', time: 0, text: 'Smelt 64 iron', said: [] }), 'From the talk line: Smelt 64 iron')
    assert.equal(headline({ type: 'worker', time: 0, kind: 'result', text: 'The iron is in the chest', turn: 1 } as AgentEvent), 'From the work line: The iron is in the chest')
  })

  it('names the open items of a to-do reminder', () => {
    assert.equal(headline({ type: 'todo', time: 0, open: [{ id: 3, text: 'Fill the tank' }, { id: 4, text: 'Sort ores' }] } as AgentEvent), 'Still open: #3 Fill the tank; #4 Sort ores')
  })

  it('leaves other events as they are described, and cuts at the length asked for', () => {
    assert.equal(headline({ type: 'chat', time: 0, player: 'Steve', message: 'hello there', isBot: false }, 12), 'Steve says: …')
  })
})
