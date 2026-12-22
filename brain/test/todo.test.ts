// The to-do list (store/todo.ts, tools/todo.ts, and the part of agent/lines.ts that wakes the work line): when the
// owner asks for a series of things at once,
// "what is still to be done" is kept on a list that both lines can see and change instead of only in the conversation
// history.
// The entry is the whole agent (h.agent): the model calls the tool todo, each turn's "current state", the work line
// being woken after it stopped; automatic logout connects the real Presence to h.agent.busy().
// The panel API (/api/todo) is in panel.test.ts.

import assert from 'node:assert/strict'
import type { AgentEvent } from '../src/agent/events.ts'
import { describe, it } from 'vitest'
import { Presence } from '../src/agent/presence.ts'
import { LlmError } from '../src/llm/index.ts'
import { TODO_DONE_KEPT } from '../src/store/todo.ts'
import { chat, lineCalls, makeAgent, reply, taskEnded, told } from './agent-harness.ts'
import type { AgentHarness, MakeAgentOptions } from './agent-harness.ts'
import { sleep, waitFor } from './helpers.ts'

/** The brain's clock: from 2025-01-15 22:30 (local time), moved forward by the tests. */
const T0 = new Date(2025, 0, 15, 22, 30).getTime()
const MIN = 60_000

function setup(t: { onTestFinished(fn: () => void | Promise<void>): void }, opts: MakeAgentOptions = {}) {
  const clock = { t: T0 }
  const h = makeAgent({ now: () => clock.t, ...opts })
  t.onTestFinished(async () => {
    await h.agent.stop()
    h.cleanup()
  })
  return { h, clock }
}

/** The lines of the to-do list in the "current state" of a request (up to Real time); undefined when there are none. */
function listInState(text: string): string[] | undefined {
  const lines = text.split('\n')
  const start = lines.findIndex((l) => l.startsWith('To-do list (todo;'))
  if (start < 0) return undefined
  const end = lines.findIndex((l, i) => i > start && l.startsWith('Real time:'))
  return lines.slice(start, end)
}

/** The times the work line was woken because of the list: the sentence seen at the start of each of those turns. */
function nudges(h: AgentHarness): string[] {
  return h.llm.requests.map((_, i) => h.llm.lastUserText(i)).flatMap((text) => text.split('\n').filter((l) => l.includes('[System] You have stopped')).map((l) => l.replace(/^\[[\d:]+\] /, '')))
}

