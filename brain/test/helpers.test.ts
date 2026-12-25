// Helpers (src/agent/helpers.ts): the part of the mind that a line sends off to think about one thing.
// The entry is the whole agent (h.agent, two real lines): the talk line's model calls ask and gets the answer as that
// call's result, the work line's model calls start_helper and is woken by what the helper hands back, and both use
// helper_status → the helper thinks step by step with a model of its own. The game is a fake server that answers by
// method name, and the models are fake ones that answer by script; the one that draws a draft uses the real sandbox.
// Automatic logout connects the real Presence to h.agent.busy(); a restart builds another agent on the same data
// directory.

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { Presence } from '../src/agent/presence.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { LlmError } from '../src/llm/index.ts'
import type { GenerateRequest, GenerateResult } from '../src/llm/index.ts'
import { ConfigStore, normalizeConfig } from '../src/store/config.ts'
import { HelperStore } from '../src/store/helpers.ts'
import { HELPER_TOOLS, TALK_TOOLS, WORK_TOOLS } from '../src/tools/index.ts'
import { chat, lineCalls, llmDown, makeAgent, reply, told } from './agent-harness.ts'
import type { AgentHarness, MakeAgentOptions, ScriptedLlm } from './agent-harness.ts'
import { reachable, tmpDir, waitFor } from './helpers.ts'

const TASK = 'The owner Steve wants 64 steel plates and asks whether the steel ingots in the storage are enough.\nLook up how steel plates are made and how many steel ingots the storage has, and work out how many are missing.'
const HELPER_SYSTEM = /^You are the part of Alu's mind that she sent out to think about one thing\./

function setup(t: { onTestFinished(fn: () => void | Promise<void>): void }, opts: MakeAgentOptions = {}): AgentHarness {
  const h = makeAgent({ helper: true, ...opts })
  t.onTestFinished(async () => {
    await h.agent.stop()
    h.cleanup()
  })
  return h
}

/**
 * A model that is "thinking" for a step: it doesn't return before it is let go (release); when stopped (the request's
 * signal aborts) it throws aborted like a real adapter.
 * then is what it answers once let go.
 */
function held(then: () => GenerateResult = () => reply('')): { fn: (req: GenerateRequest) => Promise<GenerateResult>; release(): void; asked: Promise<void> } {
  let release!: () => void
  let asked!: () => void
  const opened = new Promise<void>((resolve) => (release = resolve))
  const askedP = new Promise<void>((resolve) => (asked = resolve))
  const fn = (req: GenerateRequest): Promise<GenerateResult> =>
    new Promise((resolve, reject) => {
      asked()
      const onAbort = (): void => reject(new LlmError('aborted', 'the request was aborted'))
      if (req.signal?.aborted) return onAbort()
      req.signal?.addEventListener('abort', onAbort, { once: true })
      void opened.then(() => resolve(then()))
    })
  return { fn, release, asked: askedP }
}

/** The result of a certain tool call in the n-th request of a line's model. */
function toolResult(llm: ScriptedLlm, n: number, callId: string): string {
  const messages = llm.requests[n]!.messages
  const part = messages[messages.length - 1]!.content.find((p) => p.type === 'tool_result' && p.toolCallId === callId)
  assert.ok(part && part.type === 'tool_result', `no result for ${callId}`)
  return part.content
}

/** The result of a certain tool call in a helper's n-th request. */
function helperResult(h: AgentHarness, n: number, callId: string): { content: string; isError: boolean } {
  const messages = h.helper!.requests[n]!.messages
  const part = messages[messages.length - 1]!.content.find((p) => p.type === 'tool_result' && p.toolCallId === callId)
  assert.ok(part && part.type === 'tool_result', `no result for ${callId}`)
  return { content: part.content, isError: part.isError === true }
}

/** Whether any request of this line's model shows a helper's end as an event. */
function sawHelperEvent(llm: ScriptedLlm): boolean {
  return llm.requests.some((_, n) => llm.lastUserText(n).includes('which you sent out'))
}

