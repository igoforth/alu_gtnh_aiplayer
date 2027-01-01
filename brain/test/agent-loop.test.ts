import assert from 'node:assert/strict'
import { describe, it as base } from 'vitest'
import { BridgeError } from '../src/bridge/protocol.ts'
import { askedInAll, assertToolPairs, chat, held, llmDown, makeAgent, relays, reply, says, sentToTalk, taskEnded, told, toolResultIn } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { waitFor } from './helpers.ts'

const it = base.extend('h', () => makeAgent())

// How a line's own turn goes (receiving events, calling the model, running tools, writing history, what happens on
// failures), mostly with the work line:
// jobs are handed over by the talk line (told), and it operates the body. How the two lines exchange messages and how
// the talk line speaks is in lines.test.ts.

describe("a turn of the agent's decisions", () => {
  it("The talk line hands over a job: the work line starts a task, tool results go back to the model, and the turn ends when the model calls no more tools; the text it leaves isn't spoken: left while a task is still running it is only background for the talk line and doesn't wake it, and only what it leaves once stopped does", async ({ h }) => {
    h.llm.enqueue(
      reply('', [
        { id: 'c_look', name: 'get_status' },
        { id: 'c_flat', name: 'flatten_area', input: { x1: 0, z1: 0, x2: 7, z2: 7, y: 64 } },
      ]),
      reply('Started flattening, waiting for the task to end.'),
    )
    await h.settle(told('Flatten this patch of ground', [chat('Steve', 'Alu flatten this patch of ground')]))

    // On the game's side: the task started with the arguments; the work line said nothing in chat
    assert.deepEqual(h.game.callsOf('task.start'), [
      { bot: 'Alu', task: { type: 'flatten', x1: 0, z1: 0, x2: 7, z2: 7, y: 64, dig: false, climb: false, maxDrop: 3 }, mode: 'replace' },
    ])
    assert.deepEqual(h.game.said, [])
    // On the model's side: the first time it sees the job handed over (with the owner's original words) and the
    // state; the second time the results of the two tools
    assert.equal(h.llm.requests.length, 2)
    assert.match(h.llm.lastUserText(0), /From the talk line \(it wrote this sentence\): Flatten this patch of ground/)
    assert.match(h.llm.lastUserText(0), /Steve says: Alu flatten this patch of ground/)
    assert.match(h.llm.lastUserText(0), /\[Current state\]/)
    assert.match(h.llm.lastUserText(0), /online in overworld/)
    const second = h.llm.requests[1]!.messages
    const results = second[second.length - 1]!
    assert.deepEqual(
      results.content.map((p) => (p.type === 'tool_result' ? [p.toolCallId, p.isError ?? false] : null)),
      [
        ['c_look', false],
        ['c_flat', false],
      ],
    )
    assert.match(h.llm.lastUserText(1), /Task t1 \(flatten\) started/)
    assert.equal(h.history.get().turns.length, 1)
    // The text it left at the end of its turn went to the talk line. The task it started is still running (it is
    // woken by itself when that ends): this text is only background, and the talk line wasn't woken for it
    assert.deepEqual(relays(h).map((e) => [e.relay, e.text]), [[{ type: 'progress', from: 'work', to: 'talk', waiting: 'waiting for the task it started to end: t1 (flatten)' }, 'Work line → talk line (still working, left this on the way, background only, did not wake it): Started flattening, waiting for the task to end.']])
    await h.talk.staysAt(0)

    // The task is done, it is woken by itself, and this time it stops: what it leaves wakes the talk line; the
    // earlier text is in the talk line's background
    h.llm.enqueue(reply('Flattened.'))
    await h.settle(taskEnded('t1', 'done', { result: { dug: 37 } }))
    assert.deepEqual(relays(h).map((e) => e.relay!.type), ['progress', 'result'])
    assert.equal(h.talk.requests.length, 1)
    const seen = h.talk.lastUserText(0)
    assert.match(seen.split('\n\n[')[0]!, /The work line has stopped; it left this: Flattened\./)
    assert.match(seen.slice(seen.indexOf('[Recent events')), /The work line is still working \(waiting for the task it started to end: t1 \(flatten\)\); this is what it left on the way: Started flattening, waiting for the task to end\./)
    assert.deepEqual(sentToTalk(h).at(-1), 'Flattened.')
  })

  it('However much clutter is in the inventory, the state snapshot lists the tool in hand and every kind of item carried (the 2 overclocker upgrades the owner handed over came late in the list, and with only the first 15 kinds listed it said it had none)', async ({ h }) => {
    const status = h.game.handlers['bot.status']!
    h.game.handlers['bot.status'] = (p) => ({
      ...(status(p) as object),
      freeSlots: 5,
      inventory: [
        // What a real inventory looks like: large amounts of blocks and odd ores, with just one of each tool at the
        // end
        ...Array.from({ length: 28 }, (_, i) => ({ slot: i, id: 'gregtech:gt.metaitem.01', meta: 3000 + i, count: 30 - i, name: `Dust ${i}` })),
        { slot: 30, id: 'TConstruct:pickaxe', meta: 0, count: 1, name: 'Steel Pickaxe', durability: 0.85 },
        { slot: 31, id: 'TConstruct:shovel', meta: 0, count: 1, name: 'Steel Shovel', durability: 0.96 },
      ],
    })
    const text = await h.workSees(told('See whether you can dig stone'))
    assert.match(text, /^Tools: 1× TConstruct:pickaxe "Steel Pickaxe" \(85% durability\), 1× TConstruct:shovel "Steel Shovel" \(96% durability\)$/m)
    assert.match(text, /^Inventory \(5 of 36 slots free\): 30× gregtech:gt\.metaitem\.01\/3000 "Dust 0".*, 3× gregtech:gt\.metaitem\.01\/3027 "Dust 27"$/m)
    assert.equal(text.includes('more kinds'), false)
  })

  it("The end of a task wakes it again, and it sees the task's result and what happened in the last turn", async ({ h }) => {
    h.llm.enqueue(reply('', [{ name: 'flatten_area', input: { x1: 0, z1: 0, x2: 7, z2: 7, y: 64 } }]), reply(''))
    await h.settle(told('Alu flatten the ground'))

    h.llm.enqueue(reply('Flattened, 120 blocks dug.'))
    await h.settle(taskEnded('t1', 'done', { result: { dug: 120, placed: 8 } }))

    assert.equal(h.llm.requests.length, 3)
    assert.match(h.llm.lastUserText(2), /Task t1 \(flatten\) finished/)
    assert.match(h.llm.lastUserText(2), /"dug":120/)
    // The third request has the complete course of the first turn
    assert.ok(JSON.stringify(h.llm.requests[2]!.messages).includes('Alu flatten the ground'))
    assertToolPairs(h.llm.requests[2]!.messages)
    // The end of the task only reached the work line: the talk line was woken by the text it left and didn't receive
    // the task event directly
    assert.deepEqual(sentToTalk(h), ['Flattened, 120 blocks dug.'])
    assert.equal(h.talk.requests.length, 1)
    assert.equal(/Task t1/.test(h.talk.lastUserText(0)), false)
  })

  it("The owner says something else while the talk line is looking things up: it follows the tool results of the step just done and is seen within this turn; no other turn is started for it, and it doesn't appear twice", async ({ h }) => {
    // While it is checking the state (one tool call), the owner says a second sentence
    // The 1st is the state snapshot at the start of this turn, the 2nd its own get_status
    h.whileCheckingStatus(() => h.agent.handleEvent({ ...chat('Steve', 'Wait, first tell me how much iron there is'), speaker: { dim: 0, block: { x: 12, y: 64, z: 3 }, facing: 'north' } }))
    h.talk.enqueue(reply('', [{ id: 'c1', name: 'get_status' }]), says('Coming'), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu how much dirt are you carrying'))
    await askedInAll(h, h.talk, 3)

    // The 2nd model request: the previous step's tool result is followed by that sentence, with where he stands
    const second = h.talk.requests[1]!.messages.at(-1)!
    assert.deepEqual(second.content.map((p) => p.type), ['tool_result', 'text'])
    const arrived = second.content[1]!
    assert.match(arrived.type === 'text' ? arrived.text : '', /^\[For you to handle \(arrived while you were on your last step\)\]\n\[[\d:]+\] Steve says: Wait, first tell me how much iron there is\n {2}\(Steve standing at \(12,64,3\) in overworld \(dim 0\)\)\n\n\[Who is talking to you\] Steve spoke to you in the game chat: /)
    // There was only this one turn (three model calls), and that sentence didn't trigger a new one
    await h.talk.staysAt(3)
    assert.deepEqual(h.game.said, ['Coming'])
    // In everything given to the model this sentence appears once, and there is only one copy in the history
    const everything = JSON.stringify(h.talk.requests[1]!.messages)
    assert.equal(everything.split('Wait, first tell me how much iron there is').length - 1, 1)
    assert.equal(JSON.stringify(h.talkHistory.get().turns).split('Wait, first tell me how much iron there is').length - 1, 1)
    assert.equal(h.talkHistory.get().turns.length, 1)
    // The panel's log explains why no separate turn was started
    assert.ok(h.log.recent(0, 100).some((e) => e.kind === 'info' && e.text === '1 event that arrived during this step was passed to the model after the tool results (it counts as part of this turn; no new turn is started).'))
    assert.deepEqual(h.talkPersisted.state?.queue, [])
  })

  it("Something said while it was looking things up is already part of this turn, the model hasn't seen it, and the brain restarts: it isn't lost and is dealt with as usual after the restart", async ({ h }) => {
    h.whileCheckingStatus(() => h.agent.handleEvent(chat('Steve', 'Bring some coal too')))
    // The 2nd model call never returns (the brain is stopped right then)
    h.talk.enqueue(reply('', [{ id: 'c1', name: 'get_status' }]), held().script)
    h.agent.handleEvent(chat('Steve', 'Alu go to the storage'))
    await h.talk.asked(2)
    assert.match(h.talk.lastUserText(1), /Steve says: Bring some coal too/)
    // Both sentences are already in the state on disk at this moment: even a killed process loses nothing
    assert.deepEqual(h.talkPersisted.state?.queue.map((e) => (e.type === 'chat' ? e.message : e.type)), ['Alu go to the storage', 'Bring some coal too'])
    await h.agent.stop()
    // For the call aborted when the brain process stops, the log says "the brain is stopping" (not the same as being
    // halted)
    const cut = h.log.recent(0, 100).filter((e) => e.kind === 'model_call' && e.agent === 'talk').at(-1)!
    assert.deepEqual([cut.call!.state, cut.call!.errorKind, cut.call!.error, cut.isError], ['failed', 'aborted', 'The brain is stopping, so this call was aborted', true])
    // After stopping normally both sentences are in the queue on disk too
    assert.deepEqual(h.talkPersisted.state?.queue.map((e) => (e.type === 'chat' ? e.message : e.type)), ['Alu go to the storage', 'Bring some coal too'])

    h.restart()
    await h.talk.asked(3)
    assert.equal(h.talk.requests.length, 3)
    const text = h.talk.lastUserText(2)
    assert.match(text, /The brain has just restarted/)
    assert.match(text, /Steve says: Alu go to the storage/)
    assert.match(text, /Steve says: Bring some coal too/)
  })

  it('The model API fails after something newly said was attached: it goes back into the queue and is dealt with as usual once the API recovers, instead of vanishing silently', async ({ h }) => {
    h.whileCheckingStatus(() => h.agent.handleEvent(chat('Steve', 'Bring some coal too')))
    h.talk.enqueue(reply('', [{ id: 'c1', name: 'get_status' }]), llmDown(), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu go to the storage'))
    await askedInAll(h, h.talk, 3)
    const retry = h.talk.lastUserText(2)
    assert.match(retry, /The last turn broke off partway through on a model interface error/)
    assert.match(retry, /Steve says: Bring some coal too/)
    // The half turn stored in the history doesn't have this sentence (the model hadn't seen it): it appears only
    // once, in the turn that is retried
    assert.equal(JSON.stringify(h.talk.requests[2]!.messages).split('Bring some coal too').length - 1, 1)
  })

  it('During a turn: while the model thinks the state is "thinking" (which turn and step, since when), while the tools it asked for run it is "running tools", and after the turn it is idle again', async ({ h }) => {
    // The 2nd model call, and the tool of step 1, are both let through by the test
    const secondCall = held()
    const tool = Promise.withResolvers<void>()
    // The 1st is the state snapshot at the start, only the 2nd is the get_status called by the model
    h.whileCheckingStatus(() => tool.promise)
    h.llm.enqueue(reply('', [{ id: 'c1', name: 'get_status' }]), secondCall.script)
    assert.deepEqual(h.agent.state('work'), { agent: 'work', model: { state: 'idle' }, turn: null, pending: 0, botOnline: undefined })
    assert.deepEqual(h.agent.state('talk'), { agent: 'talk', model: { state: 'idle' }, turn: null, pending: 0, botOnline: undefined })

    const before = Date.now()
    h.agent.handleEvent(told('Go to the storage'))
    await waitFor('the tool is running', () => h.agent.state().model.state === 'tools')
    const acting = h.agent.state()
    const turn = acting.turn!.id
    assert.deepEqual([acting.model.state, acting.model.turn, acting.model.step, acting.turn!.steps, acting.turn!.maxSteps, acting.turn!.about], ['tools', turn, 1, 1, 16, 'From the talk line: Go to the storage'])
    // The work line is busy while the talk line is idle: each line has a state of its own
    assert.equal(h.agent.state('talk').model.state, 'idle')

    tool.resolve()
    await secondCall.asked
    const thinking = h.agent.state()
    assert.deepEqual([thinking.model.state, thinking.model.turn, thinking.model.step, thinking.model.purpose, thinking.turn!.steps], ['thinking', turn, 2, 'turn', 1])
    assert.ok(thinking.model.since! >= before && thinking.model.since! <= Date.now())
    // That entry in the log says "thinking" at this moment
    const calls = () => h.log.recent(0, 100).filter((e) => e.kind === 'model_call' && e.agent === 'work')
    assert.deepEqual(calls().map((e) => [e.turn, e.step, e.call!.state, e.text.replace(/\d+\.\d s/, 'N s')]), [
      [turn, 1, 'done', 'Step 1: N s, 1000 in / 50 out tokens, wants to call 1 tool'],
      [turn, 2, 'thinking', 'Step 2: the model is thinking…'],
    ])
    const thinkingId = calls()[1]!.id

    secondCall.answer(reply('Done', [], { usage: { inputTokens: 1200, outputTokens: 8, cacheReadTokens: 1100, cacheWriteTokens: 90 } }))
    await h.agent.whenIdle()
    const idle = h.agent.state()
    assert.deepEqual([idle.model.state, idle.turn, idle.model.lastCall?.inputTokens, idle.model.lastCall?.cacheReadTokens], ['idle', null, 1200, 1100])
    // The same entry (the same id) was changed into the result: tokens, cache reads and writes, finished speaking
    const settled = calls()[1]!
    assert.deepEqual(
      [settled.id, settled.call!.state, settled.call!.stop, settled.call!.toolCalls, settled.call!.inputTokens, settled.call!.outputTokens, settled.call!.cacheReadTokens, settled.call!.cacheWriteTokens, settled.call!.model],
      [thinkingId, 'done', 'end', 0, 1200, 8, 1100, 90, 'scripted'],
    )
    assert.equal(calls().length, 2)
  })

  it('The call on which the model API failed: its entry in the log is marked as failed, with the kind of error and the original message; the one cut off by the output limit says "cut off"', async ({ h }) => {
    h.llm.enqueue(reply('', [{ id: 'c1', name: 'get_status' }], { stopReason: 'max_tokens' }), llmDown('auth'))
    h.agent.handleEvent(told('Go to the storage'))
    await waitFor('the second call failed', () => (h.agent.state().model.outage?.failures ?? 0) >= 1)
    const calls = h.log.recent(0, 100).filter((e) => e.kind === 'model_call' && e.agent === 'work')
    assert.deepEqual(
      calls.map((e) => [e.step, e.call!.state, e.call!.stop, e.call!.toolCalls ?? null, e.call!.errorKind ?? null, e.call!.error ?? null, e.isError === true]),
      [
        [1, 'done', 'truncated', 1, null, null, false],
        [2, 'failed', 'error', null, 'auth', 'scripted auth failure', true],
      ],
    )
    assert.match(calls[0]!.text, /^Step 1: \d+\.\d s, 1000 in \/ 50 out tokens, cut off by the output limit$/)
    assert.match(calls[1]!.text, /^Step 2: the model call failed \(auth, \d+\.\d s\): scripted auth failure$/)
    assert.equal(typeof calls[1]!.call!.ms, 'number')
    // This turn stopped; the state shows that the API has a failure, its original words, and when it tries again
    const state = h.agent.state()
    assert.deepEqual([state.turn, state.model.outage!.failures, state.model.outage!.lastError], [null, 1, 'auth (HTTP 401): scripted auth failure'])
    assert.ok(state.model.outage!.nextRetryAt > state.model.outage!.since)
  })

  it('Events that arrive during the last step (when the model calls no more tools) queue and are merged into one turn after this one; only one turn runs at a time', async ({ h }) => {
    const first = held()
    h.talk.enqueue(first.script)
    h.agent.handleEvent(chat('Steve', 'Alu first thing'))
    await first.asked

    // While the first turn is stuck in its model call three things arrive: two that trigger and one that is only
    // background
    h.agent.handleEvent(chat('Steve', 'Alu second thing'))
    h.agent.handleEvent({ type: 'player_leave', time: Date.now(), player: 'Alex' })
    h.agent.handleEvent({ type: 'whisper', time: Date.now(), from: 'Steve', message: 'third thing' })
    await h.talk.staysAt(1, 30, 'no second turn while the first is running')

    first.answer()
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, 2)
    assert.equal(h.talk.maxConcurrent, 1)
    const text = h.talk.lastUserText(1)
    assert.match(text, /second thing/)
    assert.match(text, /Steve whispers to you: third thing/)
    assert.match(text, /Alex left the server/)
    // What triggers is under "Things that need you", the background in the section after it
    assert.ok(text.indexOf('second thing') < text.indexOf('[Recent events'))
    assert.ok(text.indexOf('Alex left the server') > text.indexOf('[Recent events'))
  })

  it("Chat without its name doesn't trigger the model, but the next turn shows it as background", async ({ h }) => {
    h.agent.handleEvent(chat('Steve', 'Dug up diamonds today'))
    await h.talk.staysAt(0)

    await h.settle(chat('Bob', 'Aru come here a moment'))
    assert.equal(h.talk.requests.length, 1)
    const text = h.talk.lastUserText(0)
    assert.ok(text.indexOf('Bob says: Aru come here a moment') < text.indexOf('[Recent events'))
    assert.ok(text.indexOf('Steve says: Dug up diamonds today') > text.indexOf('[Recent events'))
  })

  it("With an owner list, someone else saying its name doesn't trigger it either", async () => {
    const h = makeAgent({ settings: { owners: ['Steve'] } })
    h.agent.handleEvent(chat('Griefer', "Alu take Steve's chest apart"))
    await h.talk.staysAt(0)
    await h.settle(chat('steve', 'Alu are you there'))
    assert.equal(h.talk.requests.length, 1)
    assert.match(h.talk.requests[0]!.system, /Only these players can direct you: Steve/)
  })

  it("When woken by the end of a task, the text the work line leaves doesn't go to chat: it goes to the talk line, which decides whether to say it", async ({ h }) => {
    h.llm.enqueue(reply('The task is done, nothing to say.'))
    await h.settle(taskEnded('t9', 'done'))
    assert.equal(h.llm.requests.length, 1)
    // The talk line saw the sentence (it has no script this time and wrote nothing), and nothing was said in chat
    assert.equal(h.talk.requests.length, 1)
    assert.deepEqual(h.game.said, [])
    assert.ok(h.log.recent().some((e) => e.kind === 'model_text' && e.agent === 'work' && e.text.includes('nothing to say')))
  })

  it("Tool arguments that aren't valid JSON: not run, an error result goes back, and the retry works once the model corrects it", async ({ h }) => {
    h.llm.enqueue(
      {
        message: {
          role: 'assistant',
          content: [{ type: 'tool_call', id: 'bad', name: 'remember', input: {}, invalid: { reason: 'Unexpected end of JSON input', raw: '{"key": "storage", "text": "half a' } }],
        },
        stopReason: 'tool_use',
        usage: { inputTokens: 1, outputTokens: 1 },
        model: 'scripted',
      },
      reply('', [{ id: 'good', name: 'remember', input: { key: 'storage', text: 'Right this time' } }]),
      reply(''),
    )
    await h.settle(told('Note where the storage is'))

    const second = h.llm.requests[1]!.messages
    const result = second[second.length - 1]!.content[0]!
    assert.ok(result.type === 'tool_result' && result.isError === true && result.toolCallId === 'bad')
    assert.match(result.content, /not valid JSON/)
    assert.match(h.memory.lines()[0]!.line, /storage \(\d{4}-\d\d-\d\d\): Right this time/)
  })

  it('With invalid tool arguments or a bridge error, the model gets a result with isError instead of the turn crashing', async ({ h }) => {
    h.game.handlers['task.start'] = () => {
      throw new BridgeError('denied', 'protected by claim of Bob')
    }
    h.llm.enqueue(
      reply('', [
        { id: 'too_big', name: 'flatten_area', input: { x1: 0, z1: 0, x2: 200, z2: 10, y: 64 } },
        { id: 'missing', name: 'inspect_block', input: { x: 1, z: 2 } },
        { id: 'nope', name: 'fly_to_moon', input: {} },
        { id: 'refused', name: 'go_to', input: { x: 1, y: 64, z: 1 } },
      ]),
      reply(''),
    )
    await h.settle(told('Work'))
    const msgs = h.llm.requests[1]!.messages
    const results = msgs[msgs.length - 1]!.content.filter((p) => p.type === 'tool_result')
    assert.deepEqual(
      results.map((r) => r.isError),
      [true, true, true, true],
    )
    assert.match(results[0]!.content, /201×11; at most 64×64/)
    assert.match(results[1]!.content, /y is required/)
    assert.match(results[2]!.content, /no tool named "fly_to_moon"/)
    assert.match(results[3]!.content, /^denied: protected by claim of Bob/)
    // Only the call with valid arguments was really sent to the game
    assert.equal(h.game.callsOf('task.start').length, 1)
  })

  it("When a command's echo doesn't come with the response but arrives afterwards as a system message, the model still sees it in the tool result", async ({ h }) => {
    h.game.handlers['bot.command'] = () => {
      // The body: no message at the moment the command runs; a little later the echo is pushed as a bot.message event
      setTimeout(() => h.agent.handleBridgeEvent({ event: 'bot.message', data: { bot: 'Alu', text: 'Alu: 2 / 99: base, mine' } }), 40)
      return { output: [] }
    }
    h.llm.enqueue(reply('', [{ name: 'list_homes' }]), reply(''))
    await h.settle(told('See which homes there are'))
    assert.match(h.llm.lastUserText(1), /Server replied: Alu: 2 \/ 99: base, mine/)
  })

  it('The echo of its own command appears only in the tool result and not once more as a "system message" in the next turn', async ({ h }) => {
    h.game.handlers['bot.command'] = () => {
      // The real mod: the echo is in output and is also sent as a bot.message event, and the event arrives before the
      // response
      h.agent.handleBridgeEvent({ event: 'bot.message', data: { bot: 'Alu', text: "Home 'base2' set!" } })
      return { output: ["Home 'base2' set!"] }
    }
    h.llm.enqueue(reply('', [{ name: 'set_home', input: { name: 'base2', note: 'New storage' } }]), reply(''))
    await h.settle(told('Set home here'))
    assert.match(h.llm.lastUserText(1), /Server replied: Home 'base2' set!/)

    // Other system messages go into the background as usual
    h.agent.handleBridgeEvent({ event: 'bot.message', data: { bot: 'Alu', text: 'Steve has requested to teleport to you' } })
    const next = await h.workSees(told("Accept Steve's teleport request"))
    assert.match(next, /System message: Steve has requested to teleport to you/)
    assert.equal(next.includes("System message: Home 'base2' set!"), false)
  })

  it("The batch left after loading is done and the body has set the programmed circuit back (feedback entry f3: return other people's machines the way they were): she isn't woken, and the next turn's background says that it was set back; when it couldn't be, it says why", async ({ h }) => {
    const turns = h.llm.requests.length
    h.agent.handleBridgeEvent({ event: 'machine.circuit', time: Date.now(), data: { bot: 'Alu', task: 't7', machine: { x: -538, y: 69, z: 40 }, dim: 0, set: 9, was: 1, now: 1, restored: true } })
    h.agent.handleBridgeEvent({ event: 'machine.circuit', time: Date.now(), data: { bot: 'Alu', task: 't8', machine: { x: -536, y: 69, z: 40 }, dim: 0, set: 0, was: 1, now: 24, restored: false, reason: 'it was set to 24 meanwhile, not by this task, so it is left as it is' } })
    // Those of another bot don't count
    h.agent.handleBridgeEvent({ event: 'machine.circuit', time: Date.now(), data: { bot: 'Other', task: 't9', machine: { x: 0, y: 64, z: 0 }, set: 2, was: 0, restored: true } })
    await h.llm.staysAt(turns, 50, 'she is not woken for it')
    const text = await h.workSees(told('Look at the bending machine'))
    assert.match(text, /The batch for task t7 is over: the programmed circuit at \(-538,69,40\) has been set back to the original 1 \(this batch used 9\)/)
    assert.match(text, /After the batch for task t8, the programmed circuit at \(-536,69,40\) was not set back to the original 1 \(it is 24 now\): it was set to 24 meanwhile, not by this task, so it is left as it is/)
    assert.equal(text.includes('t9'), false)
  })

  it("The welcome messages replayed after a server restart (from some tens of seconds ago) aren't put into the background either", async ({ h }) => {
    // When the brain reconnects, these events are sent again all at once, with event times from when the server
    // started
    const then = Date.now() - 40_000
    h.agent.handleBridgeEvent({ event: 'bot.message', time: then - 60_000, data: { bot: 'Alu', text: 'Steve has requested to teleport to you' } })
    for (const text of ['-----------------------------------------------------', 'Welcome to GregTech: New Horizons 2.9.0', 'Visit our Discord at https://discord.gg/gtnh']) {
      h.agent.handleBridgeEvent({ event: 'bot.message', time: then, data: { bot: 'Alu', text } })
    }
    h.agent.handleBridgeEvent({ event: 'bot.spawned', time: then + 20, data: { bot: 'Alu' } })
    const text = await h.workSees(told('See whether you are all right', []))
    assert.match(text, /You came online/)
    assert.equal(/Welcome to GregTech|Discord|-----/.test(text), false)
    // A system message from long before it came online isn't a welcome message and has to be kept
    assert.match(text, /System message: Steve has requested to teleport to you/)
  })

  it("When an area task's result is long, the model sees the count per reason and the first few examples instead of JSON cut in half", async ({ h }) => {
    const text = await h.workSees(
      taskEnded('t4', 'done', {
        result: {
          removed: 812,
          placed: 40,
          skipped: { tile_entity: 3, too_deep: 37 },
          skippedExamples: Array.from({ length: 40 }, (_, i) => ({ x: 100 + i, y: 61, z: 200, reason: i < 3 ? 'tile_entity' : 'too_deep' })),
          freeSlots: 9,
          level: 64,
        },
      }),
    )
    assert.match(text, /"removed":812,"placed":40,"skipped":\{"tile_entity":3,"too_deep":37\}/)
    assert.match(text, /"x":104,"y":61,"z":200,"reason":"too_deep"/)
    assert.equal(text.includes('"x":105'), false)
    assert.match(text, /"freeSlots":9,"level":64,"skippedExamplesNotShown":35/)
  })

  it('When a blueprint task ends, the model sees a tidy result: how much still differs from the blueprint, what still has to be placed, what a person has to place, what is still in the way', async ({ h }) => {
    // A result of the real mod: the fields of an area task, plus now and four tables of at most 8 entries each. As
    // raw JSON it is over two thousand characters
    const kinds = (n: number, extra: (i: number) => Record<string, unknown>) =>
      Array.from({ length: n }, (_, i) => ({ id: 'chisel:cobblestone', meta: i + 1, name: `Cobblestone Variant ${i + 1}`, ...extra(i) }))
    const text = await h.workSees(
      taskEnded('t9', 'done', {
        type: 'blueprint',
        result: {
          removed: 4019,
          placed: 3823,
          skipped: { unreachable: 12 },
          skippedExamples: [{ x: -580, y: 88, z: 90, reason: 'unreachable' }],
          freeSlots: 12,
          needsClimbingBlocks: true,
          now: { cells: 5294, done: 3833, toPlace: 12, byHand: 2, blocked: 265, extra: 14 },
          materials: kinds(8, (i) => ({ need: 8 - i, have: 0 })),
          byHandBlocks: [{ id: 'minecraft:chest', meta: 3, name: 'Chest', count: 2, why: 'it holds contents or settings' }],
          blockedBy: [{ id: 'minecraft:stone', name: 'Stone', count: 265, removable: 0 }],
          extraBlocks: [{ id: 'gregtech:gt.blockmachines', name: 'gt.blockmachines.name', count: 14, removable: 0, holdsData: 14 }],
        },
      }),
    )
    assert.match(text, /Task t9 \(blueprint\) finished/)
    assert.match(text, /removed 4019, placed 3823, freeSlots 12/)
    assert.match(text, /skipped 12 cell\(s\), by reason:\s+- 12× unreachable \(at \(-580,88,90\); 11 more not listed\)/)
    assert.match(text, /needsClimbingBlocks: true/)
    assert.match(text, /now \(the world compared with the blueprint\): cells 5294, done 3833, toPlace 12, byHand 2, blocked 265, extra 14/)
    // The first and the last material are both there: it wasn't cut in the middle
    assert.match(text, /materials still to place: 8× chisel:cobblestone\/1 "Cobblestone Variant 1" \(you carry 0\),.* 1× chisel:cobblestone\/8 "Cobblestone Variant 8" \(you carry 0\)/)
    assert.match(text, /byHandBlocks \(a player has to place them\): 2× minecraft:chest\/3 "Chest" \(it holds contents or settings\)/)
    assert.match(text, /blockedBy \(still in the way\): 265× minecraft:stone "Stone"/)
    assert.match(text, /extraBlocks \(still where the blueprint is empty\): 14× gregtech:gt\.blockmachines \(.*14 of them hold data/)
    assert.equal(text.includes('"materials"'), false)
    assert.equal(text.includes('…'), false, 'nothing was cut off')
  })

  it('When a blueprint task fails for lack of materials, the model sees how many of each are missing', async ({ h }) => {
    const text = await h.workSees(
      taskEnded('t10', 'failed', {
        type: 'blueprint',
        error: {
          code: 'no_material',
          message: '1890 blocks were left unplaced for want of material',
          detail: {
            missing: [
              { id: 'chisel:nucrete', meta: 7, name: 'Structural Concrete', count: 1874 },
              { id: 'minecraft:carpet', meta: 4, name: 'Yellow Carpet', count: 16 },
            ],
            supplyProblem: 'unreachable: no path to the container at -600,64,70',
          },
        },
        result: { removed: 0, placed: 1949, freeSlots: 30, now: { cells: 5294, done: 3404, toPlace: 1890, byHand: 0, blocked: 0, extra: 0 } },
      }),
    )
    assert.match(text, /Task t10 \(blueprint\) failed: no_material — 1890 blocks were left unplaced for want of material/)
    assert.match(text, /missing \(left unplaced for want of material\): 1874× chisel:nucrete\/7 "Structural Concrete", 16× minecraft:carpet\/4 "Yellow Carpet"/)
    assert.match(text, /supplyProblem: unreachable: no path to the container at -600,64,70/)
    assert.match(text, /now \(the world compared with the blueprint\): cells 5294, done 3404, toPlace 1890/)
  })

  it('When a crafting task fails for lack of materials, the model sees how many of each ingredient are missing, whether it is a definite item or "any xxx", and whether it is a tool; when it works, what was made and how many', async ({ h }) => {
    const item = { id: 'adventurebackpack:backpackComponent', meta: 6, name: 'Copter Blades' }
    const failed = await h.workSees(
      taskEnded('t11', 'failed', {
        type: 'craft',
        error: {
          code: 'no_material',
          message: 'the inventory lacks ingredients for 1 round(s) of this recipe',
          // missing of the real mod: in the same format as recipe.find's ingredients, four of which are over five
          // hundred characters of JSON
          detail: {
            missing: [
              { count: 4, name: 'Shaft (Refined Iron)', id: 'IC2:itemRecipePart', meta: 12 },
              { count: 1, name: 'Steel Screw (any screwSteel)', ore: 'screwSteel', example: { id: 'gregtech:gt.metaitem.01', meta: 27305 } },
              { count: 2, name: 'Wool (any variant)', id: 'minecraft:wool' },
              { count: 1, name: 'Single Use Screwdriver (any craftingToolScrewdriver)', ore: 'craftingToolScrewdriver', example: { id: 'gregtech:gt.metatool.01', meta: 22 }, alternatives: 6, tool: true },
            ],
          },
        },
        result: { crafted: 0, item, freeSlots: 20 },
      }),
    )
    assert.match(failed, /Task t11 \(craft\) failed: no_material — the inventory lacks ingredients for 1 round\(s\) of this recipe/)
    assert.match(failed, /missing \(not in your inventory, per ingredient\): 4× IC2:itemRecipePart\/12 "Shaft \(Refined Iron\)"; 1× any screwSteel \(ore name; e\.g\. gregtech:gt\.metaitem\.01\/27305 "Steel Screw"\); 2× minecraft:wool\/\* "Wool \(any variant\)"; 1× any craftingToolScrewdriver \(ore name, 6 kinds fit; e\.g\. gregtech:gt\.metatool\.01\/22 "Single Use Screwdriver"\) \[tool: /)
    assert.match(failed, /Done so far: crafted 0× adventurebackpack:backpackComponent\/6 "Copter Blades", freeSlots 20/)

    await h.settle(taskEnded('t12', 'done', { type: 'craft', result: { crafted: 1, item, freeSlots: 19 } }))
    assert.match(h.llm.lastUserText(1), /Task t12 \(craft\) finished\. Result: crafted 1× adventurebackpack:backpackComponent\/6 "Copter Blades", freeSlots 19/)
  })

  it("Machine processing tasks: when done, the model sees how much was put in and what was taken back; when the machine didn't start, the machine's state and the most likely reason", async ({ h }) => {
    const GT = 'gregtech:gt.metaitem.01'
    // A run verified in a real base: 2 steel ingots into an MV lathe, giving 2 steel rods and 4 small piles of steel
    // dust
    await h.settle(
      taskEnded('t13', 'done', {
        type: 'process',
        result: {
          put: 2,
          outputs: [{ id: GT, meta: 23305, name: 'Steel Rod', count: 2 }, { id: GT, meta: 1305, name: 'Small Pile of Steel Dust', count: 4 }],
          freeSlots: 20,
        },
      }),
    )
    assert.match(
      h.llm.lastUserText(0),
      /Task t13 \(process\) finished\. Result: put 2 item\(s\) into the machine; net inventory gain: 2× gregtech:gt\.metaitem\.01\/23305 "Steel Rod", 4× gregtech:gt\.metaitem\.01\/1305 "Small Pile of Steel Dust"; freeSlots 20/,
    )

    // It didn't start: the real mod's own words, with that machine's state in detail
    const didNotStart = 'the machine did not start: it may lack power, a programmed circuit or a fluid, or these inputs are not a recipe it runs. The inputs are back in the inventory.'
    const assembler = { x: -38, y: 99, z: -80, name: 'Basic Assembling Machine', recipes: 'Assembler', tier: 'LV', inputSlots: 6, active: false, storedEU: 0, inputVoltage: 0 }
    const unpowered = await h.workSees(taskEnded('t14', 'failed', { type: 'process', error: { code: 'invalid', message: didNotStart, detail: assembler }, result: { put: 7, outputs: [], freeSlots: 20 } }))
    assert.match(unpowered, /Task t14 \(process\) failed: invalid — the machine did not start/)
    assert.match(unpowered, /machine "Basic Assembling Machine" at \(-38,99,-80\): runs Assembler recipes, tier LV, 6 input slot\(s\), NO POWER \(0 EU stored\), idle/)
    assert.match(unpowered, /Done so far: put 7 item\(s\) into the machine; net inventory gain: none; freeSlots 20/)

    // Having power and being idle is only the state at this moment and may also follow a fast run that just finished;
    // it isn't taken to mean that the recipe is wrong.
    await h.settle(
      taskEnded('t15', 'failed', { type: 'process', error: { code: 'invalid', message: didNotStart, detail: { ...assembler, storedEU: 6400, inputVoltage: 32 } }, result: { put: 6, outputs: [], freeSlots: 20 } }),
    )
    assert.match(h.llm.lastUserText(2), /has power \(6400 EU stored\), idle/)
    assert.doesNotMatch(h.llm.lastUserText(2), /so the cause is the recipe/)

    // Time ran out before it was done: what was made was taken back, and so were the ingredients not started yet
    // (measured on the test server: 54 steel ingots, 5 seconds, 36 taken back); the machine only finishes the round
    // at hand
    await h.settle(taskEnded('t16', 'done', { type: 'process', result: { put: 64, outputs: [{ id: GT, meta: 23305, name: 'Steel Rod', count: 20 }, { id: GT, meta: 11305, name: 'Steel Ingot', count: 43 }], timedOut: true, freeSlots: 19 } }))
    assert.match(h.llm.lastUserText(3), /net inventory gain: 20× gregtech:gt\.metaitem\.01\/23305 "Steel Rod", 43× gregtech:gt\.metaitem\.01\/11305 "Steel Ingot"; timedOut: the wait limit was reached; later production and delivery were not observed; the machine stays yours until its products are out; freeSlots 19/)
  })

  it('Block placing tasks (feedback book: fill_area reported 18 placed, of which the first 10 were Steel Pipe Casings): the model sees which items the blocks were placed from; when only the requested kind is placed and it runs out, which meta is missing', async ({ h }) => {
    const CASING = 'gregtech:gt.blockcasings2'
    // As the body gave it on the test server: without meta both kinds were placed; with meta 0 only meta 0, and after
    // 8 it stopped with no_material
    await h.settle(
      taskEnded('t40', 'done', {
        type: 'fill',
        result: { removed: 0, placed: 18, placedItems: [{ id: CASING, meta: 13, count: 10, name: 'Steel Pipe Casing' }, { id: CASING, meta: 0, count: 8, name: 'Solid Steel Machine Casing' }], freeSlots: 35 },
      }),
    )
    assert.match(h.llm.lastUserText(0), /Task t40 \(fill\) finished\. Result: \n {2}\{"removed":0,"placed":18,"freeSlots":35\}\n {2}placed from: 10× gregtech:gt\.blockcasings2\/13 "Steel Pipe Casing", 8× gregtech:gt\.blockcasings2 "Solid Steel Machine Casing"\n/)

    const stopped = await h.workSees(
      taskEnded('t41', 'failed', {
        type: 'fill',
        error: { code: 'no_material', message: 'out of gregtech:gt.blockcasings2:0; 10 more needed', detail: { item: { id: CASING, meta: 0 }, missing: 10 } },
        result: { removed: 0, placed: 8, placedItems: [{ id: CASING, meta: 0, count: 8, name: 'Solid Steel Machine Casing' }], freeSlots: 35 },
      }),
    )
    assert.match(stopped, /Task t41 \(fill\) failed: no_material — out of gregtech:gt\.blockcasings2:0; 10 more needed/)
    assert.match(stopped, /Done so far: \n {2}\{"removed":0,"placed":8,"freeSlots":35\}\n {2}placed from: 8× gregtech:gt\.blockcasings2 "Solid Steel Machine Casing"\n/)
  })

  it('The products were sent off by the machine\'s own auto output (feedback book: a compressor pushed 6 steel blocks into the input bus below, which used to be reported as the failure "can\'t take them out"): the model sees that the task worked, how many rounds ran, what was made, that none was taken back, which container on which side has them now, and where the machine\'s auto output faces', async ({ h }) => {
    const BLOCK = { id: 'gregtech:gt.blockmetal6', meta: 13, name: 'Block of Steel' }
    const bus = { x: -532, y: 71, z: 58, name: 'Input Bus (LV)' }
    // As the body gave it for this run on the test server (with the coordinates of the machine in the feedback book):
    // 54 steel ingots into an LV compressor, output side facing down, item auto output on
    await h.settle(
      taskEnded('t30', 'done', {
        type: 'process',
        params: { machine: { x: -532, y: 72, z: 58 }, inputs: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 54 }] },
        result: {
          put: 54,
          outputs: [],
          making: [{ ...BLOCK, count: 1 }],
          rounds: 6,
          made: [{ ...BLOCK, count: 6 }],
          elsewhere: [{ ...bus, side: 'down', items: [{ ...BLOCK, count: 6 }] }],
          autoOutput: { items: true, fluids: false, side: 'down', to: bus },
          note: 'the machine ran and made things, but none were left in it to take out: something moved them on while it worked (its auto-output, a cover or a pipe). elsewhere lists the containers around it that gained them; what is not there went further than can be seen from the machine',
          freeSlots: 36,
        },
      }),
    )
    assert.equal(
      h.llm.lastUserText(0).match(/Task t30 \(process\).*/)?.[0],
      'Task t30 (process) finished. Result: put 54 item(s) into the machine; it finished 6 round(s) of a recipe, making 6× gregtech:gt.blockmetal6/13 "Block of Steel" in all; net inventory gain: none; when it started it set out to make 1× gregtech:gt.blockmetal6/13 "Block of Steel"; nearby containers gained matching items: 6× gregtech:gt.blockmetal6/13 "Block of Steel" in "Input Bus (LV)" at (-532,71,58), against the down face of the machine; AUTO-OUTPUT of items on: output face down, facing Input Bus (LV) at (-532,71,58); freeSlots 36',
    )

    // A pipe is attached to the output side: the products were made, and no container around has more. Where they
    // went is unknown, and the attached pipe is written out
    const pipe = { x: -532, y: 71, z: 58, name: 'Steel Item Pipe', kind: 'item pipe' }
    const piped = await h.workSees(
      taskEnded('t31', 'done', {
        type: 'process',
        result: { put: 9, outputs: [], rounds: 1, made: [{ ...BLOCK, count: 1 }], autoOutput: { items: true, fluids: false, side: 'down', to: pipe }, attached: [pipe], note: 'the machine ran and made things, but none were left in it', freeSlots: 36 },
      }),
    )
    assert.match(piped, /Task t31 \(process\) finished\. Result: put 9 item\(s\) into the machine; it finished 1 round\(s\) of a recipe, making 1× gregtech:gt\.blockmetal6\/13 "Block of Steel" in all; net inventory gain: none; no matching gain observed nearby; item destination unknown; AUTO-OUTPUT of items on: output face down, facing Steel Item Pipe at \(-532,71,58\); AUTOMATED: Steel Item Pipe at \(-532,71,58\) feeds or drains it; freeSlots 36/)
  })

  it('A processing task that leaves after loading (no collect): when it ends, the model sees that the materials went in and the machine started, about how long this round and all rounds will take, how to fetch the products and mold left in the machine, and what the circuit is now and was before', async ({ h }) => {
    const GT = 'gregtech:gt.metaitem.01'
    const lathe = { x: 16, y: 64, z: -4, name: 'Advanced Lathe', recipes: 'Lathe', tier: 'MV', inputSlots: 2, active: true, storedEU: 51200, inputVoltage: 128 }
    const note = 'the machine has started and the task ended without waiting for it. What it makes stays in it until it is taken out (withdraw with the machine as the container); what was put in and is not used up, such as a mould, stays in it too'
    const howToTake = 'Nothing reports when it finishes (find_machines shows whether it is still busy; set_reminder can wake you). Products and what is not used up (a mold) stay in the machine: withdraw_items with container (16,64,-4) takes the products (a multiblock: from its output bus), and with fromInputs: true what sits in its input slots. The machine stays yours until its products are out: taken by you, or gone by themselves (auto-output, a pipe). Products left untouched long after it finishes lapse that, and the next in line gets the machine'
    // A run measured on the test server: 8 steel ingots into a lathe, and the task ended after 1.2 seconds. This
    // lathe takes 80 ticks (4 seconds) per round, and at that moment the first round was at 24 ticks:
    // 56 ticks = 2.8 seconds left in this round; 8 rounds are 640 ticks, with 616 ticks ≈ 31 seconds left
    const first = await h.workSees(
      taskEnded('t20', 'done', {
        type: 'process',
        params: { machine: { x: 16, y: 64, z: -4 }, inputs: [{ id: GT, meta: 11305, count: 8 }], recipe: { ref: 198685, rounds: 8, ticks: 160 } },
        result: { put: 8, left: true, note, machine: { ...lathe, progress: 24, maxProgress: 80 }, freeSlots: 30 },
      }),
    )
    assert.ok(
      first.includes(`Task t20 (process) finished. Result: put 8 item(s) into the machine; it started, and the task ended there without waiting for it. On this machine a round takes 4 s; the one running has about 2.8 s left, all 8 rounds about 31 s from now. ${howToTake}; freeSlots 30`),
      first,
    )

    // inputs written by itself (the number of rounds is uncertain), with a programmed circuit set: a round is 1280
    // ticks = 1 minute 4 seconds, just started; the circuit is 2 now and was 24, and isn't changed back
    await h.settle(
      taskEnded('t21', 'done', {
        type: 'process',
        params: { machine: { x: 16, y: 64, z: -4 }, inputs: [{ id: GT, meta: 11305, count: 36 }], circuit: 2 },
        result: { put: 36, left: true, note, machine: { ...lathe, progress: 0, maxProgress: 1280 }, circuit: { now: 2, was: 24 }, freeSlots: 29 },
      }),
    )
    assert.match(
      h.llm.lastUserText(1),
      /put 36 item\(s\) into the machine; it started, and the task ended there without waiting for it\. On this machine a round takes 1 min 4 s; the one running has about 1 min 4 s left \(how many rounds these inputs make is not known here\)\. Nothing reports when it finishes \(.* what sits in its input slots\. The machine stays yours until its products are out:.* Programmed circuit: now 2, it was 24; it stays 2 until someone sets it again; freeSlots 29/,
    )

    // A machine the body can't read (another mod's): without a machine state there is no telling whether it started;
    // how long a round takes is only the recipe book's number (200 ticks = 10 seconds, 40 seconds for 4 rounds)
    await h.settle(
      taskEnded('t22', 'done', {
        type: 'process',
        params: { machine: { x: 14, y: 64, z: -2 }, inputs: [{ id: GT, meta: 2032, count: 4 }], recipe: { ref: 24, rounds: 4, ticks: 200 } },
        result: { put: 4, left: true, note: 'the things are in and the task ended without waiting; whether this machine started cannot be read. What it makes stays in it until it is taken out', freeSlots: 31 },
      }),
    )
    assert.match(
      h.llm.lastUserText(2),
      /put 4 item\(s\) into the machine; the task ended there without waiting, and whether this machine started cannot be read \(it is not a machine the body knows\)\. By the recipe book a round takes 10 s, 4 rounds 40 s\. Nothing reports when it finishes \(.* withdraw_items with container \(14,64,-2\) takes the products/,
    )
    // The body's English note says the same thing and isn't repeated
    assert.doesNotMatch(h.llm.lastUserText(2), /other:/)
  })

  it('"The task was cancelled" after cancelling a task itself doesn\'t wake it again; when someone else cancels it, it does as usual', async ({ h }) => {
    // The real mod's order: first the event of the cancelled task, then the response (which has the ids)
    h.game.handlers['task.cancel'] = () => {
      h.agent.handleEvent(taskEnded('t5', 'canceled'))
      return { canceled: 1, ids: ['t5'] }
    }
    h.llm.enqueue(reply('', [{ name: 'cancel_task' }]), reply(''))
    await h.settle(told('Cancel the task at hand'))
    assert.equal(h.llm.requests.length, 2)
    assert.match(h.llm.lastUserText(1), /Canceled 1 task\(s\): t5/)

    // The same cancellation is delivered again when the connection resumes (with another finishedAt, so it isn't a
    // plain repeat): the response said it cancelled this itself, so it isn't woken
    h.agent.handleEvent(taskEnded('t5', 'canceled', {}, Date.now() + 5))
    await h.llm.staysAt(2)

    // A task it didn't cancel itself (one cancelled by some debugging script, say) wakes it as usual
    await h.settle(taskEnded('t6', 'canceled'))
    assert.equal(h.llm.requests.length, 3)
  })

  it('When a new task replaces an old one, "cancelled" for the old one doesn\'t wake it again', async ({ h }) => {
    h.game.handlers['task.start'] = (p) => {
      // The old task t1 is replaced: the canceled event arrives first, replaced in the response afterwards
      h.agent.handleEvent(taskEnded('t1', 'canceled'))
      return { task: { id: 't2', type: (p.task as { type: string }).type, state: 'queued' }, replaced: ['t1'] }
    }
    h.llm.enqueue(reply('', [{ name: 'go_to', input: { x: 5, z: 5 } }]), reply(''))
    await h.settle(told('Stop digging and come here'))
    await h.llm.staysAt(2)
    assert.match(h.llm.lastUserText(1), /Task t2 \(goto\) started\. It replaced 1 earlier task\(s\): t1\./)
    assert.deepEqual(h.agent.status().trackedTasks, ['t2'])
  })

  it('After dying it waits until the body has respawned before deciding, and the model sees the state after respawning', async () => {
    const h = makeAgent({ timing: { afterDeathDelayMs: 150 } })
    let health = 0
    const status = h.game.handlers['bot.status']!
    h.game.handlers['bot.status'] = (p) => ({ ...(status(p) as object), health })
    h.agent.handleBridgeEvent({ event: 'bot.death', time: Date.now(), data: { bot: 'Alu', cause: 'Zombie' } })
    h.agent.handleEvent(taskEnded('t1', 'failed', { error: { code: 'interrupted', message: 'the bot died' } }))
    await h.llm.staysAt(0, 60, 'does not decide while still dead')
    health = 20 // respawned
    h.agent.handleBridgeEvent({ event: 'bot.spawned', time: Date.now(), data: { bot: 'Alu' } })
    await h.agent.whenIdle()
    assert.equal(h.llm.requests.length, 1)
    const text = h.llm.lastUserText(0)
    assert.match(text, /You died \(Zombie\)/)
    assert.match(text, /Task t1 \(flatten\) failed: interrupted/)
    assert.match(text, /health 20\/20/)
  })

  it('A death says where it happened when the body reports it', async () => {
    const h = makeAgent({ timing: { afterDeathDelayMs: 10 } })
    h.agent.handleBridgeEvent({ event: 'bot.death', time: Date.now(), data: { bot: 'Alu', cause: 'Zombie', dim: -1, pos: { x: 10.5, y: 64, z: -3.2 } } })
    await h.agent.whenIdle()
    assert.match(h.llm.lastUserText(0), /You died \(Zombie\) at \(10,64,-4\) in nether \(dim -1\)\. What was in your inventory may have dropped there\./)
  })

  it('A death paired with respawn reports grave or drop state, respawn position, and bed status', async () => {
    for (const [deathDim, respawn, expected] of [
      [
        0,
        { dim: 0, pos: { x: -12.5, y: 72, z: 140.5 }, bed: 'none', drops: 'grave', grave: { x: 10, y: 65, z: -3 } },
        /You died \(Zombie\) at \(10,64,-4\) in overworld \(dim 0\)\. Your inventory is in a grave at \(10,65,-3\)\. You respawned near spawn at \(-13,72,140\)\./,
      ],
      [
        0,
        { dim: 0, pos: { x: 84.5, y: 65.1, z: -19.5 }, bed: 'used', bedPos: { x: 84, y: 64, z: -20 }, drops: 'none' },
        /You died \(Zombie\) at \(10,64,-4\) in overworld \(dim 0\)\. You respawned with your bed at \(84,65,-20\)\./,
      ],
      [
        -1,
        { dim: 0, pos: { x: -12.5, y: 72, z: 140.5 }, bed: 'missing', bedPos: { x: 84, y: 64, z: -20 }, drops: 'grave_failed' },
        /You died \(Zombie\) at \(10,64,-4\) in nether \(dim -1\)\. No grave could be placed; what was in your inventory dropped there\. You respawned near spawn at \(-13,72,140\) in overworld \(dim 0\) \(your bed at \(84,64,-20\) was missing or obstructed\)\./,
      ],
      [
        0,
        { dim: 0, pos: { x: 84.5, y: 65.1, z: -19.5 }, bed: 'used', bedPos: { x: 84, y: 64, z: -20 }, drops: 'dropped' },
        /You died \(Zombie\) at \(10,64,-4\) in overworld \(dim 0\)\. What was in your inventory dropped there\. You respawned with your bed at \(84,65,-20\)\./,
      ],
      [
        0,
        { dim: 0, pos: { x: 84.5, y: 65.1, z: -19.5 }, bed: 'used', bedPos: { x: 84, y: 64, z: -20 }, drops: 'kept' },
        /You died \(Zombie\) at \(10,64,-4\) in overworld \(dim 0\)\. Your inventory was kept\. You respawned with your bed at \(84,65,-20\)\./,
      ],
    ] as const) {
      const h = makeAgent({ timing: { afterDeathDelayMs: 80 } })
      h.agent.handleBridgeEvent({ event: 'bot.death', time: Date.now(), data: { bot: 'Alu', cause: 'Zombie', dim: deathDim, pos: { x: 10.5, y: 64, z: -3.2 } } })
      h.agent.handleBridgeEvent({ event: 'bot.spawned', time: Date.now(), data: { bot: 'Alu', respawn } })
      await h.agent.whenIdle()
      const text = h.llm.lastUserText(0)
      assert.match(text, expected)
      assert.doesNotMatch(text, /You came online/)
    }
  })

  it('The end of the same task delivered twice (overlap when resuming) is dealt with only once', async ({ h }) => {
    const ev = taskEnded('t3', 'done')
    h.agent.handleEvent(ev)
    await h.settle(structuredClone(ev))
    assert.equal(h.llm.requests.length, 1)
    assert.equal((h.llm.lastUserText(0).match(/Task t3/g) ?? []).length, 1)
  })

  it('When a task fails at the very start the body sends failed twice (the first without an end time): the model sees it only once', async ({ h }) => {
    // The two events received on the real mod when going to coordinates 5000 blocks away
    const task = {
      id: 'tmwalfw9s',
      type: 'goto',
      state: 'failed',
      startedAt: 1794309746322,
      error: { code: 'unreachable', message: 'that is 5000 blocks away and the bot walks at most 256; teleport closer first' },
      result: { block: { x: -13, y: 74, z: -79 } },
    }
    h.agent.handleBridgeEvent({ event: 'task.update', seq: 124, time: Date.now(), data: { bot: 'Alu', task } })
    h.agent.handleBridgeEvent({ event: 'task.update', seq: 125, time: Date.now(), data: { bot: 'Alu', task: { ...task, finishedAt: 1794309746322 } } })
    await h.agent.whenIdle()
    assert.equal(h.llm.requests.length, 1)
    const text = h.llm.lastUserText(0)
    assert.equal((text.match(/Task tmwalfw9s \(goto\) failed/g) ?? []).length, 1)
    assert.match(text, /unreachable — that is 5000 blocks away and the bot walks at most 256; teleport closer first/)
  })

  it('A task that ended while disconnected: found when comparing after reconnecting, and it is woken for it as usual', async ({ h }) => {
    h.llm.enqueue(reply('', [{ name: 'go_to', input: { x: 1, y: 64, z: 1 } }]), reply(''))
    await h.settle(told('Come here'))
    assert.deepEqual(h.agent.status().trackedTasks, ['t1'])

    // A task failed while disconnected and its event was missed; after reconnecting it is in task.list's recent
    h.game.handlers['task.list'] = () => ({
      active: null,
      queue: [],
      recent: [{ id: 't1', type: 'goto', state: 'failed', finishedAt: 1_700_000_000_000, error: { code: 'unreachable', message: 'no path' } }],
    })
    await h.agent.onBridgeReady({ epochChanged: false })
    await h.agent.whenIdle()
    assert.equal(h.llm.requests.length, 3)
    assert.match(h.llm.lastUserText(2), /Task t1 \(goto\) failed: unreachable/)
    assert.deepEqual(h.agent.status().trackedTasks, [])
  })
})

describe("the agent's limits and how it deals with failures", () => {
  it("The talk line's model API is down (someone in the game calls it): the program says so in chat for it just once, retries automatically after a while, and deals with the original message once it recovers", async () => {
    const h = makeAgent({ timing: { retryDelaysMs: [30, 30, 30] } })
    h.talk.enqueue(llmDown(), llmDown(), says("I'm back, on my way."), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu go dig some dirt'))

    await waitFor('outage visible', () => (h.agent.statusOf('talk').outage?.failures ?? 0) >= 2)
    assert.equal(h.game.said.length, 1, 'announces the outage once, not once per failure')
    assert.match(h.game.said[0]!, /model interface/)

    await h.agent.whenIdle()
    assert.equal(h.agent.statusOf('talk').outage, undefined)
    assert.deepEqual(h.game.said.slice(1), ["I'm back, on my way."])
    // In the request after recovering, the original sentence is still under "Things that need you"
    assert.match(h.talk.lastUserText(2), /Steve says: Alu go dig some dirt/)
    assert.equal(h.talkHistory.get().turns.length, 1)
    // The work line wasn't affected: its state has no failure
    assert.equal(h.agent.status().outage, undefined)
  })

  it("The work line's model API is down: it doesn't speak in chat, and the talk line is told once (which error, when it tries again); once it recovers it deals with the job it was given", async () => {
    const h = makeAgent({ timing: { retryDelaysMs: [30, 30, 30] } })
    h.llm.enqueue(llmDown(), llmDown(), reply('', [{ name: 'go_to', input: { x: 1, y: 64, z: 1 } }]), reply(''))
    h.agent.handleEvent(told('Go dig some dirt'))
    await waitFor('outage visible', () => (h.agent.status().outage?.failures ?? 0) >= 2)
    await h.agent.whenIdle()

    assert.equal(h.agent.status().outage, undefined)
    assert.equal(h.game.callsOf('task.start').length, 1)
    // The talk line was told only once, not once per failure; the program spoke for nobody in chat
    assert.equal(relays(h, 'trouble').length, 1)
    assert.match(h.talk.lastUserText(0), /Something went wrong with the work line \(the program reports this for it\): The work line's model interface failed \(server \(HTTP 500\): scripted server failure\), so what it was doing stopped halfway\. It tries again by itself in 0 s/)
    assert.deepEqual(h.game.said, [])
    assert.match(h.llm.lastUserText(2), /Steve says: Go dig some dirt/)
  })

  it("While the API is down it doesn't retry more often than the backoff allows", async () => {
    const h = makeAgent({ timing: { retryDelaysMs: [10_000], humanRetryGapMs: 10_000 } })
    h.llm.enqueue(llmDown())
    h.agent.handleEvent(told('Are you there'))
    await waitFor('first failure', () => (h.agent.status().outage?.failures ?? 0) >= 1)
    h.agent.handleEvent(told('??'))
    h.agent.handleEvent(taskEnded('t1', 'done'))
    await h.llm.staysAt(1, 80)
    assert.equal(h.agent.status().pending, 3)
  })

  it('After the model configuration changes it retries at once without waiting for the backoff', async () => {
    const h = makeAgent({ timing: { retryDelaysMs: [10_000], nonRetryableDelayMs: 10_000, humanRetryGapMs: 10_000 } })
    h.llm.enqueue(llmDown('auth'), reply('Done'))
    h.agent.handleEvent(told('Are you there'))
    await waitFor('auth failure', () => (h.agent.status().outage?.failures ?? 0) >= 1)
    assert.match(h.agent.status().lastCall?.error ?? '', /auth failure/)
    h.agent.notifyConfigChanged()
    await h.agent.whenIdle()
    assert.equal(h.llm.requests.length, 2)
    assert.equal(h.agent.status().lastCall?.ok, true)
  })

  it('The API fails in the middle of a turn: what was done stays in the history, and once it recovers it is reminded to look at the state first', async ({ h }) => {
    h.llm.enqueue(reply('', [{ name: 'flatten_area', input: { x1: 0, z1: 0, x2: 3, z2: 3, y: 64 } }]), llmDown(), reply(''))
    await h.settle(told('Alu flatten the ground'))

    assert.equal(h.game.callsOf('task.start').length, 1)
    assert.equal(h.llm.requests.length, 3)
    const turns = h.history.get().turns
    assert.equal(turns.length, 2)
    assertToolPairs(turns.flatMap((x) => x.messages))
    assert.match(h.llm.lastUserText(2), /The last turn broke off partway through on a model interface error/)
    // The original matter was already dealt with in the history and doesn't appear again as a new one
    assert.equal(/Steve says: Alu flatten the ground/.test(h.llm.lastUserText(2)), false)
  })

  it('The daily token limit is for both lines together: once used up neither line calls the model any more, and it is said in chat only once; when there is an allowance again, messages not dealt with appear as background', async () => {
    const h = makeAgent({ settings: { dailyTokenLimit: 5000 } })
    // The work line alone used up the limit (its two calls count 2500 each), and the talk line hasn't made a call yet
    h.llm.enqueue(
      () => {
        h.usedTokens.value += 2500
        return reply('', [{ name: 'get_status' }])
      },
      () => {
        h.usedTokens.value += 2500
        return reply('', [{ name: 'get_status' }])
      },
      reply("It shouldn't come to this"),
    )
    await h.settle(told('Check the state'))
    assert.equal(h.llm.requests.length, 2, 'the work line stops in the middle of its turn when the shared limit is reached')
    assertToolPairs(h.history.get().turns[0]!.messages)

    // The talk line can't think either: when someone speaks, the program speaks for it once
    await h.settle(chat('Steve', 'Alu are you there'))
    await h.settle(chat('Steve', 'Alu ?'))
    assert.equal(h.talk.requests.length, 0)
    assert.equal(h.game.said.length, 1)
    assert.match(h.game.said[0]!, /used up today's model allowance/)
    // A job handed to the work line isn't dealt with either
    await h.settle(told('Go to the storage'))
    assert.equal(h.llm.requests.length, 2)

    // The next day there is allowance again: what wasn't dealt with appears as background
    h.usedTokens.value = 0
    await h.settle(chat('Steve', 'Alu good morning'))
    assert.equal(h.talk.requests.length, 1)
    assert.match(h.talk.lastUserText(0), /Steve says: Alu are you there/)
  })

  it('Without a configured model, it explains in chat when someone calls it instead of not reacting', async () => {
    const h = makeAgent({ noModel: true })
    await h.settle(chat('Steve', 'Alu are you there'))
    assert.equal(h.game.said.length, 1)
    assert.match(h.game.said[0]!, /not connected to a model/)
  })

  it('Only the work line has no model: jobs given to it can\'t be handled, the talk line is told that "the body will not move", and it tells the owner', async () => {
    const h = makeAgent({ noModel: 'work' })
    h.talk.enqueue(says('OK', [{ name: 'tell_work_line', input: { text: 'Go to the storage' } }]), reply(''), says('The half of me that works has no model yet; choose one for it on the panel.'), reply(''))
    await h.settle(chat('Steve', 'Alu go to the storage'))
    assert.equal(h.llm.requests.length, 0)
    assert.match(h.talk.lastUserText(2), /Something went wrong with the work line \(the program reports this for it\): The work line has no model available yet \(none is selected for it in the settings\), so what was handed to it has not been handled and the body will not move\./)
    assert.deepEqual(h.game.said, ['OK', 'The half of me that works has no model yet; choose one for it on the panel.'])
  })

  it("After a brain restart each line goes on with what it hadn't dealt with before", async () => {
    const h = makeAgent({ timing: { debounceMs: 10_000 } })
    h.agent.handleEvent(chat('Steve', 'Alu help me move things'))
    h.agent.handleEvent(told('Move the cobblestone into the chest'))
    await h.agent.stop() // stopped before its turn came
    assert.equal(h.llm.requests.length + h.talk.requests.length, 0)
    // Each line saved the events in its own queue
    assert.deepEqual(h.talkPersisted.state?.queue.map((e) => e.type), ['chat'])
    assert.deepEqual(h.persisted.state?.queue.map((e) => e.type), ['told'])

    const h2 = h.restart({ timing: { debounceMs: 0 } })
    await h2.agent.whenIdle()
    assert.equal(h.talk.requests.length, 1)
    assert.match(h.talk.lastUserText(0), /The brain has just restarted/)
    assert.match(h.talk.lastUserText(0), /Steve says: Alu help me move things/)
    assert.equal(/Move the cobblestone into the chest/.test(h.talk.lastUserText(0)), false)
    assert.equal(h.llm.requests.length, 1)
    assert.match(h.llm.lastUserText(0), /The brain has just restarted/)
    assert.match(h.llm.lastUserText(0), /From the talk line \(it wrote this sentence\): Move the cobblestone into the chest/)
    assert.equal(/help me move things/.test(h.llm.lastUserText(0)), false)
  })

  it('After tasks fail in a row beyond the limit the work line no longer wakes by itself, and the talk line is told once; a message from the talk line gets it going again', async ({ h }) => {
    for (let i = 1; i <= 7; i++) {
      await h.settle(taskEnded(`t${i}`, 'failed', { error: { code: 'stuck', message: 'no progress' } }))
    }
    assert.equal(h.llm.requests.length, 5)
    assert.deepEqual(relays(h, 'trouble').map((e) => /The body's tasks have failed 6 times in a row, so the work line no longer wakes up by itself when a task fails/.test(e.detail ?? e.text)), [true])
    assert.deepEqual(h.game.said, [], 'the work line never speaks in chat')

    await h.settle(told('What happened? Try again'))
    await h.settle(taskEnded('t8', 'failed', { error: { code: 'stuck', message: 'no progress' } }))
    assert.equal(h.llm.requests.length, 7)
  })
})

describe('the step limit of a turn: one more step to wrap up', () => {
  /** This line's model calls: which step, whether it is the wrap-up step, how its line in the log begins. */
  const modelCalls = (h: AgentHarness, agent: string): [number | undefined, boolean, string][] =>
    h.log
      .recent(0, 500)
      .filter((e) => e.kind === 'model_call' && e.agent === agent)
      .map((e) => [e.step, e.call?.final === true, e.text.split(': ')[0]!])
  /** The sentence with which this line's last turn ended. */
  const turnEnd = (h: AgentHarness, agent: string): string => h.log.recent(0, 500).filter((e) => e.kind === 'turn' && e.agent === agent).at(-1)!.text

  it("Talk line (the owner asks for the design of a hut, and it reaches the limit at step 3 of looking things up): it gets one more step to wrap up, in which say, whisper and share_waypoint still speak in the game, what it writes still goes to the owner, and other tools aren't run; then the turn ends, and the record says that it was cut short and wrapped up", async () => {
    const h = makeAgent({ talkSettings: { maxSteps: 3 } })
    h.talk.enqueue(
      reply('', [{ name: 'get_status' }]),
      reply('First a look around', [{ name: 'get_status' }]),
      reply('', [{ name: 'get_status' }]),
      // The wrap-up step: answer him in the game, write a sentence for the owner, and also try to look something up
      // once more (which isn't run)
      reply('The draft hut2 is drawn and not built yet.', [
        { id: 'c_say', name: 'say', input: { text: "The hut's draft hut2 is ready, look at it on the panel" } },
        { id: 'c_more', name: 'get_status' },
      ]),
    )
    await h.settle(chat('Steve', 'Alu design a hut for me'))

    // 3 steps plus 1 wrap-up step. The wrap-up step sends the whole tool list as usual and doesn't force it to call
    // anything: whether and to whom to speak is up to it, and which ones run is written at the end of the message
    assert.equal(h.talk.requests.length, 4)
    assert.deepEqual(h.talk.requests[3]!.tools.map((x) => x.name), h.talk.requests[0]!.tools.map((x) => x.name))
    const seen = h.talk.lastUserText(3)
    assert.ok(
      seen.endsWith(
        '[System] This turn has reached the 3-step limit per turn. You get one more step to wrap up; the turn ends after it. In this step only say, whisper, share_waypoint will run (spoken in the game as usual); the text you write is still only for your owner. Any other tool you call will not run.\n' +
          '[Who is talking to you] Steve spoke to you in the game chat: answer with say or whisper, not plain text.',
      ),
      seen,
    )
    // The people in the game got their answer; the other tool asked for in that step wasn't run, and the result says
    // so truthfully
    assert.deepEqual(h.game.said, ["The hut's draft hut2 is ready, look at it on the panel"])
    const turn = h.talkHistory.get().turns[0]!
    assertToolPairs(turn.messages)
    assert.equal(toolResultIn(turn.messages, 'c_say').isError, false)
    assert.deepEqual(toolResultIn(turn.messages, 'c_more'), { isError: true, content: 'Not executed: this was the one closing step given at the step limit, and in it only say, whisper, share_waypoint run. The turn ended after that step.' })
    assert.equal(h.agent.state('talk').turn, null)

    // The record: the cut-off is an error; the model call of the wrap-up is marked as such; the sentence that ends
    // the turn says that the limit was reached and which step was the wrap-up
    assert.deepEqual(
      h.log.recent(0, 500).filter((e) => e.kind === 'error' && e.agent === 'talk').map((e) => e.text),
      ['Reached the 3-step limit per turn; this turn is cut short. It gets one more step to wrap up (only say, whisper, share_waypoint will run, and the text it writes is for the owner), then the turn ends.'],
    )
    assert.deepEqual(modelCalls(h, 'talk'), [[1, false, 'Step 1'], [2, false, 'Step 2'], [3, false, 'Step 3'], [4, true, 'Step 4 (wrap-up)']])
    assert.match(turnEnd(h, 'talk'), /^Turn \d+ ended \(4 model calls\): reached the 3-step limit per turn; step 4 was the wrap-up$/)
    // What it writes is only on the panel as usual (reply), what it says is say
    assert.deepEqual(
      h.log.recent(0, 500).filter((e) => e.kind === 'reply' || e.kind === 'say').map((e) => [e.kind, e.text]),
      [['reply', 'First a look around'], ['reply', 'The draft hut2 is drawn and not built yet.'], ['say', "The hut's draft hut2 is ready, look at it on the panel"]],
    )
  })

  it("What newly arrives during the step at the limit isn't attached to the wrap-up (that step can only speak, and attaching it would count it as dealt with in this turn): another turn is started for it after this one", async () => {
    const h = makeAgent({ talkSettings: { maxSteps: 2 } })
    h.talk.enqueue(
      reply('', [{ name: 'get_status' }]),
      // While it is thinking about step 2, Steve speaks again
      () => {
        h.agent.handleEvent(chat('Steve', 'Add a chimney too'))
        return reply('', [{ name: 'get_status' }])
      },
      says("The draft is ready, it's called hut2"),
      // A new turn: it saw that sentence and has all its tools
      says('OK, adding a chimney to hut2'),
      reply(''),
    )
    h.agent.handleEvent(chat('Steve', 'Alu design a hut for me'))
    await askedInAll(h, h.talk, 5)
    assert.match(h.talk.lastUserText(2), /\[System\] This turn has reached the 2-step limit per turn\./)
    assert.equal(h.talk.lastUserText(2).includes('Add a chimney too'), false)
    assert.match(h.talk.lastUserText(3), /^\[For you to handle\]\n\[[\d:]+\] Steve says: Add a chimney too\n/)
    assert.equal(h.talk.lastUserText(3).includes('-step limit per turn'), false)
    assert.deepEqual(h.game.said, ["The draft is ready, it's called hut2", 'OK, adding a chimney to hut2'])
    assert.deepEqual(modelCalls(h, 'talk').map(([step, final]) => [step, final]), [[1, false], [2, false], [3, true], [1, false], [2, false]])
  })

  it('Work line (started a task and reached the limit two lookups later): the wrap-up step is still sent the whole tool list, and the tools it calls aren\'t run; what it writes goes to the talk line through the program along with "cut short" and "still waiting for a task"; while it wraps up, the talk line\'s state says that this is the wrap-up step', async () => {
    const h = makeAgent({ settings: { maxSteps: 3 } })
    h.llm.enqueue(
      reply('', [{ name: 'flatten_area', input: { x1: 0, z1: 0, x2: 7, z2: 7, y: 64 } }]),
      reply('', [{ name: 'get_status' }]),
      reply('', [{ name: 'get_status' }]),
      // The wrap-up step: while it is thinking the owner asks "what are you doing"
      async () => {
        h.agent.handleEvent(chat('Steve', 'Alu what are you doing'))
        await h.talk.asked(1)
        return reply("Flatten task t1 is started and I'm waiting for it; the row in the east hasn't been looked at yet.", [{ id: 'c_more', name: 'get_status' }])
      },
    )
    h.agent.handleEvent(told('Flatten this patch of ground'))
    await askedInAll(h, h.talk, 2)

    assert.equal(h.llm.requests.length, 4)
    assert.deepEqual(h.llm.requests[3]!.tools.map((x) => x.name), h.llm.requests[0]!.tools.map((x) => x.name))
    assert.ok(
      h.llm.lastUserText(3).endsWith('[System] This turn has reached the 3-step limit per turn. You get one more step to wrap up; the turn ends after it. No tools can be called in this step (any you call will not run); the text you write goes to the talk line, the same as what you leave at the end of a turn.'),
      h.llm.lastUserText(3),
    )
    // How the work line is doing as the talk line sees it during the wrap-up
    assert.match(h.talk.lastUserText(0), /\nWork line: busy\. Turn \d+ \(.*\); 3 steps thought through, now thinking about step 4 \(it reached the 3-step limit per turn, so this is the wrap-up step: no tools, and the turn ends once it has written\)\.\n/)
    // The tool asked for in the wrap-up step wasn't run
    const turn = h.history.get().turns[0]!
    assertToolPairs(turn.messages)
    assert.deepEqual(toolResultIn(turn.messages, 'c_more'), { isError: true, content: 'Not executed: this was the one closing step given at the step limit, and in it no tools run. The turn ended after that step.' })
    // The program reports to the talk line for it (waking the talk line): that it was cut off, its words from the
    // wrap-up unchanged, and that it is still waiting for the task it started. There is no separate "still working"
    // entry
    const report = "The work line reached the 3-step limit per turn this turn and was cut short. What it wrote in the wrap-up step (with no tools): Flatten task t1 is started and I'm waiting for it; the row in the east hasn't been looked at yet.\nIt is still working (waiting for the task it started to end: t1 (flatten)); when these end it is woken by itself and carries on."
    assert.deepEqual(sentToTalk(h), [report])
    assert.deepEqual(relays(h).map((e) => [e.relay?.type, e.isError]), [['trouble', true]])
    assert.ok(h.talk.lastUserText(1).includes(`Something went wrong with the work line (the program reports this for it): ${report}`), h.talk.lastUserText(1))
    assert.deepEqual(modelCalls(h, 'work'), [[1, false, 'Step 1'], [2, false, 'Step 2'], [3, false, 'Step 3'], [4, true, 'Step 4 (wrap-up)']])
    assert.match(turnEnd(h, 'work'), /^Turn \d+ ended \(4 model calls\): reached the 3-step limit per turn; step 4 was the wrap-up$/)
    assert.deepEqual(h.game.said, [])
  })

  it("Today's model usage reaches its limit along with the step limit: the model isn't called for a wrap-up, and it truthfully says that there was none; the talk line gets what it last wrote in this turn", async () => {
    const h = makeAgent({ settings: { maxSteps: 2, dailyTokenLimit: 10_000 } })
    h.llm.enqueue(reply('', [{ name: 'get_status' }]), () => {
      h.usedTokens.value = 10_000
      return reply('Checked the state twice, all normal', [{ name: 'get_status' }])
    })
    h.agent.handleEvent(told('See how things are with you now'))
    await waitFor('the talk line was told', () => relays(h, 'trouble').length >= 1)
    await h.agent.whenIdle()
    assert.equal(h.llm.requests.length, 2)
    assert.match(turnEnd(h, 'work'), /^Turn \d+ ended \(2 model calls\): reached the 2-step limit per turn; no wrap-up$/)
    assert.deepEqual(sentToTalk(h), ["The work line reached the 2-step limit per turn this turn and was cut short. It was given no wrap-up step (today's model usage reached its limit); the last thing it wrote this turn: Checked the state twice, all normal\nIt has stopped; to have it carry on, pass it a message (tell_work_line)."])
  })
})

describe('multi-call step chaining and abort-on-failure', () => {
  it('awaits short tasks in-turn before dependent world/body calls in the same step, folding the finished outcome into the tool result without duplicate wakeups', async () => {
    const h = makeAgent()
    const chest = { x: 12, y: 64, z: -4 }
    let activeTaskId = ''
    let seq = 1
    h.game.handlers['task.start'] = (p) => {
      const spec = p.task as Record<string, unknown>
      const id = `t${seq++}`
      activeTaskId = id
      setTimeout(() => {
        if (activeTaskId === id && spec.type === 'goto') {
          activeTaskId = ''
          h.agent.handleEvent(taskEnded(id, 'done', { type: 'goto', result: { x: 12, y: 64, z: -3 } }))
        }
      }, 15)
      return { task: { id, type: String(spec.type), state: 'queued', params: spec }, replaced: [] }
    }
    h.game.handlers['screen.open'] = () => {
      if (activeTaskId !== '') throw new Error('screen.open called while goto task was still active')
      return { open: true, screen: 'Chest', slotCount: 27, slots: [{ slot: 0, item: { id: 'minecraft:iron_ingot', meta: 0, count: 8, name: 'Iron Ingot' } }] }
    }
    h.game.handlers['screen.click'] = () => ({ open: true, screen: 'Chest', slotCount: 27, slots: [] })

    h.llm.enqueue(
      reply('', [
        { id: 'c_walk', name: 'go_to', input: { x: 12, y: 64, z: -3 } },
        { id: 'c_open', name: 'open_screen', input: { at: chest } },
        { id: 'c_click', name: 'click_slot', input: { slot: 0, shift: true } },
      ]),
      reply('Took the iron.'),
    )
    await h.settle(told('Go open the chest and take slot 0'))

    assert.equal(h.llm.requests.length, 2, 'completed in one turn without a duplicate wakeup turn')
    const turn = h.history.get().turns[0]!
    assertToolPairs(turn.messages)
    const stepResults = h.llm.requests[1]!.messages
    assert.match(toolResultIn(stepResults, 'c_walk').content, /^Task t1 \(goto\) finished\. Result: \{"x":12,"y":64,"z":-3\}$/)
    assert.equal(toolResultIn(stepResults, 'c_walk').isError, false)
    assert.match(toolResultIn(stepResults, 'c_open').content, /^Screen "Chest" is open/)
    assert.match(toolResultIn(stepResults, 'c_click').content, /^Screen "Chest" is open/)
  })

  it('aborts remaining calls in the step when an awaited task or synchronous body action fails, while letting independent read-only lookups run and allowing non-world tools alongside ongoing tasks', async () => {
    const h = makeAgent()
    const chest = { x: 12, y: 64, z: -4 }

    // 1. Async task fails -> skips craft_item and optimistic report
    let seq = 1
    h.game.handlers['task.start'] = (p) => {
      const spec = p.task as Record<string, unknown>
      const id = `t${seq++}`
      if (spec.type === 'withdraw') {
        setTimeout(() => {
          h.agent.handleEvent(taskEnded(id, 'failed', { type: 'withdraw', error: { code: 'unreachable', message: 'door is locked' } }))
        }, 10)
      }
      return { task: { id, type: String(spec.type), state: 'queued', params: spec }, replaced: [] }
    }
    h.llm.enqueue(
      reply('', [
        { id: 'c_w', name: 'withdraw_items', input: { container: chest, items: [{ id: 'minecraft:stick/0', count: 4 }] } },
        { id: 'c_c', name: 'craft_item', input: { id: 'minecraft:torch/0' } },
        { id: 'c_r', name: 'report', input: { text: 'Torches crafted!' } },
      ]),
      reply('Could not reach the chest.'),
    )
    await h.settle(told('Fetch sticks and craft torches'))
    const firstReq = h.llm.requests[1]!.messages
    assert.equal(h.game.callsOf('task.start').length, 1, 'craft_item was not started after withdraw_items failed')
    assert.deepEqual(toolResultIn(firstReq, 'c_w'), { isError: true, content: 'Task t1 (withdraw) failed: unreachable — door is locked' })
    assert.deepEqual(toolResultIn(firstReq, 'c_c'), { isError: true, content: 'Not executed: skipped because earlier call withdraw_items (t1) failed.' })
    assert.deepEqual(toolResultIn(firstReq, 'c_r'), { isError: true, content: 'Not executed: skipped because earlier call withdraw_items (t1) failed.' })
    assert.equal(relays(h, 'report').length, 0, 'optimistic report was not sent')

    // 2. Synchronous body action fails -> skips subsequent click_slot; independent lookups both run
    h.game.refuse('screen.open', 'block_busy', 'Steve has it open')
    let blockReads = 0
    h.game.handlers['world.block'] = (p) => {
      blockReads++
      if (p.x === 999) throw new Error('unloaded')
      return { x: p.x, y: p.y, z: p.z, id: 'minecraft:stone', meta: 0, name: 'Stone' }
    }
    h.llm.enqueue(
      reply('', [
        { id: 's_open', name: 'open_screen', input: { at: chest, failIfBusy: true } },
        { id: 's_click', name: 'click_slot', input: { slot: 0 } },
      ]),
      reply('', [
        { id: 'q_bad', name: 'inspect_block', input: { x: 999, y: 64, z: 0 } },
        { id: 'q_ok', name: 'inspect_block', input: { x: 1, y: 64, z: 0 } },
      ]),
      reply('', [
        { id: 'f_follow', name: 'follow_player', input: { player: 'Steve' } },
        { id: 'f_rep', name: 'report', input: { text: 'Following Steve now.' } },
      ]),
      reply(''),
    )
    await h.settle(told('Check screen, blocks, and follow'))
    assert.equal(toolResultIn(h.llm.requests[3]!.messages, 's_open').isError, true)
    assert.deepEqual(toolResultIn(h.llm.requests[3]!.messages, 's_click'), { isError: true, content: 'Not executed: skipped because earlier call open_screen failed.' })
    assert.equal(blockReads, 2, 'second read-only lookup still ran after first lookup errored')
    assert.equal(toolResultIn(h.llm.requests[4]!.messages, 'q_ok').isError, false)
    assert.equal(toolResultIn(h.llm.requests[5]!.messages, 'f_rep').isError, false, 'report ran without waiting for follow_player to finish')
    assert.equal(relays(h, 'report').length, 1)
  })

  it('skips dependent follow-up calls when an earlier task exceeds inTurnTaskMs, keeping the running task alive to wake the line when it finishes', async () => {
    const h = makeAgent({ timing: { inTurnTaskMs: 40 } })
    const chest = { x: 12, y: 64, z: -4 }
    h.llm.enqueue(
      reply('', [
        { id: 't_long', name: 'go_to', input: { x: 100, y: 64, z: 100 } },
        { id: 't_open', name: 'open_screen', input: { at: chest } },
      ]),
      reply('Still walking; waiting for arrival.'),
      reply('Arrived now.'),
    )
    await h.settle(told('Walk far and open chest'))
    assert.equal(h.game.callsOf('task.cancel').length, 0, 'long task was not canceled')
    assert.equal(h.game.callsOf('screen.open').length, 0, 'open_screen was not called while task still ran')
    const firstReq = h.llm.requests[1]!.messages
    assert.match(toolResultIn(firstReq, 't_open')?.content ?? '', /Not executed: skipped because earlier task t1 \(goto\) is still running after 1 s/)

    // When t1 eventually finishes, it wakes the work line normally
    await h.settle(taskEnded('t1', 'done', { type: 'goto', result: { x: 100, y: 64, z: 100 } }))
    assert.equal(h.llm.requests.length, 3)
    assert.match(h.llm.lastUserText(2), /Task t1 \(goto\) finished/)
  })

  it('preserves ContextGauge across zero-token steps and uses contextInputTokens when catch-up usage is reconciled', async () => {
    const h = makeAgent()
    h.llm.enqueue(
      {
        message: { role: 'assistant', content: [{ type: 'tool_call', id: 'g1', name: 'get_status', input: {} }] },
        stopReason: 'tool_use',
        usage: { inputTokens: 15_000, outputTokens: 25 },
        model: 'mock',
      },
      {
        // A continuation or unattributed step reporting 0 tokens must not wipe the 15k calibration
        message: { role: 'assistant', content: [{ type: 'text', text: 'Checked.' }] },
        stopReason: 'end',
        usage: { inputTokens: 0, outputTokens: 0 },
        model: 'mock',
      },
    )
    await h.settle(told('Check status'))
    const calibrated = h.agent.contextTokens('work')
    assert.ok(calibrated >= 12_000 && calibrated <= 20_000, `expected ~15k calibrated context, got ${calibrated}`)

    // Reconciled multi-step catch-up tokens (e.g. 90k total across 6 steps, 16k on the final step alone)
    h.llm.enqueue({
      message: { role: 'assistant', content: [{ type: 'text', text: 'Done.' }] },
      stopReason: 'end',
      usage: { inputTokens: 90_000, outputTokens: 80, contextInputTokens: 16_000 },
      model: 'mock',
    })
    await h.settle(told('One more check'))
    const afterCatchUp = h.agent.contextTokens('work')
    assert.ok(afterCatchUp >= 13_000 && afterCatchUp <= 22_000, `expected ~16k single-step calibration, got ${afterCatchUp}`)
  })

  it('folds sameStep parallel tool calls into one work-line step and preserves speculative task chaining across them', async () => {
    const h = makeAgent()
    h.llm.mayContinueStep = true
    const chest = { x: 12, y: 64, z: -4 }
    let openedScreen = false
    h.game.handlers['screen.open'] = () => {
      openedScreen = true
      assert.equal(h.game.callsOf('task.start').length, 1, 'go_to ran before open_screen')
      return { screenId: 1, kind: 'chest', title: 'Chest', slots: [] }
    }
    // Step 1 streams go_to then open_screen via sameStep: true; go_to finishes while open_screen waits on pendingBatch
    h.llm.enqueue(
      reply('Walking over and opening chest.', [{ id: 'ag1', name: 'go_to', input: chest }]),
      async () => {
        setTimeout(() => h.agent.handleEvent(taskEnded('t1', 'done', { type: 'goto', result: chest })), 15)
        return {
          ...reply('', [{ id: 'ag2', name: 'open_screen', input: { at: chest } }]),
          usage: { inputTokens: 0, outputTokens: 0 },
          sameStep: true,
        }
      },
      reply('Chest is open.'),
    )
    await h.settle(told('Open the chest'))
    assert.equal(openedScreen, true, 'open_screen waited for go_to from the earlier sameStep sub-call and ran')

    const saved = h.history.get().turns
    assert.equal(saved.length, 1)
    const turnMsgs = saved[0]!.messages
    // [user(trigger), assistant(go_to + open_screen), user(res1 + res2), assistant('Chest is open.')]
    assert.equal(turnMsgs.length, 4)
    assert.deepEqual(
      turnMsgs[1]!.content.filter((p) => p.type === 'tool_call').map((p) => p.name),
      ['go_to', 'open_screen'],
    )
    assert.equal(turnMsgs[2]!.content.filter((p) => p.type === 'tool_result').length, 2)

    const modelCalls = h.log.recent(0, 200).filter((e) => e.agent === 'work' && e.kind === 'model_call')
    assert.deepEqual(
      modelCalls.map((e) => [e.step, e.call?.toolCalls]),
      [
        [1, 2],
        [2, 0],
      ],
    )
    assert.match(modelCalls[0]!.text, /wants to call 2 tools$/)
  })
})