describe('the to-do list: both lines write and see it', () => {
  it('What the talk line adds and the work line changes is the same list; the result of a change says what changed and lists only the items touched, and without parameters it is the whole list; the first "current state" both lines see lists the unfinished ones, those waiting for someone and those done lately', async (t) => {
    // Waking the work line isn't looked at here: the wait is long enough that it doesn't happen during the test
    const { h, clock } = setup(t, { timing: { todoNudgeMs: 600_000 } })
    const added = await lineCalls(h, 'talk', 'todo', {
      add: [{ text: 'Move the steel ingots from the east chest to the storage' }, { text: 'Repair blast furnace 2', note: 'The owner says there is no hurry' }, { text: 'Finish the northern mine' }],
    })
    assert.deepEqual(added.content.split('\n'), [
      'Changed: added #1, #2, #3.',
      '- #1 not done: Move the steel ingots from the east chest to the storage (the talk line, 22:30)',
      '- #2 not done: Repair blast furnace 2 (the talk line, 22:30) — note: The owner says there is no hurry',
      '- #3 not done: Finish the northern mine (the talk line, 22:30)',
      'The list now: 3 not done, 0 waiting, 0 done.',
    ])
    clock.t += 2 * MIN
    const changed = await lineCalls(h, 'work', 'todo', { change: [{ id: 1, state: 'done' }, { id: 2, waitingFor: 'Steve to give me the key of the blast furnace' }, { id: 3, note: 'There is lava at the mine entrance' }] })
    assert.deepEqual(changed.content.split('\n'), [
      'Changed: #1 marked done; #2 marked waiting; #3 changed.',
      '- #1 done 22:32: Move the steel ingots from the east chest to the storage',
      '- #2 waiting for Steve to give me the key of the blast furnace: Repair blast furnace 2 (the talk line, 22:30) — note: The owner says there is no hurry',
      '- #3 not done: Finish the northern mine (the talk line, 22:30) — note: There is lava at the mine entrance',
      'The list now: 1 not done, 1 waiting, 1 done.',
    ])
    // Who wrote and who changed it is stored
    assert.deepEqual(
      h.todo.list().map((i) => [i.id, i.state, i.by, i.changedBy ?? null]),
      [
        [1, 'done', 'talk', 'work'],
        [2, 'waiting', 'talk', 'work'],
        [3, 'open', 'talk', 'work'],
      ],
    )
    // Without arguments: just looking
    clock.t += MIN
    const looked = await lineCalls(h, 'talk', 'todo', {})
    assert.deepEqual(looked.content.split('\n'), [
      'To-do list: 1 not done, 1 waiting, 1 done.',
      '- #2 waiting for Steve to give me the key of the blast furnace: Repair blast furnace 2 (the talk line, 22:30) — note: The owner says there is no hurry',
      '- #3 not done: Finish the northern mine (the talk line, 22:30) — note: There is lava at the mine entrance',
      'Done (latest first):',
      '- #1 done 22:32: Move the steel ingots from the east chest to the storage',
    ])
    // In the state: the talk line saw all three last time and the work line changed them since, so the changed ones
    // are listed; the work line's were all changed by itself and seen in results, so they aren't listed again
    const head = 'To-do list (todo; the same list for both lines and your owner): not done 1 (#3), waiting 1 (#2), done 1'
    assert.deepEqual(listInState(h.talk.lastUserText(h.talk.requests.length - 2)), [
      head,
      'New or changed since it was last shown to you in this conversation (todo without input shows all of it):',
      '- #1 done 22:32: Move the steel ingots from the east chest to the storage',
      '- #2 waiting for Steve to give me the key of the blast furnace: Repair blast furnace 2 (the talk line, 22:30) — note: The owner says there is no hurry',
      '- #3 not done: Finish the northern mine (the talk line, 22:30) — note: There is lava at the mine entrance',
    ])
    const nothing = [head, 'Nothing on it changed since it was last shown to you in this conversation; todo without input shows all of it.']
    h.agent.handleEvent(told('Leave the blast furnace for now'))
    await h.agent.whenIdle()
    assert.deepEqual(listInState(h.llm.lastUserText(h.llm.requests.length - 1)), nothing)
    // The owner deleted one on the panel: says which one is gone
    h.todo.apply({ change: [{ id: 3, remove: true }] }, 'owner', clock.t)
    h.agent.handleEvent(told('Anything else'))
    await h.agent.whenIdle()
    assert.deepEqual(listInState(h.llm.lastUserText(h.llm.requests.length - 1)), [head.replace('not done 1 (#3)', 'not done 0'), 'No longer on it: #3'])
    // After a restart or with the history cleared it isn't in this conversation any more: the whole list is given
    // again
    h.history.clear()
    h.agent.handleEvent(told('Carry on'))
    await h.agent.whenIdle()
    assert.deepEqual(listInState(h.llm.lastUserText(h.llm.requests.length - 1)), [
      'To-do list (todo; the same list for both lines and your owner): 0 not done, 1 waiting, 1 done',
      '- #2 waiting for Steve to give me the key of the blast furnace: Repair blast furnace 2 (the talk line, 22:30) — note: The owner says there is no hurry',
      'Latest done:',
      '- #1 done 22:32: Move the steel ingots from the east chest to the storage',
    ])
  })

  it("When one part of a change is wrong the whole change isn't made, and it says which parts; of the finished ones only the last 20 are kept, and those cleared are listed truthfully", async (t) => {
    const { h, clock } = setup(t, { timing: { todoNudgeMs: 600_000 } })
    await lineCalls(h, 'work', 'todo', { add: [{ text: 'Move steel ingots' }, { text: 'Repair the blast furnace' }] })
    const refused = await lineCalls(h, 'work', 'todo', { change: [{ id: 1, state: 'done' }, { id: 2, state: 'waiting' }, { id: 9, text: 'Something else' }] })
    assert.equal(refused.isError, true)
    assert.equal(refused.content, 'Nothing was changed: #2: "waiting" needs waitingFor: who or what it waits for. #9 is not on the list.')
    assert.deepEqual(h.todo.list().map((i) => i.state), ['open', 'open'])
    // Done one by one: when the 21st done item comes in, the one done first is cleared
    const many = Array.from({ length: TODO_DONE_KEPT }, (_, i) => ({ text: `Item ${i + 3}` }))
    await lineCalls(h, 'work', 'todo', { add: many })
    for (let id = 1; id <= TODO_DONE_KEPT; id++) {
      clock.t += MIN
      h.todo.apply({ change: [{ id, state: 'done' }] }, 'work', clock.t)
    }
    clock.t += MIN
    const res = await lineCalls(h, 'work', 'todo', { change: [{ id: 21, state: 'done' }] })
    assert.equal(res.content.split('\n')[0], 'Changed: #21 marked done; cleared #1 (only the latest done ones are kept).')
    assert.deepEqual(
      h.todo.list().filter((i) => i.state === 'done').map((i) => i.id),
      Array.from({ length: TODO_DONE_KEPT }, (_, i) => i + 2),
    )
    // Reopening one that is done
    const reopened = await lineCalls(h, 'talk', 'todo', { change: [{ id: 21, state: 'open' }] })
    assert.equal(reopened.content.split('\n')[0], 'Changed: #21 reopened.')
    assert.equal(h.todo.list().find((i) => i.id === 21)?.doneAt, undefined)
  })

  it('After a restart the list is still there: the state lists it as before, and the numbers go on from there', async (t) => {
    const { h } = setup(t, { timing: { todoNudgeMs: 600_000 } })
    await lineCalls(h, 'talk', 'todo', { add: [{ text: 'Move the steel ingots from the east chest to the storage' }, { text: 'Repair blast furnace 2' }] })
    await h.agent.stop()
    const again = h.restart({ timing: { todoNudgeMs: 600_000 }, now: () => T0 })
    t.onTestFinished(() => again.agent.stop())
    again.agent.handleEvent(told('Carry on'))
    await again.agent.whenIdle()
    assert.deepEqual(listInState(again.llm.lastUserText(again.llm.requests.length - 1)), [
      'To-do list (todo; the same list for both lines and your owner): 2 not done, 0 waiting, 0 done',
      '- #1 not done: Move the steel ingots from the east chest to the storage (the talk line, 22:30)',
      '- #2 not done: Repair blast furnace 2 (the talk line, 22:30)',
    ])
    const added = await lineCalls(again, 'work', 'todo', { add: [{ text: 'Dig the mine' }] })
    assert.equal(added.content.split('\n')[0], 'Changed: added #3.')
  })
})