describe('helpers: the talk line asks', () => {
  it('Answered within the wait: the result of ask is what the helper handed back, in full; the helper has its own model, prompt and list and the question as its task; no helper event follows, and nothing goes into the game chat', async (t) => {
    const h = setup(t)
    h.memory.set('storage', 'The main storage is at (100,64,200)')
    // What is handed back is long: not a character may be missing
    const answer = `Conclusion: 64 steel plates take 96 steel ingots (the bending machine makes 2 plates from 3 ingots), the main storage has 64, so 32 are missing.\n${'detail;'.repeat(500)}`
    const first = held(() => reply('First a look at the inventory', [{ id: 'k1', name: 'get_status' }]))
    h.helper!.enqueue(first.fn, reply(answer))
    h.talk.enqueue(reply('', [{ id: 'c1', name: 'ask', input: { question: TASK } }]), reply('32 steel ingots are missing.'))
    h.agent.handleEvent(chat('Steve', 'Alu are there enough steel ingots for 64 steel plates'))

    // The talk line's turn waits in the tool while the helper thinks
    await first.asked
    assert.equal(h.talk.requests.length, 1)
    assert.deepEqual([h.agent.helpers.busy(), h.agent.talk.idle()], [true, false])
    // A waiting ask is not one of those thinking in the background: helper_status without an id doesn't list it
    assert.match(h.agent.helpers.access('talk').status(undefined, false), /^No helper is thinking now \(at most 3 at once\)\./)

    // Its own context: the helper's prompt (with her memory, read-only), the helper's list, the question the talk
    // line wrote
    const req = h.helper!.requests[0]!
    assert.match(req.system, HELPER_SYSTEM)
    assert.match(req.system, /# Her memory \(read-only: this is the same one both lines see every turn\)\n.*The main storage is at \(100,64,200\)/)
    assert.equal(req.system.includes('set_base_method'), false)
    const opening = req.messages[0]!.content[0]!
    assert.ok(opening.type === 'text' && opening.text.startsWith(`[Your task] (written by the talk line)\n${TASK}\n\n[Current state] (when you were sent out)\n`), JSON.stringify(opening))
    assert.equal(req.messages.length, 1)
    // The talk line's model wasn't used to think about the helper's question (the helper has a model of its own)
    assert.ok(h.talk.requests.every((r) => !HELPER_SYSTEM.test(r.system)))

    first.release()
    await waitFor('the talk line saw the answer', () => h.talk.requests.length === 2)
    assert.equal(toolResult(h.talk, 1, 'c1'), answer)
    await h.agent.whenIdle()
    assert.equal(h.agent.helpers.busy(), false)
    // The answer came as the tool result: no event woke the talk line for it, and the work line heard nothing
    assert.equal(h.talk.requests.length, 2)
    assert.deepEqual([sawHelperEvent(h.talk), h.llm.requests.length], [false, 0])
    // Internal words: not a sentence was said in the game
    assert.deepEqual(h.game.said, [])

    // The whole course is saved, marked as one that was asked
    const record = h.helperStore.get('h1')!
    assert.deepEqual([record.asked, record.from, record.status, record.steps, record.final, record.task], [true, undefined, 'done', 2, answer, TASK])
    assert.deepEqual(h.helperStore.state(), { nextId: 2, running: [] })
    const relay = h.log.recent(0, 500).find((e) => e.agent === 'helper' && e.kind === 'relay')!
    assert.deepEqual([relay.relay, relay.detail], [{ type: 'helper', from: 'helper', to: 'talk' }, answer])
  })

  it('The helper ends otherwise than done within the wait: the result of ask says how it ended and gives the last thing it wrote', async (t) => {
    const h = setup(t)
    h.helper!.enqueue(reply('Halfway through', [{ name: 'get_status' }]), llmDown('context_length'))
    const res = await lineCalls(h, 'talk', 'ask', { question: TASK })
    assert.match(res.content, /^Helper h1 ran out of context after 1 step\(s\), \d+ s\. The model interface said the context was too long \(at step 2\); helpers do not compact their history, so it stopped here\. Below is the last thing it wrote before that\.\nHalfway through$/)
    assert.equal(sawHelperEvent(h.talk), false)
  })

  it('The wait runs out: the result says there is no answer yet and which helper goes on with it; the turn ends as usual, the helper is listed with those thinking, and what it hands back when done wakes the talk line as an event in full', async (t) => {
    const h = setup(t, { askWaitMs: 40 })
    const answer = 'Conclusion: 32 steel ingots are missing.'
    const second = held(() => reply(answer))
    h.helper!.enqueue(reply('The steel ingots are in the main storage', [{ name: 'get_status' }]), second.fn)
    h.talk.enqueue(reply('', [{ id: 'c1', name: 'ask', input: { question: TASK } }]), reply('Still working it out.'))
    h.agent.handleEvent(chat('Steve', 'Alu are there enough steel ingots for 64 steel plates'))
    await waitFor('the talk turn ended', () => h.talk.requests.length === 2 && h.agent.talk.idle())
    assert.match(
      toolResult(h.talk, 1, 'c1'),
      /^No answer yet: it has not finished after 0 s\. Helper h1 goes on with it \([01] of at most 40 steps so far\), and what it hands back comes to you as an event that wakes you\. Until then you do not have the answer: say so if someone is waiting, and do not guess it\. helper_status with id "h1" shows how far it is\.$/,
    )
    await second.asked
    // From here on it is one of those thinking in the background
    assert.match(h.agent.helpers.access('talk').status(undefined, false), /^Thinking now \(1 of at most 3\):\n- h1: /)
    h.agent.handleEvent(chat('Steve', 'Alu well?'))
    await waitFor('the talk line was asked again', () => h.talk.requests.length === 3)
    assert.match(h.talk.lastUserText(2), /\nHelpers \(the ones you sent out to think things through; at most 3 think at once, and what each hands back when it is done wakes you\):\n {2}h1: thinking about step 2 /)
    await waitFor('the talk turn ended', () => h.agent.talk.idle())
    assert.equal(sawHelperEvent(h.talk), false)

    second.release()
    await waitFor('the talk line was woken by the helper', () => h.talk.requests.length === 4)
    const seen = h.talk.lastUserText(3)
    assert.match(seen, /\[For you to handle\]\n\[[\d:]+\] Helper h1, which you sent out, finished thinking \(2 steps, \d+ seconds?\)\.\n/)
    assert.ok(seen.includes(`  What you gave it (as you wrote it then): ${TASK}\n`))
    assert.ok(seen.includes(`  What it handed back (verbatim; only you can see it):\n${answer}\n`))
    assert.match(seen, /\[Who is talking to you\] No one spoke to you this turn\./)
    await h.agent.whenIdle()
    assert.deepEqual([h.helperStore.get('h1')!.asked, h.helperStore.get('h1')!.status, h.llm.requests.length], [true, 'done', 0])
  })

  it("The turn's abort signal fires while ask waits: ask returns saying the turn was interrupted, the helper goes on thinking, and what it hands back comes as an event", async (t) => {
    const h = setup(t)
    const gate = held(() => reply('Conclusion: enough.'))
    h.helper!.enqueue(gate.fn)
    const turn = new AbortController()
    const asking = h.agent.helpers.access('talk').ask(TASK, turn.signal)
    await gate.asked
    turn.abort()
    assert.match(await asking, /^No answer yet: your turn was interrupted\. Helper h1 goes on with it \(0 of at most 40 steps so far\), and what it hands back comes to you as an event that wakes you\./)
    assert.deepEqual([h.agent.helpers.busy(), h.agent.helperOverview().running.map((r) => r.id)], [true, ['h1']])
    gate.release()
    await waitFor('the helper event reached the talk line', () => sawHelperEvent(h.talk))
    await h.agent.whenIdle()
    assert.equal(h.helperStore.get('h1')!.status, 'done')
  })

  it('A waiting ask does not take one of the 3 places: three more can be sent while it waits, and with three thinking an ask is still answered', async (t) => {
    const h = setup(t)
    const asked = held(() => reply('Answer: 12 firebricks.'))
    const gates = [held(), held(), held()]
    h.helper!.enqueue(asked.fn, ...gates.map((g) => g.fn), reply('Answer: 96 steel ingots.'))
    h.talk.enqueue(reply('', [{ id: 'c1', name: 'ask', input: { question: 'What is blast furnace 1 missing?' } }]), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu what is blast furnace 1 missing'))
    await asked.asked
    // The work line sends its three while the ask waits
    const work = h.agent.helpers.access('work')
    for (const n of [1, 2, 3]) assert.match(work.start(`Task ${n}`), new RegExp(`^Helper h${n + 1} is thinking about it now .* ${n} of 3 helpers are thinking now\\.$`))
    assert.match(work.start('Task 4'), /^Not started: 3 helpers are already thinking, the most there can be at once:\n- h2: "Task 1" .*\n- h3: "Task 2" .*\n- h4: "Task 3" /)
    await Promise.all(gates.map((g) => g.asked))
    asked.release()
    await waitFor('the talk line saw the answer', () => h.talk.requests.length === 2)
    assert.equal(toolResult(h.talk, 1, 'c1'), 'Answer: 12 firebricks.')
    await waitFor('the talk turn ended', () => h.agent.talk.idle())

    // All three places taken: ask still sends one and gets its answer
    assert.equal(h.agent.helperOverview().running.length, 3)
    const second = await lineCalls(h, 'talk', 'ask', { question: 'How many steel ingots do 64 plates take?' })
    assert.deepEqual([second.isError, second.content], [false, 'Answer: 96 steel ingots.'])
    assert.deepEqual([h.agent.helperOverview().running.map((r) => r.id), h.helperStore.get('h5')!.asked], [['h2', 'h3', 'h4'], true])
  })

  it('ask needs a question: an empty one is refused without sending anyone', async (t) => {
    const h = setup(t)
    const res = await lineCalls(h, 'talk', 'ask', { question: '   ' })
    assert.deepEqual([res.isError, res.content, h.helperStore.state().nextId], [true, 'question is empty', 1])
  })
})

describe('helpers: the work line sends one out', () => {
  it('start_helper returns its number at once and the work line goes on; the helper thinks step by step with its own model, prompt and list, its opening says the work line wrote the task, and what it hands back when done wakes the work line as an event in full, not the talk line, without going into the game chat', async (t) => {
    const h = setup(t)
    const answer = `Conclusion: 64 steel plates take 96 steel ingots (the bending machine makes 2 plates from 3 ingots), the main storage has 64, so 32 are missing.\n${'detail;'.repeat(500)}`
    const first = held(() => reply('First a look at the inventory', [{ id: 'k1', name: 'get_status' }]))
    h.helper!.enqueue(first.fn, reply(answer))
    h.llm.enqueue(reply('', [{ id: 'c1', name: 'start_helper', input: { task: TASK } }]), reply(''))
    h.agent.handleEvent(told('Make 64 steel plates'))

    // After sending it off the work line's turn ends as usual, while the helper is still thinking
    await waitFor('the work turn ended', () => h.llm.requests.length === 2 && h.agent.work.idle())
    assert.match(toolResult(h.llm, 1, 'c1'), /^Helper h1 is thinking about it now \(at most 40 steps\)\. There is nothing to wait for: when it ends, what it wrote last comes to you whole, as an event that wakes you\. 1 of 3 helpers are thinking now\.$/)
    await first.asked
    assert.equal(h.agent.helpers.busy(), true)
    const req = h.helper!.requests[0]!
    assert.match(req.system, HELPER_SYSTEM)
    const opening = req.messages[0]!.content[0]!
    assert.ok(opening.type === 'text' && opening.text.startsWith(`[Your task] (written by the work line)\n${TASK}\n\n[Current state] (when you were sent out)\n`), JSON.stringify(opening))

    // The work line's "current state" lists the helper it sent; the talk line's doesn't
    const HELPERS_LINE = /\nHelpers \(the ones you sent out to think things through; at most 3 think at once, and what each hands back when it is done wakes you\):\n {2}h1: thinking about step 1 \(40-step limit\), \d+ seconds so far: "The owner Steve wants 64 steel plates and asks whether the s…"\n/
    h.agent.handleEvent(told('Fetch the steel ingots meanwhile'))
    await waitFor('the work line was asked again', () => h.llm.requests.length === 3)
    assert.match(h.llm.lastUserText(2), HELPERS_LINE)
    await waitFor('the work turn ended', () => h.agent.work.idle())
    h.agent.handleEvent(chat('Steve', 'Alu what are you doing'))
    await waitFor('the talk line was asked', () => h.talk.requests.length >= 1)
    await waitFor('the talk turn ended', () => h.agent.talk.idle())
    assert.ok(h.talk.requests.every((_, n) => !h.talk.lastUserText(n).includes('Helpers (the ones you sent out')))

    const before = h.llm.requests.length
    first.release()
    await waitFor('the work line was woken by the helper', () => h.llm.requests.length === before + 1)
    const seen = h.llm.lastUserText(before)
    assert.match(seen, /\[[\d:]+\] Helper h1, which you sent out, finished thinking \(2 steps, \d+ seconds?\)\.\n/)
    assert.ok(seen.includes(`  What you gave it (as you wrote it then): ${TASK}\n`))
    assert.ok(seen.includes(`  What it handed back (verbatim; only you can see it):\n${answer}\n`), 'the text handed back is there in full')
    assert.equal(seen.includes('Helpers (the ones you sent out'), false)
    await h.agent.whenIdle()
    assert.equal(h.agent.helpers.busy(), false)
    // It went to the line that sent it: the talk line never got the event, and not a sentence was said in the game
    assert.equal(sawHelperEvent(h.talk), false)
    assert.deepEqual(h.game.said, [])

    // Activity log: each step is recorded in the same format as the two lines', with its number; the purpose of its
    // model calls is helper
    const mine = h.log.recent(0, 500).filter((e) => e.agent === 'helper')
    assert.ok(mine.length > 0 && mine.every((e) => e.helper === 'h1' && e.turn === undefined))
    assert.deepEqual(mine.filter((e) => e.kind === 'model_call').map((e) => [e.step, e.call?.purpose, e.call?.state]), [[1, 'helper', 'done'], [2, 'helper', 'done']])
    assert.deepEqual(mine.filter((e) => e.kind === 'tool_call').map((e) => [e.step, e.who]), [[1, 'get_status']])
    assert.deepEqual(mine.filter((e) => e.kind === 'model_text').map((e) => e.text), ['First a look at the inventory', answer])
    assert.match(mine.find((e) => e.kind === 'turn')!.text, /^Helper h1 started \(the helpers' model\): The owner Steve wants 64 steel plates/)
    const relay = mine.find((e) => e.kind === 'relay')!
    assert.deepEqual([relay.relay, relay.text.startsWith('Helper h1 → work line (finished thinking): Conclusion: 64 steel plates take'), relay.detail], [{ type: 'helper', from: 'helper', to: 'work' }, true, answer])

    // The whole course is saved: for the panel to show and helper_status to look through
    const record = h.helperStore.get('h1')!
    assert.deepEqual([record.from, record.asked, record.status, record.steps, record.final, record.task, record.model], ['work', undefined, 'done', 2, answer, TASK, "the helpers' model"])
    assert.deepEqual(record.transcript.map((s) => [s.n, s.text, s.calls.map((c) => c.name)]), [[1, 'First a look at the inventory', ['get_status']], [2, answer, []]])
    assert.match(record.transcript[0]!.calls[0]!.result!, /^Alu/)
    assert.deepEqual(record.usage, { inputTokens: 2000, outputTokens: 100 })
    assert.deepEqual(h.helperStore.state(), { nextId: 2, running: [] })

    // Either line can look it up: helper_status with an id gives the full text; read_log can show just this one
    for (const line of ['work', 'talk'] as const) {
      const status = (await lineCalls(h, line, 'helper_status', { id: 'h1' })).content
      assert.match(status, /^h1 finished after 2 step\(s\) in \d+ s\.\nTask: /, line)
      assert.ok(status.includes(`Task: ${TASK}\nWhat it handed back:\n${answer}\nIts whole log: read_log with helper: "h1".`), line)
    }
    const log = (await lineCalls(h, 'talk', 'read_log', { helper: 'h1', limit: 50 })).content
    assert.match(log, /^Activity log, only helper h1: \d+ entries match;/)
    assert.match(log, / helper h1 step 1 · tool_call get_status:/)
  })

  it('At most 3 at the same time: the 4th truthfully gets "3 are thinking already", with which 3 and the task of each; once one is done another can be sent', async (t) => {
    const h = setup(t)
    const gates = [held(() => reply('Blast furnace 1: 12 firebricks are missing.')), held(), held()]
    h.helper!.enqueue(...gates.map((g) => g.fn))
    const tasks = ['Check what blast furnace 1 is missing\n(the owner just asked)', 'Check what blast furnace 2 is missing', 'Design a 9×9 storage house', 'Work out how much copper is still needed']
    h.llm.enqueue(reply('', tasks.map((task, n) => ({ id: `c${n + 1}`, name: 'start_helper', input: { task } }))), reply(''))
    h.agent.handleEvent(told('Look into these things'))
    await waitFor('the work turn ended', () => h.llm.requests.length === 2 && h.agent.work.idle())
    for (const n of [1, 2, 3]) assert.match(toolResult(h.llm, 1, `c${n}`), new RegExp(`^Helper h${n} is thinking about it now .* ${n} of 3 helpers are thinking now\\.$`))
    const refused = toolResult(h.llm, 1, 'c4').split('\n')
    assert.equal(refused[0], 'Not started: 3 helpers are already thinking, the most there can be at once:')
    assert.match(refused[1]!, /^- h1: "Check what blast furnace 1 is missing" \(thinking for \d+ s, 0 of at most 40 steps\)$/)
    assert.match(refused[2]!, /^- h2: "Check what blast furnace 2 is missing" /)
    assert.match(refused[3]!, /^- h3: "Design a 9×9 storage house" /)
    assert.equal(refused[4], 'When one ends, what it found comes to the line that sent it. helper_status with an id and stop: true stops one.')
    assert.equal(h.agent.helperOverview().running.length, 3)
    assert.equal(h.helperStore.state().nextId, 4)

    // Number one has finished: a place is free
    gates[0]!.release()
    await waitFor('h1 ended', () => h.agent.helperOverview().running.length === 2)
    assert.match(h.agent.helpers.access('work').start('Work out how much copper is still needed'), /^Helper h4 is thinking about it now/)
  })

  it('Stopped by the work line: helper_status with stop interrupts the step it is thinking through, and what it has so far wakes the work line, stating who stopped it', async (t) => {
    const h = setup(t)
    const second = held()
    h.helper!.enqueue(reply('The steel ingots are in the main storage, 64 of them.', [{ name: 'get_status' }]), second.fn)
    assert.match(h.agent.helpers.access('work').start(TASK), /^Helper h1 is thinking/)
    await second.asked
    const before = h.llm.requests.length
    const res = await lineCalls(h, 'work', 'helper_status', { id: 'h1', stop: true })
    assert.equal(res.content, 'Stopping h1. What it has so far comes to the line that sent it as an event once it has stopped.')
    const at = await waitFor('the helper event reached the work line', () => h.llm.requests.findIndex((_, n) => n >= before && h.llm.lastUserText(n).includes('Helper h1, which you sent out, was stopped')) + 1)
    assert.match(h.llm.lastUserText(at - 1), /Helper h1, which you sent out, was stopped \(1 step, \d+ seconds?\)\. Stopped by the work line with helper_status \(at step 1\)\. Below is the last thing it wrote before it was stopped; it is not necessarily a conclusion\.\n/)
    await h.agent.whenIdle()
    assert.equal(sawHelperEvent(h.talk), false)
  })
})

describe('helpers: look up, change nothing', () => {
  // A model that can't see images: no view_area or view_image (as with the two lines)
  const OFFERED = [
    'worker_status', 'get_status', 'look_around', 'scan_area', 'inspect_block', 'trace_network', 'inspect_item', 'find_blocks', 'list_containers', 'inspect_entity',
    'list_designs', 'run_program', 'view_draft', 'find_item', 'find_recipes', 'find_in_containers', 'find_machines', 'find_quests', 'get_quest',
    'read_guide', 'task_status', 'base_methods', 'list_manuals', 'read_manual', 'report_problem',
    // The two computer tools that read (a screen, a file); what they would type they refuse for a helper (computers.test.ts)
    'computer_edit', 'computer_screen',
  ]
  const RECORDING = 'records something, and what gets kept is for the line that sent you to decide. Put what is worth keeping in what you hand back.'
  const NOT_ITS = "is not a helper's: you do not speak in the game, hand work to the worker or send helpers. What you write last goes back to the line that sent you, which decides what to say, to whom, and what to do."
  const ACTS = 'acts with the body or changes something in the game or on the brain (publishing or deleting a draft included), and only the worker line does that, when the talk line hands it the job. Say in what you hand back what should be done.'

  it("Its list has only what looks things up, run_program and the feedback book: no speaking, handing over jobs, asking or sending out more, moving the body, memory, reminders, recording and changing base methods, the to-do list, writing manuals, or deleting and publishing drafts; the lookups the talk line leaves to ask are all in it", async (t) => {
    const h = setup(t)
    h.helper!.enqueue(reply('Nothing to look up.'))
    h.agent.helpers.access('talk').start('Just take a look')
    await waitFor('the helper was asked', () => h.helper!.requests.length === 1)
    // In its list or found by searching (find_tools names them)
    const names = reachable(h.helper!.requests[0]!.tools)
    assert.deepEqual([...names].sort(), [...OFFERED].sort())
    for (const name of ['say', 'whisper', 'tell_worker', 'stop_work', 'ask', 'start_helper', 'helper_status', 'remember', 'forget', 'set_reminder', 'set_base_method', 'todo', 'write_manual', 'publish_draft', 'delete_draft', 'go_to', 'start_routine', 'run_command']) {
      assert.equal(names.includes(name), false, name)
    }
    // Each of them is one of the two lines' (it is the part that only looks up and changes nothing), and what the
    // talk line has to ask for is here: looking up recipes, quests, the guide, the world, containers, designs, programs
    for (const tool of HELPER_TOOLS) assert.ok(TALK_TOOLS.includes(tool) || WORK_TOOLS.includes(tool), tool.name)
    const helpers = HELPER_TOOLS.map((tool) => tool.name)
    const talks = TALK_TOOLS.map((tool) => tool.name)
    for (const name of ['scan_area', 'view_area', 'inspect_block', 'find_blocks', 'list_containers', 'list_designs', 'run_program', 'view_image', 'view_draft', 'find_recipes', 'find_machines', 'find_quests', 'get_quest', 'read_guide']) {
      assert.deepEqual([helpers.includes(name), talks.includes(name)], [true, false], name)
    }
    // The library index after run_program has only functions that just look things up
    const run = h.helper!.requests[0]!.tools.find((tool) => tool.name === 'run_program')!.description
    assert.equal(run.includes('haul_items'), false)
    assert.ok(run.includes('- read_log '))
  })

  it('Forcing calls by name to speak, hand over jobs, ask or send out more, note things down, move the body, delete and publish drafts: not one is run, and it is told truthfully whose they are and what to do; the same when called in a program; drawing drafts and looking things up work as usual', async (t) => {
    const tmp = tmpDir()
    const design = new DesignWorkspace({ dataDir: tmp.dir })
    const h = setup(t, { design })
    t.onTestFinished(tmp.cleanup)
    h.memory.set('storage', 'The main storage is at (100,64,200)')
    const tried: [string, unknown][] = [
      ['remember', { key: 'x', text: 'y' }],
      ['forget', { key: 'storage' }],
      ['set_reminder', { minutes: 1, note: 'Come back and look' }],
      ['set_base_method', { part: 'plate', way: '卷板机' }],
      ['todo', { add: [{ text: 'Make steel plates' }] }],
      ['write_manual', { name: 'plates', summary: 's', body: 'b' }],
      ['say', { text: 'Hello everyone' }],
      ['whisper', { player: 'Steve', text: 'Psst' }],
      ['tell_worker', { text: 'Get steel ingots' }],
      ['stop_work', {}],
      ['ask', { question: 'Ask one more' }],
      ['start_helper', { task: 'Send one more' }],
      ['helper_status', {}],
      ['go_to', { x: 1, y: 64, z: 1 }],
      ['dig_blocks', { blocks: [{ x: 1, y: 64, z: 1 }] }],
      ['publish_draft', { name: 'hut' }],
      ['delete_draft', { name: 'hut' }],
      ['start_routine', { code: 'return 1' }],
      ['haul_items', { from: { x: 0, y: 64, z: 0 }, to: { x: 1, y: 64, z: 1 }, items: [{ id: 'minecraft:coal', count: 1 }] }],
      ['set_home', { name: 'base' }],
    ]
    h.helper!.enqueue(
      // Drawing a draft (which is how buildings are designed)
      reply('', [{ id: 'd1', name: 'run_program', input: { code: `blueprint(2, 1, 1).fill(0, 0, 0, 1, 0, 0, 'minecraft:planks').save('hut')\nreturn 'ok'` } }]),
      reply('', tried.map(([name, input], n) => ({ id: `x${n}`, name, input }))),
      reply('', [
        { id: 'p1', name: 'run_program', input: { code: `const r = await tool('remember', { key: 'x', text: 'y' }); const m = await tool('base_methods', {}); return [r.ok, r.text, m.ok]` } },
        { id: 'q1', name: 'base_methods', input: {} },
        { id: 'q2', name: 'read_log', input: { minutes: 10 } },
      ]),
      reply('All looked up.'),
    )
    h.agent.helpers.access('talk').start('Give it a try')
    await waitFor('the helper finished', () => h.helper!.requests.length === 4)
    await h.agent.whenIdle()

    assert.match(helperResult(h, 1, 'd1').content, /^The program finished in [\d.]+ s\.\nReturned: ok\nSaved draft "hut": 2×1×1/)
    assert.match(helperResult(h, 1, 'd1').content, /\nCheck the design\. The talk line sees only what you hand back: put in the draft's name, .* Publishing and building it are for the worker, once your owner agrees\.$/)
    for (const [n, [name]] of tried.entries()) {
      const res = helperResult(h, 2, `x${n}`)
      const why = ['remember', 'forget', 'set_reminder', 'set_base_method', 'todo', 'write_manual'].includes(name) ? RECORDING : ['say', 'whisper', 'tell_worker', 'stop_work', 'ask', 'start_helper', 'helper_status'].includes(name) ? NOT_ITS : ACTS
      assert.deepEqual([res.isError, res.content], [true, `Not done: "${name}" ${why}`], name)
    }
    const inProgram = helperResult(h, 3, 'p1').content
    assert.match(inProgram, /Returned: \[false,"remember cannot be called from run_program: a program there can only look things up \(get_status, .*\)\. Acting is the worker line's; say in what you hand back what should be done\.",true\]$/)
    assert.equal(helperResult(h, 3, 'q1').isError, false)
    assert.equal(helperResult(h, 3, 'q2').isError, false)

    // Nothing changed: memory, reminders, list, manuals, drafts; in the game nothing was said, no task started, no
    // command sent, no blueprint uploaded; and no other helper was sent off
    assert.deepEqual(h.memory.list().map((n) => n.key), ['storage'])
    assert.deepEqual([h.reminders, h.todo.list()], [[], []])
    assert.equal(h.manuals.list().some((m) => m.name === 'plates'), false)
    assert.ok(design.drafts.get('hut'))
    for (const method of ['bot.chat', 'task.start', 'task.cancel', 'bot.command', 'blueprint.put']) assert.deepEqual(h.game.callsOf(method), [], method)
    assert.deepEqual([h.agent.helperOverview().running, h.helperStore.state().nextId], [[], 2])
    // Each line has its own way to a helper: the work line calling ask and the talk line calling start_helper are
    // told which is theirs, and nobody is sent
    const worker = await lineCalls(h, 'work', 'ask', { question: 'Look it up for me' })
    assert.deepEqual([worker.isError, worker.content], [true, 'Not done: "ask" is the talk line\'s. You have the lookup tools and run_program yourself; to have something thought through while you go on with the body, send a helper with start_helper.'])
    const talker = await lineCalls(h, 'talk', 'start_helper', { task: 'Look it up for me' })
    assert.deepEqual([talker.isError, talker.content], [true, "Not done: the talk line's way to a helper is ask: put what you want looked up or worked out as its question. When the answer takes long, the helper goes on by itself and what it hands back wakes you."])
    assert.equal(h.helperStore.state().nextId, 2)
  })
})

describe('helpers: how they end', () => {
  it("At the step limit it gets one more step to write what it hands back (the list of tools is sent as usual, calls aren't run, and the end of the message says so), and the event of handing back says that the limit was reached", async (t) => {
    const h = setup(t, { helperSteps: 3 })
    h.helper!.enqueue(
      reply('Steel ingots are in the main storage', [{ name: 'get_status' }]),
      reply('', [{ name: 'get_status' }]),
      reply('', [{ name: 'get_status' }]),
      reply('Conclusion: 64 steel ingots, 32 missing; the recipe is not finished.', [{ name: 'find_recipes', input: { query: 'plate' } }]),
    )
    h.agent.helpers.access('talk').start(TASK)
    await waitFor('the talk line was woken', () => h.talk.requests.length === 1)
    await h.agent.whenIdle()
    assert.equal(h.helper!.requests.length, 4)
    assert.deepEqual(h.helper!.requests[3]!.tools.map((x) => x.name), h.helper!.requests[0]!.tools.map((x) => x.name))
    assert.match(h.helper!.lastUserText(3), /\n\[System\] You have reached the 3-step limit\. Tools cannot be called in this step \(any you call will not run\)\. What you write in this step is handed back to the line that sent you as it is: what you have found and thought so far, and what you have not finished looking into\.$/)
    const seen = h.talk.lastUserText(0)
    assert.match(seen, /Helper h1, which you sent out, reached the step limit \(4 steps, \d+ seconds?\)\. It reached the 3-step limit for each helper; this is what it wrote in the step at the limit, when it could no longer call tools\. It also wanted to call 1 tool in this step; that call was not run\.\n/)
    assert.ok(seen.includes('  What it handed back (verbatim; only you can see it):\nConclusion: 64 steel ingots, 32 missing; the recipe is not finished.'))
    const record = h.helperStore.get('h1')!
    assert.deepEqual([record.status, record.steps, record.transcript.at(-1)!.final], ['limit', 4, true])
    // The activity log also shows which step was the wrap-up (marked like the step the two lines get after their
    // limit)
    const calls = h.log.recent(0, 500).filter((e) => e.agent === 'helper' && e.kind === 'model_call')
    assert.deepEqual(calls.map((e) => [e.step, e.call?.final === true]), [[1, false], [2, false], [3, false], [4, true]])
    assert.match(calls.at(-1)!.text, /^Step 4 \(wrap-up\): /)
    // The tools asked for in the step without tools weren't run
    assert.equal(h.log.recent(0, 500).some((e) => e.kind === 'tool_call' && e.who === 'find_recipes'), false)
  })

  it('Stopped by the talk line: an ask whose wait ran out left the helper thinking, and helper_status with stop interrupts the step it is thinking through; it hands back the last text it wrote before that, stating who stopped it and at which step', async (t) => {
    const h = setup(t, { askWaitMs: 40 })
    const second = held()
    h.helper!.enqueue(reply('The steel ingots are in the main storage, 64 of them; working out the plates now.', [{ name: 'get_status' }]), second.fn)
    h.talk.enqueue(reply('', [{ id: 'c1', name: 'ask', input: { question: TASK } }]), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu are the steel ingots enough'))
    await second.asked
    await waitFor('the talk turn ended', () => h.talk.requests.length === 2 && h.agent.talk.idle())
    assert.match(toolResult(h.talk, 1, 'c1'), /^No answer yet: it has not finished after 0 s\. Helper h1 goes on with it /)
    h.talk.enqueue(reply('', [{ id: 'c2', name: 'helper_status', input: { id: 'h1', stop: true } }]), reply('OK, stopped.'))
    h.agent.handleEvent(chat('Steve', 'Alu no need to work it out'))
    await waitFor('the talk line saw the stop result', () => h.talk.requests.length >= 4)
    assert.equal(toolResult(h.talk, 3, 'c2'), 'Stopping h1. What it has so far comes to the line that sent it as an event once it has stopped.')
    // The event that it was stopped may follow the tool results of the talk line's current turn or wake it for
    // another: any request that has it will do
    const at = await waitFor('the helper event reached the talk line', () => h.talk.requests.findIndex((_, n) => n >= 3 && h.talk.lastUserText(n).includes('Helper h1, which you sent out, was stopped')) + 1)
    const seen = h.talk.lastUserText(at - 1)
    assert.match(seen, /Helper h1, which you sent out, was stopped \(1 step, \d+ seconds?\)\. Stopped by the talk line with helper_status \(at step 1\)\. Below is the last thing it wrote before it was stopped; it is not necessarily a conclusion\.\n/)
    assert.ok(seen.includes('  The last thing it wrote (verbatim; only you can see it):\nThe steel ingots are in the main storage, 64 of them; working out the plates now.'))
    // The step that was interrupted while thinking: in the log it was halted, not an error
    const calls = h.log.recent(0, 500).filter((e) => e.agent === 'helper' && e.kind === 'model_call')
    assert.deepEqual(calls.map((e) => [e.step, e.call?.state, e.isError === true]), [[1, 'done', false], [2, 'halted', false]])
    assert.equal(h.helperStore.get('h1')!.status, 'stopped')
    // Stopping it again: says truthfully that it isn't thinking any more
    assert.equal(h.agent.helpers.access('talk').status('h1', true), 'h1 is not thinking any more: it was stopped.')
    assert.equal(h.agent.helpers.access('talk').status('h9', true), 'There is no helper h9.')
  })

  it('The owner clicks "Stop everything" on the panel: the helpers thinking are stopped along with the rest, and what goes back to the talk line says that the owner stopped it on the panel; the talk line\'s stop_work only stops the body and the work line, and helpers go on thinking', async (t) => {
    const h = setup(t)
    const second = held(() => reply("It shouldn't get here"))
    h.helper!.enqueue(reply('The steel ingots are in the main storage, halfway through looking.', [{ name: 'get_status' }]), second.fn)
    h.agent.helpers.access('talk').start(TASK)
    await second.asked
    // The talk line's stop_work: the body and the work line stop, and the helper it sent off itself doesn't
    const byTalk = await lineCalls(h, 'talk', 'stop_work', { reason: 'Leave it for now' })
    assert.match(byTalk.content, /^Stopped\. /)
    assert.deepEqual([h.agent.helpers.busy(), h.agent.helperOverview().running.map((r) => r.id)], [true, ['h1']])
    // The full stop on the panel: stops helpers too
    const before = h.talk.requests.length
    const res = await h.agent.stopWork('The owner clicked "Stop everything" on the panel', 'panel')
    assert.deepEqual(res.helpers, ['h1'])
    const at = await waitFor('the helper event reached the talk line', () => h.talk.requests.findIndex((_, n) => n >= before && h.talk.lastUserText(n).includes('Helper h1, which you sent out, was stopped')) + 1)
    const seen = h.talk.lastUserText(at - 1)
    assert.match(seen, /Helper h1, which you sent out, was stopped \(1 step, \d+ seconds?\)\. Stopped along with everything else when your owner stopped it all from the panel \(at step 1\)\. Below is the last thing it wrote before it was stopped; it is not necessarily a conclusion\.\n/)
    assert.ok(seen.includes('  The last thing it wrote (verbatim; only you can see it):\nThe steel ingots are in the main storage, halfway through looking.'))
    assert.deepEqual([h.agent.helpers.busy(), h.helperStore.get('h1')!.status], [false, 'stopped'])
    const stop = h.log.recent(0, 500).filter((e) => e.kind === 'relay' && e.relay?.type === 'stop').map((e) => e.text)
    assert.equal(stop.length, 2)
    assert.doesNotMatch(stop[0]!, /helper/i)
    assert.match(stop[1]!, /^Panel → work line: stop \(The owner clicked "Stop everything" on the panel\).*, also stopped helper h1\.$/)
  })

  it("The model API fails, the context is too long, today's usage reaches its limit: each ends it and hands back the last text it wrote, stating truthfully how it ended", async (t) => {
    const h = setup(t, { settings: { dailyTokenLimit: 50_000 } })
    h.helper!.enqueue(reply('Halfway through', [{ name: 'get_status' }]), llmDown('context_length'))
    h.agent.helpers.access('talk').start('Task one')
    await waitFor('h1 ended', () => h.helperStore.get('h1') !== undefined)
    h.helper!.enqueue(llmDown('auth'))
    h.agent.helpers.access('talk').start('Task two')
    await waitFor('h2 ended', () => h.helperStore.get('h2') !== undefined)
    // When the first step returns, today's usage is over the limit: no next step
    h.helper!.enqueue(() => {
      h.usedTokens.value = 60_000
      return reply('64 steel ingots', [{ name: 'get_status' }])
    })
    h.agent.helpers.access('talk').start('Task three')
    await waitFor('h3 ended', () => h.helperStore.get('h3') !== undefined)
    assert.deepEqual(['h1', 'h2', 'h3'].map((id) => [h.helperStore.get(id)!.status, h.helperStore.get(id)!.steps, h.helperStore.get(id)!.final ?? null]), [
      ['context', 1, 'Halfway through'],
      ['failed', 0, null],
      ['budget', 1, '64 steel ingots'],
    ])
    assert.equal(h.helperStore.get('h1')!.note, 'The model interface said the context was too long (at step 2); helpers do not compact their history, so it stopped here. Below is the last thing it wrote before that.')
    assert.equal(h.helperStore.get('h2')!.note, 'The model interface failed (auth (HTTP 401): scripted auth failure); it stopped at step 1.')
    assert.equal(h.helperStore.get('h3')!.note, "Today's model usage reached its limit (50000 tokens, the two lines and the helpers together); it stopped at step 1. Below is the last thing it wrote before that.")
    // Each was handed back to the talk line (which can't think now either: the allowance is used up, and the events
    // stay as background it sees the next time it wakes)
    const ended = h.log.recent(0, 500).filter((e) => e.kind === 'relay' && e.relay?.type === 'helper')
    assert.deepEqual(ended.map((e) => [e.helper, e.isError === true]), [['h1', true], ['h2', true], ['h3', true]])
  })
})

describe('helpers: how they relate to the rest', () => {
  it('The "current state" of every turn of the talk line lists the helpers thinking: number, what they do, how many steps, how long, the first line of the task; when all are done nothing is listed', async (t) => {
    const h = setup(t)
    const gate = held(() => reply('Worked out'))
    h.helper!.enqueue(reply('', [{ name: 'get_status' }]), gate.fn)
    h.agent.helpers.access('talk').start(TASK)
    await gate.asked
    h.agent.handleEvent(chat('Steve', 'Alu what are you doing'))
    await waitFor('the talk line was asked', () => h.talk.requests.length === 1)
    assert.match(h.talk.lastUserText(0), /\nHelpers \(the ones you sent out to think things through; at most 3 think at once, and what each hands back when it is done wakes you\):\n {2}h1: thinking about step 2 \(40-step limit\), \d+ seconds so far: "The owner Steve wants 64 steel plates and asks whether the s…"\n/)
    gate.release()
    await waitFor('the helper woke the talk line', () => h.talk.requests.length === 2)
    assert.equal(h.talk.lastUserText(1).includes('Helpers (the ones you sent out'), false)
  })

  it("With a helper thinking it doesn't go offline automatically (for the same reason as with open items on the to-do list); once it is done and the talk line has read it, it goes offline after 5 minutes as usual", async (t) => {
    const h = setup(t)
    const gate = held(() => reply('Worked out'))
    h.helper!.enqueue(gate.fn)
    const MIN = 60_000
    const world = { now: 1_000_000, calls: [] as string[], away: false }
    const presence = new Presence({
      settings: () => ({ botName: 'Alu', skin: null, wantOnline: true, enabled: true, idleMinutes: 5, away: world.away }),
      setAway: (away) => (world.away = away),
      bridge: {
        serverInfo: async () => ({ players: [{ name: 'Alu', isBot: true }] }),
        taskList: async () => ({ active: null, queue: [] }),
        botStatus: async () => ({ online: !world.away }),
        botSpawn: async () => (world.calls.push('spawn'), {}),
        botDespawn: async () => (world.calls.push('despawn'), {}),
      },
      connected: () => true,
      online: () => !world.away,
      busy: () => h.agent.busy(),
      log: () => {},
      now: () => world.now,
    })
    const after = async (minutes: number): Promise<void> => {
      world.now += minutes * MIN
      await presence.tick()
    }
    await presence.onReady()
    h.agent.helpers.access('talk').start(TASK)
    await gate.asked
    await after(0)
    await after(10)
    assert.deepEqual(world.calls, [], '1 helper is thinking')
    gate.release()
    await waitFor('the talk line looked at what it handed back', () => h.talk.requests.length === 1)
    await h.agent.whenIdle()
    await after(0)
    await after(5)
    assert.deepEqual(world.calls, ['despawn'])
  })

  it("Without a model chosen for helpers they think with the talk line's (the request has the helper's prompt and list)", async (t) => {
    const h = makeAgent()
    t.onTestFinished(async () => {
      await h.agent.stop()
      h.cleanup()
    })
    h.talk.auto = (seen, req) => {
      if (HELPER_SYSTEM.test(req.system)) return reply('Conclusion: enough.')
      if (seen.includes('Alu work this out for me')) return reply('', [{ id: 'c1', name: 'ask', input: { question: TASK } }])
      return reply('')
    }
    h.agent.handleEvent(chat('Steve', 'Alu work this out for me: steel ingots'))
    await waitFor('the helper handed back', () => h.helperStore.get('h1')?.status === 'done')
    await h.agent.whenIdle()
    const asked = h.talk.requests.filter((r) => HELPER_SYSTEM.test(r.system))
    assert.equal(asked.length, 1)
    assert.ok(asked[0]!.tools.some((tool) => tool.name === 'find_recipes') && !asked[0]!.tools.some((tool) => tool.name === 'say'))
    // Its answer is the result of the talk line's ask
    const at = h.talk.requests.findIndex((r) => !HELPER_SYSTEM.test(r.system) && r.messages.at(-1)!.content.some((p) => p.type === 'tool_result' && p.toolCallId === 'c1'))
    assert.equal(toolResult(h.talk, at, 'c1'), 'Conclusion: enough.')
  })

  it("Configuration: the helpers' model is empty when none is chosen (the talk line's is used, without storing its id); when chosen it is that one; when the chosen provider is deleted it is back to none", () => {
    const provider = { id: 'p1', kind: 'openai-chat', label: 'Main', baseUrl: 'https://api.example.com/v1', apiKey: 'k', models: [{ id: 'm1', name: 'gpt-a', label: '' }, { id: 'm2', name: 'gpt-b', label: '' }] }
    const old = normalizeConfig({ providers: [provider], activeProviderId: 'p1', activeModelId: 'm1', talkProviderId: 'p1', talkModelId: 'm2' })
    assert.deepEqual([old.helperProviderId, old.helperModelId, old.bot.limits.helperMaxSteps], ['', '', 40])
    const tmp = tmpDir()
    try {
      const config = new ConfigStore(tmp.dir)
      config.update((c) => {
        c.providers = [provider as never]
        c.talkProviderId = 'p1'
        c.talkModelId = 'm2'
      })
      assert.equal(config.helperSelection(), undefined)
      config.update((c) => {
        c.helperProviderId = 'p1'
        c.helperModelId = 'm1'
      })
      assert.equal(config.helperProvider()?.model, 'gpt-a')
      config.update((c) => (c.providers = []))
      assert.deepEqual([config.get().helperProviderId, config.helperSelection()], ['', undefined])
    } finally {
      tmp.cleanup()
    }
  })
})

describe('helpers: the brain restarts', () => {
  it("Those thinking at a restart are gone: a small file is written when stopping, and after the start the talk line is told which didn't finish (woken once for all), with the numbers going on; the same when it was killed without time to wrap up, where the work line is told of the one it had sent", async (t) => {
    const h = makeAgent({ helper: true })
    t.onTestFinished(h.cleanup)
    const gates = [held(), held()]
    h.helper!.enqueue(reply('Halfway through', [{ name: 'get_status' }]), gates[0]!.fn, gates[1]!.fn)
    h.agent.helpers.access('talk').start(TASK)
    h.agent.helpers.access('talk').start('Design a 9×9 storage house')
    await Promise.all(gates.map((g) => g.asked))
    await h.agent.stop()
    const kept = h.helperStore.state()
    assert.deepEqual([kept.nextId, kept.running.map((r) => r.id)], [3, ['h1', 'h2']])
    // The panel shows that they hadn't finished, with the steps they had got to
    assert.equal(h.helperStore.get('h1')!.status, 'interrupted')

    const h2 = h.restart()
    t.onTestFinished(() => h2.agent.stop())
    await waitFor('the talk line was told', () => h.talk.requests.length === 1)
    await h2.agent.whenIdle()
    const seen = h.talk.lastUserText(0)
    assert.match(seen, /Helper h1, which you sent out, did not finish because the brain restarted and everything it had thought of is lost \(\d steps?, \d+ seconds?\)\. Send out a new one if you still need it\.\n {2}What you gave it \(as you wrote it then\): The owner Steve/)
    assert.match(seen, /Helper h2, which you sent out, did not finish because the brain restarted and everything it had thought of is lost/)
    // Numbering continues: the next is h3 and doesn't repeat h1 and h2 in the log
    assert.deepEqual(h2.helperStore.state(), { nextId: 3, running: [] })
    await h2.agent.stop()

    // Killed: there is only that small file, without the record saved at the end. Each line is told of its own: h7
    // was the work line's
    const store = new HelperStore(h.dir)
    store.saveState({
      nextId: 9,
      running: [
        { id: 'h7', task: 'Old task of the work line', startedAt: Date.now() - 60_000, steps: 2, updatedAt: Date.now() - 40_000, from: 'work' },
        { id: 'h8', task: 'Old task', startedAt: Date.now() - 60_000, steps: 5, updatedAt: Date.now() - 30_000 },
      ],
    })
    const before = h.talk.requests.length
    const workBefore = h.llm.requests.length
    const h3 = h.restart()
    t.onTestFinished(() => h3.agent.stop())
    await waitFor('the talk line was told again', () => h.talk.requests.length >= before + 1)
    assert.match(h.talk.lastUserText(before), /Helper h8, which you sent out, did not finish because the brain restarted and everything it had thought of is lost \(5 steps, 30 seconds\)\./)
    await waitFor('the work line was told', () => h.llm.requests.length >= workBefore + 1)
    assert.match(h.llm.lastUserText(workBefore), /Helper h7, which you sent out, did not finish because the brain restarted and everything it had thought of is lost \(2 steps, 20 seconds\)\. Send out a new one if you still need it\.\n {2}What you gave it \(as you wrote it then\): Old task of the work line/)
    await h3.agent.whenIdle()
    assert.ok(h.talk.requests.every((_, n) => !h.talk.lastUserText(n).includes('Helper h7')))
    assert.ok(h.llm.requests.every((_, n) => !h.llm.lastUserText(n).includes('Helper h8')))
    assert.deepEqual([h3.helperStore.get('h8')!.status, h3.helperStore.get('h8')!.steps], ['interrupted', 5])
  })
})
