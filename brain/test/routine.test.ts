// Routines: programs written by the model run in the background and call tools one after another; the model is woken
// when they finish, fail, are stopped or reach a limit.
// The entry points are the tools the model uses (start_routine, routine_status, stop_routine, run_program); the game
// is a fake server that answers by method name,
// the model a fake one that answers by script, and the sandbox is real (each program starts a child process).

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { DesignWorkspace } from '../src/design/index.ts'
import type { RoutineLimits } from '../src/agent/routine.ts'
import { RunLogStore } from '../src/agent/run-log.ts'
import { makeAgent, reply, sentToTalk, taskEnded, told } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { tmpDir, waitFor } from './helpers.ts'

function setup(t: { onTestFinished(fn: () => void | Promise<void>): void }, limits: Partial<RoutineLimits> = {}, opts: { runLogFullTextBytes?: number } = {}) {
  const tmp = tmpDir()
  const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir }), routineLimits: limits, ...opts })
  t.onTestFinished(async () => {
    await h.agent.stop()
    tmp.cleanup()
  })
  // The drawer controller manages three compartments: two have fewer than 128
  h.game.handlers['world.drawers'] = (p) => ({
    controller: { x: 1, y: 64, z: 1 },
    drawers: 2,
    slotsTotal: 4,
    slotsUsed: 3,
    slots: [
      { x: 2, y: 64, z: 1, slot: 0, id: 'minecraft:coal', meta: 0, name: 'Coal', count: 40, room: 2008 },
      { x: 3, y: 64, z: 1, slot: 1, id: 'gregtech:gt.metaitem.01', meta: 11305, name: 'Steel Ingot', count: 7, room: 2041 },
    ].filter((s) => typeof p.below !== 'number' || s.count < p.below),
    total: 2,
    offset: 0,
  })
  return h
}

/**
 * Has the work line's model call one tool in a turn (the job came from the talk line), waits for the turn to finish
 * and returns that tool's result.
 */
async function modelCalls(h: AgentHarness, name: string, input: unknown, said = 'Alu get to work'): Promise<string> {
  const before = h.llm.requests.length
  h.llm.enqueue(reply('', [{ id: `c${before}`, name, input }]), reply(''))
  h.agent.handleEvent(told(said))
  await waitFor(`the model saw the result of ${name}`, () => h.llm.requests.length >= before + 2)
  const messages = h.llm.requests[before + 1]!.messages
  const part = messages[messages.length - 1]!.content.find((p) => p.type === 'tool_result' && p.toolCallId === `c${before}`)
  return part && part.type === 'tool_result' ? part.content : ''
}

/** Waits for the routine to start its n-th task (the ids the body returns are t1, t2, …). */
const taskStarted = (h: AgentHarness, n: number) => waitFor(`task ${n} started`, () => h.game.callsOf('task.start').length >= n, 5000)

// The owner's use case: take everything of which the drawers have fewer than 128 and put it into a chest
const TIDY = `
const found = await tool('list_drawers', { x: 1, y: 64, z: 1, below: 128 })
log('slots below 128:', found.data.slots.length)
let moved = 0
for (const s of found.data.slots) {
  const took = await tool('withdraw_items', { container: { x: s.x, y: s.y, z: s.z }, items: [{ id: s.id, meta: s.meta, count: s.count }] })
  if (!took.ok) { log('could not take', s.id, took.text); continue }
  moved += took.data.result.moved
}
const put = await tool('deposit_items', { container: { x: 9, y: 64, z: 9 } })
log('deposited', put.ok)
return moved
`

/** The "routine ended" entries of the activity log (for the owner). */
function endings(h: { log: { recent(after: number, limit: number): { text: string }[] } }): string[] {
  return h.log.recent(0, 500).map((e) => e.text).filter((text) => /^Routine r\d+ \([^)]*\) (finished|stopped)/.test(text))
}