describe('the to-do list: prompts', () => {
  it('The prompts of both lines say that there is this list (only facts): shared by both lines and the owner, visible every turn, no going offline automatically with open items, the work line is woken when it stops', async (t) => {
    const { h } = setup(t, { timing: { todoNudgeMs: 600_000 } })
    await lineCalls(h, 'talk', 'todo', {})
    await lineCalls(h, 'work', 'todo', {})
    for (const req of [h.talk.requests[0]!, h.llm.requests[0]!]) {
      assert.match(req.system, /one list shared by both lines and the owner/)
      assert.match(req.system, /While there are open items you won't go offline automatically/)
      assert.match(req.system, /keeps? receiving open items/)
    }
  })
})

describe('the to-do list: going offline automatically', () => {
  /**
   * A Presence on a server where it is alone and without tasks, with "is there anything to do" asked of the two real
   * lines.
   */
  function presenceOf(h: AgentHarness) {
    const world = { now: 0, away: false, calls: [] as string[], onInfo: undefined as (() => void) | undefined }
    const presence = new Presence({
      settings: () => ({ botName: 'Alu', skin: null, wantOnline: true, enabled: true, idleMinutes: 5, away: world.away }),
      setAway: (away) => (world.away = away),
      bridge: {
        serverInfo: async () => {
          world.onInfo?.()
          return { players: [{ name: 'Alu', isBot: true }] }
        },
        taskList: async () => ({ active: null, queue: [] }),
        botStatus: async () => ({ online: !world.away }),
        botSpawn: async () => {
          world.calls.push('spawn')
          return {}
        },
        botDespawn: async () => {
          world.calls.push('despawn')
          return {}
        },
      },
      connected: () => true,
      online: () => !world.away,
      busy: () => h.agent.busy(),
      log: () => {},
      now: () => world.now,
    })
    const after = async (minutes: number) => {
      world.now += minutes * MIN
      await presence.tick()
    }
    return { world, presence, after }
  }

  it("With something open on the list it doesn't go offline; when all the rest is marked as waiting for someone, it goes offline after 5 minutes as usual", async (t) => {
    const { h } = setup(t, { timing: { todoNudgeMs: 600_000 } })
    const p = presenceOf(h)
    await p.presence.onReady()
    h.todo.apply({ add: [{ text: 'Repair blast furnace 2' }] }, 'owner', T0)
    await p.after(0)
    await p.after(10)
    assert.deepEqual(p.world.calls, [])
    h.todo.apply({ change: [{ id: 1, waitingFor: 'Steve to give me the key' }] }, 'talk', T0)
    await p.after(0)
    await p.after(5)
    assert.deepEqual(p.world.calls, ['despawn'])
  })

  it('With no new instructions from anyone: when it only answered that it had looked at the cotton it is woken again, sets the cotton aside and goes on collecting cobblestone; only once that is marked done do the five minutes of rest begin', async (t) => {
    const { h } = setup(t)
    const p = presenceOf(h)
    await p.presence.onReady()
    h.llm.enqueue(
      reply('I just looked at the cotton, it is not ripe yet.'),
      reply('', [{ name: 'todo', input: { change: [{ id: 1, waitingFor: 'the cotton to ripen' }] } }]), reply(''),
      reply('', [{ name: 'withdraw_items', input: { container: { x: 10, y: 64, z: -2 }, items: [{ id: 'minecraft:cobblestone', count: 1 }] } }]), reply(''),
    )
    h.todo.apply({ add: [{ text: 'Harvest the cotton' }, { text: 'Take 1 cobblestone from the chest' }] }, 'owner', T0)
    await waitFor('the remaining stone task started without a new command', () => h.game.callsOf('task.start').length > 0)
    await h.agent.whenIdle()
    assert.deepEqual(h.todo.list().map(i => i.state), ['waiting', 'open'])
    assert.equal(nudges(h).length, 3)
    assert.doesNotMatch(nudges(h)[2]!, /#1 /)
    assert.match(nudges(h)[2]!, /#2 Take 1 cobblestone from the chest/)
    await p.after(6)
    assert.equal(p.world.away, false)
    h.llm.enqueue(reply('', [{ name: 'todo', input: { change: [{ id: 2, state: 'done' }] } }]), reply(''))
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'withdraw', result: { moved: 1 } }))
    await h.agent.whenIdle()
    assert.deepEqual(h.todo.list().map(i => i.state), ['waiting', 'done'])
    await p.after(0)
    await p.after(4)
    assert.deepEqual(p.world.calls, [])
    await p.after(1)
    assert.deepEqual(p.world.calls, ['despawn'])
  })

  it('It looks once more before going offline: in just that moment an open item was added to the list, so it stays', async (t) => {
    const { h } = setup(t, { timing: { todoNudgeMs: 600_000 } })
    const p = presenceOf(h)
    await p.presence.onReady()
    await p.after(0)
    // The 5 minutes are up and it is about to go offline; at the moment it asks the server who is there, the owner
    // adds an item on the panel
    p.world.onInfo = () => h.todo.apply({ add: [{ text: 'Repair blast furnace 2' }] }, 'owner', T0)
    await p.after(5)
    assert.deepEqual([p.world.calls, p.world.away], [[], false])
  })
})

describe('the to-do list: being woken after the work line stopped', () => {
  it("With only waiting items left it isn't urged; when the same item is opened again it goes on, although the number didn't change", async (t) => {
    const { h } = setup(t)
    h.llm.enqueue(reply('', [{ name: 'todo', input: { change: [{ id: 1, waitingFor: 'the key of the blast furnace' }] } }]), reply(''))
    h.todo.apply({ add: [{ text: 'Repair the blast furnace' }] }, 'owner', T0)
    await waitFor('item marked waiting', () => h.todo.list()[0]?.state === 'waiting')
    await h.agent.whenIdle()
    await sleep(100)
    assert.equal(nudges(h).length, 1)
    h.todo.apply({ change: [{ id: 1, state: 'open' }] }, 'owner', T0)
    await waitFor('same id wakes work again', () => nudges(h).length >= 2)
    assert.match(nudges(h)[1]!, /#1 Repair the blast furnace/)
  })

  it("The reminder of the list is already queued and then the only item is set aside: the model isn't called for the old reminder, while something a real person asked for in the same batch is still handled", async (t) => {
    const { h } = setup(t, { timing: { debounceMs: 100, todoNudgeMs: 5 } })
    h.todo.apply({ add: [{ text: 'Find the key and open the door' }] }, 'owner', T0)
    const queued = () => h.persisted.state?.queue.some(ev => ev.type === 'todo')
    await waitFor('nudge queued before model dispatch', queued)
    h.todo.apply({ change: [{ id: 1, waitingFor: 'the key' }] }, 'owner', T0)
    await h.agent.whenIdle()
    assert.equal(h.llm.requests.length, 0)
    h.todo.apply({ change: [{ id: 1, state: 'open' }] }, 'owner', T0)
    await waitFor('reopened item queued', queued)
    h.agent.handleEvent(told('Look at the gate of the base'))
    h.todo.apply({ change: [{ id: 1, waitingFor: 'the key' }] }, 'owner', T0)
    await h.agent.whenIdle()
    assert.equal(h.llm.requests.length, 1)
    assert.match(h.llm.lastUserText(0), /Look at the gate of the base/)
    assert.deepEqual(nudges(h), [])
  })

  it("With today's quota used up the model isn't urged; once the quota is back, it goes on with the open items without anyone speaking", async (t) => {
    const { h } = setup(t, { settings: { dailyTokenLimit: 100 }, timing: { retryDelaysMs: [50] } })
    h.usedTokens.value = 100
    h.todo.apply({ add: [{ text: 'Take stock of the storage' }] }, 'owner', T0)
    await sleep(120)
    assert.equal(h.llm.requests.length, 0)
    h.usedTokens.value = 0
    await waitFor('todo resumed when quota became available', () => nudges(h).length > 0)
  })

  it("The body's query fails now and then, or it has a task nobody tracks: it doesn't take the body over, and once that is free again no new event is needed", async (t) => {
    const { h } = setup(t)
    let checks = 0
    h.game.handlers['task.list'] = () => {
      if (++checks === 1) throw new Error('one query got no answer')
      return { active: { id: 'other', type: 'goto', state: 'running' }, queue: [], recent: [] }
    }
    h.todo.apply({ add: [{ text: 'Take stock of the storage' }] }, 'owner', T0)
    await waitFor('body checked again after a transient error', () => checks >= 2)
    assert.equal(h.llm.requests.length, 0)
    h.game.handlers['task.list'] = () => ({ active: null, queue: [], recent: [] })
    await waitFor('free body available for open work', () => nudges(h).length > 0)
  })

  it("The list changes while the talk line is thinking: it isn't woken yet but only when the talk line is done (which may be just about to hand the job over)", async (t) => {
    const { h } = setup(t)
    let answer: ((r: ReturnType<typeof reply>) => void) | undefined
    // A model call that doesn't return: the test lets it go; when a failing test wraps up (stop) it is interrupted
    // and fails with aborted like the real model client
    h.talk.enqueue(
      (req) =>
        new Promise((resolve, reject) => {
          answer = resolve
          req.signal?.addEventListener('abort', () => reject(new LlmError('aborted', 'stopped')))
        }),
    )
    h.agent.handleEvent(chat('Steve', 'Alu note this: Repair blast furnace 2'))
    await waitFor('the talk line is thinking', () => answer !== undefined)
    h.todo.apply({ add: [{ text: 'Repair blast furnace 2' }] }, 'talk', T0)
    await sleep(200)
    assert.equal(h.llm.requests.length, 0)
    answer!(reply(''))
    await waitFor('woken by the list after the talk line was done', () => nudges(h).length === 1)
  })

  it("The brain restarts with something open on the list and nothing else for the work line to go on with: it is woken a little while after the start; when it is offline (the body says it isn't in the game) it isn't", async (t) => {
    const { h } = setup(t, { timing: { todoNudgeMs: 600_000 } })
    h.todo.apply({ add: [{ text: 'Repair blast furnace 2' }] }, 'owner', T0)
    await h.agent.stop()
    const again = h.restart({ now: () => T0, timing: {} })
    t.onTestFinished(() => again.agent.stop())
    await waitFor('woken by the list after the restart', () => nudges(again).length === 1)
    assert.equal(nudges(again)[0], '[System] You have stopped (no task running or queued on the body, no routine, no answer you are waiting for), but 1 item on the todo list is not done and not marked as waiting on someone: #1 Repair blast furnace 2')
    await again.agent.whenIdle()
    // It is offline: the turn for which it was woken sees that it isn't online, and changes to the list don't wake it
    // after that
    again.game.online = false
    again.agent.handleEvent(told('See whether it is still there'))
    await waitFor('the turn after going offline', () => again.llm.requests.length >= 2)
    await again.agent.whenIdle()
    again.todo.apply({ add: [{ text: 'Dig the mine' }] }, 'owner', T0)
    await sleep(200)
    assert.deepEqual([again.llm.requests.length, nudges(again).length], [2, 1])
  })

  it("After being stopped (three ways found in review): restarting the brain still doesn't wake it; the turn that was wrapping up when it was stopped (its job came before the stop) doesn't lift the stop when it ends; only finishing a turn for a job given after the stop lifts it", async (t) => {
    const { h } = setup(t)
    h.todo.apply({ add: [{ text: 'Take down that old machine' }] }, 'owner', T0)
    await waitFor('woken by the list', () => nudges(h).length === 1)
    await h.agent.whenIdle()
    await h.agent.stopWork('Leave it for now', 'panel')
    // The turn that was finishing when it was halted: it ran for something that came before the halt
    ;(h.agent as unknown as { workEnded(triggers: AgentEvent[]): void }).workEnded([told('Take down that old machine', [], T0 - 60_000)])
    h.todo.apply({ add: [{ text: 'Place more torches' }] }, 'owner', T0)
    await sleep(200)
    assert.equal(nudges(h).length, 1)
    // The brain restarts: still halted
    await h.agent.stop()
    const again = h.restart({ timing: {} })
    t.onTestFinished(() => again.agent.stop())
    await sleep(300)
    // The same fake model is used before and after the restart: this still counts the one from before
    assert.equal(nudges(again).length, 1)
    // Something new is handed over, and it finishes that turn: the halt is over, and open items on the list wake it
    // again
    again.agent.handleEvent(told('Carry on then'))
    await waitFor('woken by the list after new work', () => nudges(again).length === 2)
  })

  it("Something open was added to the list while offline: it isn't woken then (waking it could do nothing), but as soon as it is online (found in review: before, it was only looked at again when something else came in)", async (t) => {
    const { h } = setup(t)
    h.game.online = false
    h.agent.handleEvent({ type: 'despawned', time: Date.now(), reason: 'idle' })
    await h.agent.whenIdle()
    h.todo.apply({ add: [{ text: 'Repair blast furnace 2' }] }, 'owner', T0)
    await sleep(200)
    assert.equal(nudges(h).length, 0)
    h.game.online = true
    h.agent.handleEvent({ type: 'spawned', time: Date.now() })
    await waitFor('woken by the list after coming online', () => nudges(h).length === 1)
  })

  it('Only adding to the list without handling it: reminders slow down with a note in the log, and past the former eight times it can still go on by itself', async (t) => {
    const { h } = setup(t, { timing: { todoNudgeMs: 5, retryDelaysMs: [25, 55] } })
    const times: number[] = []
    h.llm.auto = (seen) => {
      if (!seen.includes('[System] You have stopped')) return
      times.push(performance.now())
      h.agent.handleEvent(chat('Steve', 'What fine weather today')) // unrelated small talk in public chat doesn't put the backoff back to its first step
      return reply('', [{ name: 'todo', input: times.length < 9 ? { add: [{ text: 'Check the storage again' }] } : { change: h.todo.list().map(i => ({ id: i.id, waitingFor: 'the key of the storage' })) } }])
    }
    h.todo.apply({ add: [{ text: 'Repair blast furnace 2' }] }, 'owner', T0)
    await waitFor('the worker can handle its list after nine nudges', () => h.todo.list().every(i => i.state === 'waiting'))
    assert.equal(times.length, 9)
    assert.ok(times[8]! - times[7]! >= 50, 'at the slower retry interval, not the initial 5 ms')
    assert.equal(h.log.recent(0, 500).filter(e => e.kind === 'info' && e.text.includes('slow down')).length, 1)
  })

  it("When it isn't woken: only waiting items left; a task still running on the body; it asked a question and waits for the answer; it was stopped (until something new is given to it)", async (t) => {
    const { h } = setup(t)
    // Only what waits for someone is left
    h.todo.apply({ add: [{ text: 'Repair blast furnace 2' }] }, 'owner', T0)
    h.todo.apply({ change: [{ id: 1, waitingFor: 'Steve to give me the key' }] }, 'owner', T0)
    await sleep(200)
    assert.equal(h.llm.requests.length, 0)
    // A task is running on the body (not started in its turn, and the brain isn't watching it)
    h.game.handlers['task.list'] = () => ({ active: { id: 't7', type: 'goto', state: 'running' }, queue: [], recent: [] })
    h.todo.apply({ add: [{ text: 'Finish the northern mine' }] }, 'owner', T0)
    await sleep(200)
    assert.equal(h.llm.requests.length, 0)
    h.game.handlers['task.list'] = () => ({ active: null, queue: [], recent: [] })
    // It asked a question and is waiting for the talk line's answer
    h.llm.enqueue(reply('', [{ name: 'report', input: { text: 'From which side should I dig the mine?', question: true } }]), reply(''))
    h.agent.handleEvent(told('Look at the mine'))
    await waitFor('the question reached the talk line', () => h.talk.requests.length >= 1)
    await h.agent.whenIdle()
    await sleep(200)
    assert.deepEqual([h.llm.requests.length, nudges(h)], [2, []])
    // The answer is there (the talk line passed it on): it finishes this turn and stops, the list still has open
    // items, so it is woken
    await lineCalls(h, 'talk', 'tell_worker', { text: 'Dig from the west' })
    await waitFor('woken by the list after the answer', () => nudges(h).length === 1)
    await h.agent.whenIdle()
    // Halted: changes to the list don't wake it after that until something new is handed over
    await h.agent.stopWork('Leave it for now', 'panel')
    const before = h.llm.requests.length
    h.todo.apply({ add: [{ text: 'Place more torches' }] }, 'owner', T0)
    await sleep(200)
    assert.equal(h.llm.requests.length, before)
    h.agent.handleEvent(told('Carry on then'))
    await waitFor('woken by the list after new work', () => nudges(h).length === 2)
    assert.match(nudges(h)[1]!, /2 items on the todo list are not done and not marked as waiting on someone: #2 Finish the northern mine, #3 Place more torches$/)
  })
})