describe('routines', () => {
  it('The program calls tools step by step: queries give it the data directly, and those starting a task only go on once the task is done; when all is done the model is woken once, with every step and its log', async (t) => {
    const h = setup(t)
    const started = await modelCalls(h, 'start_routine', { code: TIDY, name: 'Sort the drawers' })
    assert.match(started, /^Routine r1 \("Sort the drawers"\) started in the background\. It may run for up to 120 minutes\. It runs on its own: when it finishes, fails or is stopped, its outcome and log come to you by themselves \(waking you if your turn has ended\), so there is nothing to wait or poll for; looking at its progress with routine_status is one model call each time\. stop_routine stops it\.$/)
    await h.agent.whenIdle()
    const turnsBefore = h.llm.requests.length

    // The first step is a query (world.drawers), then the first fetch task is started, and it stops there to wait
    await taskStarted(h, 1)
    assert.deepEqual(h.game.callsOf('world.drawers'), [{ bot: 'Alu', x: 1, y: 64, z: 1, below: 128, offset: 0, limit: 60 }])
    assert.deepEqual(h.game.callsOf('task.start')[0], { bot: 'Alu', task: { type: 'withdraw', container: { x: 2, y: 64, z: 1 }, items: [{ id: 'minecraft:coal', meta: 0, count: 40 }], dig: false }, mode: 'replace' })
    // The model can look at the progress now
    const status = await modelCalls(h, 'routine_status', {}, 'Alu how far are you')
    assert.match(status, /^Routine r1 \("Sort the drawers"\) is running\. 2 tool call\(s\), 1 task\(s\), \d+ s so far\.\nNow waiting for: withdraw_items .*\(task t1\), for \d+ s\./)
    assert.match(status, /- #1 list_drawers \{"x":1,"y":64,"z":1,"below":128\} → The drawer controller at \(1,64,1\) manages 2 drawer block\(s\)/)
    assert.match(status, /Its log \(last 1 line\(s\)\):\n {2}slots below 128: 2/)
    const afterStatus = h.llm.requests.length

    // The tasks finish one after another: the routine goes on by itself without waking the model for each
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'withdraw', result: { moved: 40 } }))
    await taskStarted(h, 2)
    assert.equal((h.game.callsOf('task.start')[1]!.task as { container: unknown }).container !== undefined, true)
    h.agent.handleEvent(taskEnded('t2', 'done', { type: 'withdraw', result: { moved: 7 } }))
    await taskStarted(h, 3)
    assert.deepEqual(h.game.callsOf('task.start')[2]!.task, { type: 'deposit', container: { x: 9, y: 64, z: 9 }, dig: false })
    assert.equal(h.llm.requests.length, afterStatus, 'the model is not woken for the tasks of the routine')
    h.llm.enqueue(reply('Done moving, 47.'))
    h.agent.handleEvent(taskEnded('t3', 'done', { type: 'deposit', result: { moved: 47 } }))

    // Finished: wakes the work line once with the outcome, the return value, each step and the log; what it leaves
    // goes to the talk line
    await waitFor('the model was woken with the outcome', () => sentToTalk(h).includes('Done moving, 47.'))
    const woken = h.llm.lastUserText(afterStatus)
    assert.match(woken, /The routine you started has an outcome/)
    assert.match(woken, /Routine r1 \("Sort the drawers"\) finished: the program finished\. 4 tool call\(s\), 3 task\(s\), \d+ s in all\.\nIt returned: 47\n/)
    // The log entry for the owner is in the bot's language (the text for the model is in its details)
    assert.deepEqual(endings(h), ['Routine r1 (Sort the drawers) finished (tool calls: 4, tasks started: 3)'])
    assert.match(woken, /- #2 withdraw_items .* → t1 withdraw \[done\] result=\{"moved":40\}/)
    assert.match(woken, /- #4 deposit_items \{"container":\{"x":9,"y":64,"z":9\}\} → t3 deposit \[done\] result=\{"moved":47\}/)
    assert.match(woken, /Its log \(last 2 line\(s\)\):\n {2}slots below 128: 2\n {2}deposited true/)
    assert.equal(turnsBefore > 0, true)

    // The panel's conversation log: the routine started, one summary (instead of two entries per call), the routine
    // ended
    const log = h.log.recent(0, 200)
    assert.ok(log.some((e) => e.kind === 'info' && e.text === 'Routine r1 (Sort the drawers) started running in the background.' && e.detail === TIDY))
    assert.equal(log.filter((e) => (e.kind === 'tool_call' || e.kind === 'tool_result') && e.text.includes('[routine r1')).length, 0)
    const summary = log.filter((e) => e.kind === 'run')
    assert.equal(summary.length, 1)
    assert.match(summary[0]!.text, /^Routine r1 \(Sort the drawers\): finished, tool calls: 4, tasks started: 3, errors: 0, \d+ s$/)
    assert.deepEqual([summary[0]!.run!.status, summary[0]!.run!.calls, summary[0]!.run!.tasks, summary[0]!.run!.errors], ['done', 4, 3, 0])
    assert.ok(log.some((e) => e.kind === 'info' && e.text.startsWith('Routine r1 (Sort the drawers) finished')))
    // Each step in full (arguments, whole result, tasks started) is in this run's own record: the owner can look up
    // afterwards what it did in each step
    const { records, total } = h.runLogs.read(summary[0]!.run!.file!)
    assert.equal(total, 8)
    assert.deepEqual(records.map((r) => (r.t === 'call' ? [r.n, r.tool, r.ok, r.task ?? null] : r.t === 'log' ? r.text : r.t)), [
      'start',
      [1, 'list_drawers', true, null],
      'slots below 128: 2',
      [2, 'withdraw_items', true, 't1'],
      [3, 'withdraw_items', true, 't2'],
      [4, 'deposit_items', true, 't3'],
      'deposited true',
      'end',
    ])
    const first = records[1]!
    assert.deepEqual(first.t === 'call' ? [first.input, first.text.split('\n').length] : [], [{ x: 1, y: 64, z: 1, below: 128 }, 3])
    const end = records[7]!
    assert.deepEqual(end.t === 'end' ? [end.status, end.value, end.calls, end.tasks] : [], ['done', '47', 4, 3])
  })

  it('The program clicks a cell of a drawer twice (a player\'s "double-click to put everything in"): the front and the point of each cell given by list_drawers go to use_item unchanged, and the body gets exactly two clicks on the front of that cell', async (t) => {
    const h = setup(t)
    h.game.handlers['world.drawers'] = () => ({
      controller: { x: 1, y: 64, z: 1 },
      drawers: 1,
      slotsTotal: 4,
      slotsUsed: 1,
      // A 2×2 drawer facing south, with dirt in the upper left compartment
      slots: [{ x: 2, y: 64, z: 1, slot: 0, id: 'minecraft:dirt', meta: 0, name: 'Dirt', count: 40, room: 2008, front: 'south', hit: { x: 0.25, y: 0.75, z: 1 } }],
      total: 1,
      offset: 0,
    })
    await modelCalls(h, 'start_routine', {
      code: `const s = (await tool('list_drawers', { x: 1, y: 64, z: 1 })).data.slots[0]
const put = await tool('use_item', { id: s.id, on: { x: s.x, y: s.y, z: s.z }, side: s.front, hit: s.hit, times: 2 })
return [put.ok, put.data.result.clicks, put.data.result.lost[0].count]`,
    })
    await taskStarted(h, 1)
    assert.deepEqual(h.game.callsOf('task.start')[0]!.task, { type: 'use', item: { id: 'minecraft:dirt' }, on: { x: 2, y: 64, z: 1 }, side: 'south', hit: { x: 0.25, y: 0.75, z: 1 }, times: 2, dig: false })
    // The body has clicked: twice, and all three stacks of 192 dirt went in
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'use', result: { used: 'Dirt', gained: [], lost: [{ id: 'minecraft:dirt', meta: 0, name: 'Dirt', count: 192 }], clicks: 2, side: 'south', health: 20, food: 20, freeSlots: 33 } }))
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done')
    assert.equal(h.agent.status().routine!.value, '[true,2,192]')
  })

  it("The number of tool calls and tasks has no limit: six hundred calls run in one go; the log has only a single summary and isn't flooded", async (t) => {
    const h = setup(t, { callsPerSecond: 100_000 })
    await modelCalls(h, 'start_routine', { code: `let n = 0\nfor (let i = 0; i < 600; i++) if ((await tool('get_status')).ok) n++\nreturn n`, name: 'Six hundred steps' })
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done', 20_000)
    assert.deepEqual([h.agent.status().routine!.value, h.agent.status().routine!.calls], ['600', 600])
    const log = h.log.recent(0, 500)
    assert.equal(log.filter((e) => e.kind === 'tool_call' || e.kind === 'tool_result').filter((e) => e.who === 'get_status').length, 0)
    const summary = log.filter((e) => e.kind === 'run')
    assert.deepEqual(summary.map((e) => [e.run!.calls, e.run!.errors, e.run!.status]), [[600, 0, 'done']])
    assert.equal(h.runLogs.read(summary[0]!.run!.file!, 0, 1).total, 602)
  })

  it('Numbers go on from the records kept, so a brain that starts again gives no id a second time', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    const logs = new RunLogStore(tmp.dir)
    assert.deepEqual([logs.next('r'), logs.next('p')], [1, 1])
    logs.append(logs.create('routine', 'r9', 1_000), { t: 'log', time: 1_000, text: '' })
    logs.append(logs.create('routine', 'r12', 500), { t: 'log', time: 500, text: '' })
    logs.append(logs.create('program', 'p3', 2_000), { t: 'log', time: 2_000, text: '' })
    assert.deepEqual([logs.next('r'), logs.next('p')], [13, 4])
    const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir }) })
    t.onTestFinished(() => h.agent.stop())
    assert.match(await modelCalls(h, 'start_routine', { code: 'return 1', name: 'One' }), /^Routine r13 \("One"\) started/)
  })

  it('A routine that runs for a long time: once the record of the run is large, later steps keep only the beginning of the result and state how long it was (parameters and success are still noted), and a step that failed is still kept in full', async (t) => {
    // Once the record has 1500 characters only beginnings are kept
    const h = setup(t, { callsPerSecond: 100_000 }, { runLogFullTextBytes: 1500 })
    h.game.handlers['world.drawers'] = () => ({ controller: { x: 1, y: 64, z: 1 }, drawers: 30, slotsTotal: 30, slotsUsed: 30, slots: Array.from({ length: 30 }, (_, n) => ({ x: 2 + n, y: 64, z: 1, slot: 0, id: 'minecraft:coal', meta: 0, name: 'Coal', count: 40 + n, room: 2000 })), total: 30, offset: 0 })
    await modelCalls(h, 'start_routine', { code: `for (let i = 0; i < 4; i++) await tool('list_drawers', { x: 1, y: 64, z: 1 })\nawait tool('withdraw_items', { container: { x: 1 } })\nreturn 1` })
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done', 10_000)
    const file = h.log.recent(0, 100).find((e) => e.kind === 'run')!.run!.file!
    const calls = h.runLogs.read(file).records.filter((r) => r.t === 'call')
    const whole = calls[0]!.t === 'call' ? calls[0]!.text.length : 0
    assert.ok(whole > 1500, `one result is ${whole} characters`)
    assert.deepEqual(
      calls.map((r) => (r.t === 'call' ? [r.n, r.tool, r.ok, r.text.length, r.textLength ?? null] : [])),
      [
        [1, 'list_drawers', true, whole, null],
        // After the 1st the record is already over 1500: from then on only the first 400 characters are kept (plus an
        // ellipsis), stating how long it was
        [2, 'list_drawers', true, 401, whole],
        [3, 'list_drawers', true, 401, whole],
        [4, 'list_drawers', true, 401, whole],
        [5, 'withdraw_items', false, 'Invalid arguments for withdraw_items: items is required; container.y is required; container.z is required'.length, null],
      ],
    )
  })

  it('Rate limit: at most so many tool calls per second, and more wait a moment by themselves instead of failing; a step that failed has an entry of its own in the log', async (t) => {
    const h = setup(t, { callsPerSecond: 5 })
    const started = Date.now()
    await modelCalls(h, 'start_routine', { code: `let ok = 0\nfor (let i = 0; i < 11; i++) if ((await tool('get_status')).ok) ok++\nconst bad = await tool('withdraw_items', { container: { x: 1 } })\nreturn [ok, bad.ok]` })
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done', 10_000)
    // 12 calls at 5 per second: the 11th and 12th have to wait for the 3rd second
    assert.ok(Date.now() - started >= 1900, `took ${Date.now() - started} ms`)
    assert.equal(h.agent.status().routine!.value, '[11,false]')
    const errors = h.log.recent(0, 200).filter((e) => e.kind === 'tool_result' && e.isError)
    assert.deepEqual(errors.map((e) => [e.who, e.text]), [['withdraw_items', '[routine r1 #12] Invalid arguments for withdraw_items: items is required; container.y is required; container.z is required']])
    assert.match(errors[0]!.detail!, /^Arguments: \{"container":\{"x":1\}\}\n\nInvalid arguments for withdraw_items: /)
  })

  it('When it wants longer than the maximum the owner set, it gets the maximum, and the result of starting it says so truthfully', async (t) => {
    const h = setup(t, { maxWallMs: 90 * 60_000 })
    const WAIT = `await tool('go_to', { x: 5, z: 5 }); return 1`
    assert.match(await modelCalls(h, 'start_routine', { code: WAIT, minutes: 600 }), /started in the background\. It may run for 90 minutes, the longest your owner allows \(you asked for 600\)\. It runs on its own: /)
    await modelCalls(h, 'stop_routine', {}, 'Alu stop')
    assert.match(await modelCalls(h, 'start_routine', { code: WAIT, minutes: 45 }, 'Alu once more'), /It may run for up to 45 minutes\./)
    await modelCalls(h, 'stop_routine', {}, 'Alu stop')
    assert.match(await modelCalls(h, 'start_routine', { code: WAIT }, 'Alu a third time'), /It may run for up to 120 minutes\./)
  })

  it('Tools in a routine go the same way as when the model calls them: wrong parameters are refused in the same way and the program gets a failed result; a routine can neither start another routine nor run a program', async (t) => {
    const h = setup(t)
    await modelCalls(h, 'start_routine', {
      code: `
        const bad = await tool('withdraw_items', { container: { x: 1 } })
        const nested = await tool('start_routine', { code: 'return 1' })
        const unknown = await tool('fly_to_the_moon', {})
        return [bad.ok, bad.text, nested.text, unknown.ok].join(' | ')`,
    })
    await waitFor('the routine ended', () => h.agent.status().routine?.status !== 'running')
    const view = h.agent.status().routine!
    assert.equal(view.status, 'limit')
    // Three failures in a row: stop
    assert.match(view.ending!, /^3 tool calls failed in a row; the last: There is no tool named "fly_to_the_moon"/)
    assert.deepEqual(view.recent.map((c) => [c.tool, c.ok, c.result.slice(0, 40)]), [
      ['withdraw_items', false, 'Invalid arguments for withdraw_items: it'],
      ['start_routine', false, 'start_routine cannot be called from insi'],
      ['fly_to_the_moon', false, 'There is no tool named "fly_to_the_moon"'],
    ])
    assert.match(view.recent[0]!.result, /^Invalid arguments for withdraw_items:/)
    assert.equal(h.game.callsOf('task.start').length, 0)
  })

  it('Limits: when the total time is up or the program itself computes without end, it stops and wakes the model, saying which limit it was', async (t) => {
    // Total duration: 1 minute would take too long, so the limit is set to 300 ms here; it is stuck waiting for a
    // task
    const slow = setup(t, { wallMs: 300 })
    await modelCalls(slow, 'start_routine', { code: `await tool('go_to', { x: 5, z: 5 }); return 'done'` })
    await waitFor('stopped at the time limit', () => slow.agent.status().routine?.status === 'limit')
    assert.match(slow.agent.status().routine!.ending!, /^it ran for 0 minutes, the time it was given$/)
    assert.match(endings(slow)[0]!, /^Routine r1 \(.*\) stopped: ran for the full 0 minutes it was given$/)
    // The task it was waiting for was cancelled
    assert.deepEqual(slow.game.callsOf('task.cancel'), [{ bot: 'Alu', id: 't1' }])
    await waitFor('the model was woken', () => /was STOPPED at a limit: it ran for/.test(slow.llm.lastUserText(slow.llm.requests.length - 1)))

    const busy = setup(t, { computeMs: 300 })
    await modelCalls(busy, 'start_routine', { code: `await tool('get_status'); for (;;) {}` })
    await waitFor('stopped for computing too long', () => busy.agent.status().routine?.status === 'limit', 8000)
    assert.match(busy.agent.status().routine!.ending!, /^the program itself computed for more than 0\.3 s \(waiting for tools is not counted\)/)
    assert.match(endings(busy)[0]!, /^Routine r1 \(.*\) stopped: the program itself computed for more than 0\.3 s \(time spent waiting for tools does not count\)$/)

    const broken = setup(t)
    await modelCalls(broken, 'start_routine', { code: `const x = await tool('get_status')\nx.data.nope.deeper` })
    await waitFor('failed', () => broken.agent.status().routine?.status === 'failed')
    assert.match(broken.agent.status().routine!.ending!, /^the program failed at line 2: TypeError: /)
    assert.match(endings(broken)[0]!, /^Routine r1 \(.*\) stopped: the program failed at line 2: TypeError: /)
  })

  it('Stopping: when the model uses stop_routine, the owner presses stop on the panel, or someone cancels the task it is on, the routine stops and the task it started is canceled', async (t) => {
    const h = setup(t)
    const WALK = `await tool('go_to', { x: 50, z: 50 }); await tool('go_to', { x: 0, z: 0 }); return 'back'`
    await modelCalls(h, 'start_routine', { code: WALK, name: 'Walk back and forth' })
    await taskStarted(h, 1)
    assert.match(await modelCalls(h, 'start_routine', { code: 'return 1' }, 'Alu one more'), /^routine r1 \("Walk back and forth"\) is still running: wait for it, or stop it with stop_routine$/)
    assert.equal(await modelCalls(h, 'stop_routine', {}, 'Alu stop'), 'The routine was stopped. Where it stopped and its log come to you as an event.')
    assert.deepEqual([h.agent.status().routine!.status, h.agent.status().routine!.ending], ['stopped', 'you stopped it with stop_routine'])
    assert.deepEqual(h.game.callsOf('task.cancel'), [{ bot: 'Alu', id: 't1' }])
    // Once stopped it doesn't start a second task
    h.agent.handleEvent(taskEnded('t1', 'canceled', { type: 'goto' }))
    await h.agent.whenIdle()
    assert.equal(h.game.callsOf('task.start').length, 1)
    assert.equal(await modelCalls(h, 'stop_routine', {}, 'Alu stop again'), 'No routine is running.')

    // Stopped by the owner on the panel
    await modelCalls(h, 'start_routine', { code: WALK }, 'Alu walk again')
    await taskStarted(h, 2)
    assert.equal(h.agent.stopRoutine(), true)
    assert.deepEqual([h.agent.status().routine!.id, h.agent.status().routine!.status, h.agent.status().routine!.ending], ['r2', 'stopped', 'your owner stopped it on the control panel'])
    assert.equal(h.agent.stopRoutine(), false)

    // The task it was doing was cancelled by someone else (the owner cancelled it on the panel, or the model started
    // another)
    await h.agent.whenIdle()
    await modelCalls(h, 'start_routine', { code: WALK }, 'Alu a third time')
    await taskStarted(h, 3)
    h.agent.handleEvent(taskEnded('t3', 'canceled', { type: 'goto' }))
    await waitFor('stopped because its task was canceled', () => h.agent.status().routine?.status === 'stopped')
    assert.equal(h.agent.status().routine!.ending, 'its task t3 (goto) was canceled by someone else')
    // The three log entries for the owner: how each was stopped, in the bot's language
    assert.deepEqual(endings(h).map((text) => text.replace(/^Routine r\d \([^)]*\) /, '')), ['stopped: the bot stopped it with stop_routine', 'stopped: the owner stopped it on the panel', 'stopped: its task t3 (goto) was canceled by someone else'])
    assert.equal(h.game.callsOf('task.start').length, 3)
  })

  it('A task that is done at once, with "done" arriving before the answer "started": the routine still goes on right away, and the model isn\'t woken for the routine\'s tasks', async (t) => {
    const h = setup(t)
    // The task ends at the very moment the body answers "task started": the event of its end is handled before the
    // tool gets the answer
    const start = h.game.handlers['task.start']!
    h.game.handlers['task.start'] = (p) => {
      const res = start(p) as { task: { id: string; type: string } }
      h.agent.handleEvent(taskEnded(res.task.id, 'done', { type: res.task.type, result: { moved: 5 } }))
      return res
    }
    await modelCalls(h, 'start_routine', { code: TIDY, name: 'Sort the drawers' })
    const turns = h.llm.requests.length
    h.llm.enqueue(reply('Done moving.'))
    // Without relying on the fallback of "asking by itself every few seconds": the three tasks should be done quickly
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done', 2500)
    const view = h.agent.status().routine!
    assert.deepEqual([view.value, view.calls, view.actions], ['10', 4, 3])
    await waitFor('the model was told once', () => sentToTalk(h).includes('Done moving.'))
    await h.agent.whenIdle()
    const seen = h.llm.requests.slice(turns).map((_, n) => h.llm.lastUserText(turns + n)).join('\n')
    assert.match(seen, /The routine you started has an outcome/)
    assert.doesNotMatch(seen, /Task t\d+ \((withdraw|deposit)\) finished/)
    // These tasks have ended and aren't watched as "tasks whose end hasn't been seen" any more
    assert.deepEqual(h.agent.status().trackedTasks, [])
  })

  it('A routine is still running when the brain restarts: it stops and the task it was waiting for is canceled; after the restart the model is told at which step it stopped, with its log', async (t) => {
    const h = setup(t)
    await modelCalls(h, 'start_routine', { code: `log('going'); await tool('go_to', { x: 50, z: 50 }); return 'there'`, name: 'Walk there' })
    await taskStarted(h, 1)
    await h.agent.whenIdle()
    await h.agent.stop()
    assert.deepEqual(h.game.callsOf('task.cancel'), [{ bot: 'Alu', id: 't1' }])

    const turns = h.llm.requests.length
    const again = h.restart()
    t.onTestFinished(() => again.agent.stop())
    await waitFor('the model was woken after the restart', () => h.llm.requests.length > turns)
    const woken = h.llm.lastUserText(turns)
    assert.match(woken, /Your routine had not finished when the brain restarted, so it was stopped/)
    assert.match(woken, /Routine r1 \("Walk there"\) was STOPPED: the brain was shut down or restarted\. 1 tool call\(s\), 1 task\(s\)/)
    assert.match(woken, /Its log \(last 1 line\(s\)\):\n {2}going/)
  })

  it("A routine's log keeps only the last 40 lines, and a return value that is too long shows only its beginning: the message that wakes it states how much was kept of how much, so that it doesn't take a part for the whole", async (t) => {
    const h = setup(t)
    await modelCalls(h, 'start_routine', { code: `for (let i = 0; i < 60; i++) log('step ' + i)\nawait tool('get_status')\nreturn 'z'.repeat(9000)`, name: 'Talkative' })
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done')
    await waitFor('the model was woken', () => /The routine you started has an outcome/.test(h.llm.lastUserText(h.llm.requests.length - 1)))
    const woken = h.llm.lastUserText(h.llm.requests.length - 1)
    // The return value: at most as long as a tool result (6000 here)
    assert.match(woken, /\nIt returned \(CUT: this is only the first 6000 of 9000 characters, the most a returned value holds\. To get the rest, have the program return less: the fields it needs from r\.data, or a summary\): z{6000}\n/)
    assert.match(woken, /\nLast 1 call\(s\), the first line of each result:\n- #1 get_status \{\} → /)
    assert.match(woken, /\nIts log \(last 40 of 60 line\(s\); the earlier ones are not kept\):\n {2}step 20\n {2}step 21\n/)
    assert.match(woken, /\n {2}step 58\n {2}step 59\n/)
  })

  it("Once a routine's log is full (4000 characters in all), later log calls aren't kept: it is told so both when it looks at the progress and when it is woken at the end, that the lines above aren't the last the program said", async (t) => {
    const h = setup(t)
    // 100 lines of a little over a hundred characters: four thousand characters fit only about the first forty
    await modelCalls(h, 'start_routine', { code: `for (let i = 0; i < 100; i++) log('line ' + i + ' ' + 'x'.repeat(92))\nawait tool('go_to', { x: 5, z: 5 })\nreturn 'there'` })
    await taskStarted(h, 1)
    const status = await modelCalls(h, 'routine_status', {}, 'Alu how far are you')
    assert.match(status, /\n {2}line 0 x+\n/)
    assert.match(status, /\n {2}… \(its log is full: a program's log holds 4000 characters in all, so the lines it logged after this point were cut short or dropped\)$/)
    assert.doesNotMatch(status, /line 99 /)
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'goto' }))
    await waitFor('the model was woken', () => /The routine you started has an outcome/.test(h.llm.lastUserText(h.llm.requests.length - 1)))
    const lost = /\n {2}… \(its log is full: a program's log holds 4000 characters in all, so (\d+) line\(s\) it logged after this point were cut short or dropped\)\n/.exec(h.llm.lastUserText(h.llm.requests.length - 1))
    assert.ok(lost, h.llm.lastUserText(h.llm.requests.length - 1).slice(-400))
    assert.ok(Number(lost[1]) >= 60 && Number(lost[1]) <= 62, lost[1])
  })

  it("A routine waits for a machine to finish and then collects (feedback book f20: it wrote setTimeout as usual in JavaScript, which used to be a ReferenceError): put in and leave → look at the machine now and then → collect once it is idle; the waiting doesn't count as the program's own computing time, and the message that wakes it and the log state how many waits and how long", async (t) => {
    // The program itself may only compute for 0.1 seconds: if the 2 seconds of waiting counted, it would have been
    // stopped long ago
    const h = setup(t, { computeMs: 100 })
    const HAMMER = { x: 5, y: 64, z: 5 }
    let looks = 0
    h.game.handlers['world.machines'] = () => {
      looks++
      return { machines: [{ ...HAMMER, name: 'Steam Forge Hammer', id: 'gregtech:gt.blockmachines', meta: 1, recipes: 'Forge Hammer', active: looks < 4, dist: 0 }], total: 1 }
    }
    const code = `
const r = await tool('process_items', { machine: ${JSON.stringify(HAMMER)}, inputs: [{ id: 'minecraft:cobblestone', count: 64 }], leave: true })
if (!r.ok) return 'not started: ' + r.text
let looked = 0
for (let k = 0; k < 20; k++) {
  await new Promise((resolve) => setTimeout(resolve, 500))
  looked++
  const m = (await tool('find_machines', { at: ${JSON.stringify(HAMMER)}, radius: 1 })).data.machines[0]
  if (!m.active) break
}
await wait(0.5)
const w = await tool('withdraw_items', { container: ${JSON.stringify(HAMMER)}, items: [{ id: 'minecraft:gravel', count: 64 }] })
return looked + ' looks, took ' + w.data.result.moved`
    await modelCalls(h, 'start_routine', { code, name: 'Steam hammer gravel in batches' })
    await taskStarted(h, 1)
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'process', result: { put: 64, left: true } }))
    // Looking at the progress while it waits: it says that it is waiting and for how long
    await waitFor('it is waiting', () => h.agent.status().routine?.current?.tool === 'wait')
    assert.match(await modelCalls(h, 'routine_status', {}, 'Alu how far are you'), /\nNow waiting for: wait 0\.5 s, for \d+ s\./)
    await taskStarted(h, 2)
    assert.deepEqual(h.game.callsOf('task.start')[1]!.task, { type: 'withdraw', container: HAMMER, items: [{ id: 'minecraft:gravel', count: 64 }], dig: false })
    const turns = h.llm.requests.length
    h.llm.enqueue(reply('Collected.'))
    h.agent.handleEvent(taskEnded('t2', 'done', { type: 'withdraw', result: { moved: 64 } }))
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done', 10_000)
    assert.equal(h.agent.status().routine!.value, '4 looks, took 64')
    await waitFor('the model was woken', () => h.llm.requests.length > turns)
    // It looked at the machine four times with half a second before each (setTimeout), and half a second more before
    // fetching (wait): 2.5 seconds in all
    assert.match(h.llm.lastUserText(turns), /Routine r1 \("Steam hammer gravel in batches"\) finished: the program finished\. 6 tool call\(s\), 2 task\(s\), 5 wait\(s\) of its own \(2\.5 s in all\), \d+ s in all\./)
    const summary = h.log.recent(0, 200).filter((e) => e.kind === 'run')
    assert.match(summary[0]!.text, /^Routine r1 \(Steam hammer gravel in batches\): finished, tool calls: 6, tasks started: 2, errors: 0, waits: 5 \(2.5 s in all\), \d+ s$/)
    // This run's record has every wait (so the owner can see on the panel where it waited and for how long)
    const records = h.runLogs.read(summary[0]!.run!.file!).records
    assert.deepEqual(records.map((r) => (r.t === 'call' ? r.tool : r.t === 'wait' ? `wait ${r.ms}` : r.t)), ['start', 'process_items', 'wait 500', 'find_machines', 'wait 500', 'find_machines', 'wait 500', 'find_machines', 'wait 500', 'find_machines', 'wait 500', 'withdraw_items', 'end'])
  })

  it('Waiting longer than the time the routine has left: the wait is refused at once, saying how much is left, and a program that catches this can wrap up by itself; stopped in the middle of waiting, it stops waiting', async (t) => {
    const h = setup(t, { wallMs: 60_000 })
    await modelCalls(h, 'start_routine', { code: `try { await wait(120) } catch (e) { return 'could not: ' + e.message }` })
    await waitFor('the routine finished', () => h.agent.status().routine?.status === 'done')
    assert.match(h.agent.status().routine!.value!, /^could not: wait\(120\): this routine may run 1 minute\(s\) in all and about 59 s of that are left, so it would be stopped during this wait\. Wait less, or have the program return what it has done/)

    // A long wait that the owner stops on the panel halfway: stops at once instead of waiting to the end
    await h.agent.whenIdle()
    await modelCalls(h, 'start_routine', { code: `await wait(40); return 'waited'` }, 'Alu wait a little')
    await waitFor('it is waiting', () => h.agent.status().routine?.current?.tool === 'wait')
    const stoppedAt = Date.now()
    assert.equal(h.agent.stopRoutine(), true)
    await waitFor('stopped', () => h.agent.status().routine?.status === 'stopped')
    assert.ok(Date.now() - stoppedAt < 2000)
  })

  it('A program in run_program can wait too, within the 90 s it has in all: a short wait and a setTimeout go through, and a wait past the time left is refused on the spot, saying how much is left and what to do for a longer one', async (t) => {
    const h = setup(t)
    const res = await modelCalls(h, 'run_program', { code: `const out = []
const before = Date.now()
await wait(0.2)
await new Promise((r) => setTimeout(r, 100))
out.push(Date.now() - before >= 290)
try { await wait(600) } catch (e) { out.push(e.message) }
return out.join(' | ')` })
    assert.match(res, /^Returned: true \| wait\(600\): this program runs inside your turn and may take 90 s in all, of which about (89|9\d) s are left\. Wait less; for longer waits run the program in the background with start_routine, or end your turn \(a task that ends wakes you, and set_reminder wakes you after the minutes you give\)$/m)
  })

  it('In run_program a mistyped tool name is told as a name that does not exist, not as a tool to start a routine for; a refused wait nobody caught fails the program at the line that asked', async (t) => {
    const h = setup(t)
    const typo = await modelCalls(h, 'run_program', { code: "return (await tool('list_drawer', { x: 1, y: 64, z: 1 })).text" })
    assert.match(typo, /^Returned: There is no tool named "list_drawer"\. The closest a program here can call: list_drawers, /m)
    assert.doesNotMatch(typo, /^Returned: .*start_routine/m)
    const waited = await modelCalls(h, 'run_program', { code: 'const n = 1\nawait wait(600)\nreturn n' })
    assert.match(waited, /^The program failed at line 2, column \d+: Error: wait\(600\): this program runs inside your turn/)
  })

  it('A program in run_program can call tools too, but only those that look things up: the result comes back at once; starting a task is refused, pointing to start_routine', async (t) => {
    const h = setup(t)
    const result = await modelCalls(h, 'run_program', {
      code: `
        const found = await tool('list_drawers', { x: 1, y: 64, z: 1 })
        const walk = await tool('go_to', { x: 1, z: 1 })
        return found.data.slots.map((s) => s.count).join('+') + ' / ' + walk.ok + ' / ' + walk.text.slice(0, 60)`,
    })
    // The refused call is named in the result too: a program that didn't look at walk.ok would return as if all went
    // well
    assert.match(result, /^The program finished in [\d.]+ s\.\n1 of its 2 tool call\(s\) failed:\n- go_to \{"x":1,"z":1\} → go_to cannot be called from run_program: a program there can only look things up [^\n]*\nReturned: 40\+7 \/ false \/ go_to cannot be called from run_program: a program there can$/)
    assert.equal(h.game.callsOf('task.start').length, 0)
    assert.equal(h.agent.status().routine, undefined)
    // The tools a program calls are gathered in one summary; the refused one counts as an error and has an entry of
    // its own
    const log = h.log.recent(0, 100)
    assert.deepEqual(log.filter((e) => e.kind === 'run').map((e) => [e.run!.kind, e.run!.id, e.run!.calls, e.run!.errors, e.run!.status]), [['program', 'p1', 2, 1, 'done']])
    assert.ok(log.some((e) => e.kind === 'tool_result' && e.isError && e.who === 'go_to' && e.text.startsWith('[program p1 #2] go_to cannot be called from run_program')))
  })
})
