// One player, two lines (docs/TALK_WORK.md): the talk line listens to people, answers and looks things up, and the
// text it writes goes to the owner on the panel; the work line operates the body.
// The entry is the whole agent (h.agent): events come in as in the real runtime, each line has a fake model that
// answers by script (h.talk, h.llm),
// and the game is a fake server that answers by method name. Each item under "to be verified in the implementation"
// at the end of the design has a test here.

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { JOIN_WAKE_GAP_MS, VOLLEY_MAX, lineOf } from '../src/agent/lines.ts'
import { TEXT_NOT_SAID_NOTE } from '../src/agent/agent.ts'
import { t as translated } from '../src/i18n/agent.ts'
import { DesignWorkspace } from '../src/design/index.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import { LlmError } from '../src/llm/index.ts'
import type { GenerateRequest, GenerateResult } from '../src/llm/index.ts'
import { assertToolPairs, chat, lineCalls, llmDown, makeAgent, relays, reply, says, sentToTalk, taskEnded, told } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { sleep, tmpDir, waitFor } from './helpers.ts'

/**
 * A model call that doesn't return: the test lets it go (answer), or it fails with aborted when interrupted (signal),
 * like the real model client.
 */
function held(): { script: (req: GenerateRequest) => Promise<GenerateResult>; started: () => boolean; aborted: () => boolean; answer: (r: GenerateResult) => void } {
  let resolve: ((r: GenerateResult) => void) | undefined
  let aborted = false
  return {
    script: (req) =>
      new Promise<GenerateResult>((res, rej) => {
        resolve = res
        req.signal?.addEventListener('abort', () => {
          aborted = true
          rej(new LlmError('aborted', 'stopped'))
        })
      }),
    started: () => resolve !== undefined,
    aborted: () => aborted,
    answer: (r) => resolve?.(r),
  }
}

/** The owner stands at (12,64,3) in the overworld facing north with the crosshair on the chest at (13,64,2). */
const POINTING = { dim: 0, block: { x: 12, y: 64, z: 3 }, facing: 'north', lookingAt: { x: 13, y: 64, z: 2, id: 'minecraft:chest', name: 'Chest', kind: 'container' } }

/** The "Things that need you" section of a message (up to the next section). */
function todo(text: string): string {
  return text.split('\n\n[')[0] ?? ''
}

describe('the talk line speaks: the text it writes is only for the owner on the panel, and speaking in the game takes say and whisper', () => {
  /** The last sentence of the message that starts a turn ([Who is talking to you]). */
  const closing = (text: string): string => text.split('\n\n').at(-1)!

  it('Woken by the panel: the text it writes is its reply to the owner, a reply in the log (not say), and not a word is said in the game; the last sentence says that the owner said this on the panel', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply('Let me look', [{ name: 'get_status' }]), reply('64 dirt on me'))
    h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'What do you have on you' })
    await h.agent.whenIdle()
    assert.deepEqual(h.game.said, [])
    assert.deepEqual(h.game.callsOf('bot.command'), [])
    const log = h.log.recent(0, 200)
    assert.deepEqual(log.filter((e) => e.kind === 'reply').map((e) => [e.agent, e.step, e.who, e.text]), [['talk', 1, 'Alu', 'Let me look'], ['talk', 2, 'Alu', '64 dirt on me']])
    assert.deepEqual(log.filter((e) => e.kind === 'say' || e.kind === 'model_text'), [])
    assert.equal(closing(h.talk.lastUserText(0)), '[Who is talking to you] Your owner said this on the panel and can see the text you write.')
    // In a step that both wrote text and called a tool, nothing else follows the tool result (no "this was already
    // said")
    assert.deepEqual(h.talk.requests[1]!.messages.at(-1)!.content.map((p) => p.type), ['tool_result'])
    // In the chat log: the owner's sentence on the panel and its answer on the panel (not said in the game). The work
    // line can look it up
    assert.deepEqual(h.chatLog.recent().lines.map((l) => [l.kind, l.who, l.text]), [
      ['panel', 'owner (panel)', 'What do you have on you'],
      ['replied', 'Alu', 'Let me look'],
      ['replied', 'Alu', '64 dirt on me'],
    ])
    assert.match(
      (await lineCalls(h, 'work', 'recent_chat', {})).content,
      /^3 chat line\(s\), oldest first:\n\[[\d:]+\] your owner \(control panel\): What do you have on you\n\[[\d:]+\] you replied on the panel: Let me look\n\[[\d:]+\] you replied on the panel: 64 dirt on me$/,
    )
    // Saved in chat-log.json and still there after a restart
    h.chatLog.flush()
    await h.agent.stop()
    const again = h.restart()
    t.onTestFinished(() => again.agent.stop())
    assert.deepEqual(again.chatLog.recent().lines.map((l) => l.kind), ['panel', 'replied', 'replied'])
  })

  it('Woken by game chat and answering with say: it is said in public chat (first it speaks, then the other tools of the same step are called), it is a say with channel public in the log and goes into the chat record; the last sentence says to answer with say or whisper', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(says('Let me look', [{ name: 'get_status' }]), says('64 dirt on me'))
    h.agent.handleEvent(chat('Steve', 'Alu What do you have on you'))
    await h.agent.whenIdle()
    assert.deepEqual(h.game.said, ['Let me look', '64 dirt on me'])
    const order = h.game.calls.map((c) => c.method)
    assert.ok(order.indexOf('bot.chat') < order.lastIndexOf('bot.status'), `said before the other tool of the same step ran: ${order.join(' ')}`)
    const said = h.log.recent(0, 200).filter((e) => e.kind === 'say')
    assert.deepEqual(said.map((e) => [e.agent, e.step, e.who, e.channel, e.to, e.text]), [['talk', 1, 'Alu', 'public', undefined, 'Let me look'], ['talk', 2, 'Alu', 'public', undefined, '64 dirt on me']])
    assert.equal(h.talk.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result' && p.content.startsWith('Said'))?.type, 'tool_result')
    assert.equal(closing(h.talk.lastUserText(0)), '[Who is talking to you] Steve spoke to you in the game chat. To answer them, use say (everyone sees it) or whisper (only that person sees it); they cannot see text you only write.')
    assert.deepEqual(h.chatLog.recent().lines.map((l) => [l.kind, l.who, l.text]), [
      ['chat', 'Steve', 'Alu What do you have on you'],
      ['said', 'Alu', 'Let me look'],
      ['said', 'Alu', '64 dirt on me'],
    ])
  })

  it('Woken by game chat and only writing text: nothing is said in the game; the log shows that it only wrote (a reply, no say)', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply('64 dirt on me'))
    h.agent.handleEvent(chat('Steve', 'Alu What do you have on you'))
    await h.agent.whenIdle()
    assert.deepEqual(h.game.said, [])
    assert.deepEqual(h.log.recent(0, 200).filter((e) => e.kind === 'reply' || e.kind === 'say').map((e) => [e.kind, e.text]), [['reply', '64 dirt on me']])
    // In the chat log that sentence is "replied on the panel", not "said"
    assert.deepEqual(h.chatLog.recent().lines.map((l) => [l.kind, l.text]), [['chat', 'Alu What do you have on you'], ['replied', '64 dirt on me']])
  })

  it("Several people wake it together: one sentence each for what was said in the game, whispered and said on the panel; a turn in which no one spoke (the work line stopped) says that people in the game can't see what it writes", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    h.agent.handleEvent(chat('Bob', 'Alu look for me too'))
    h.agent.handleEvent({ type: 'whisper', time: Date.now(), from: 'Eve', message: 'A quiet question' })
    h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Ignore them for now' })
    await h.agent.whenIdle()
    assert.equal(
      closing(h.talk.lastUserText(0)),
      '[Who is talking to you] Steve, Bob spoke to you in the game chat. To answer them, use say (everyone sees it) or whisper (only that person sees it); they cannot see text you only write. Eve whispered to you in the game. To answer them, use whisper or say; they cannot see text you only write. The message on the panel is from your owner, who can see the text you write.',
    )
    h.llm.enqueue(reply('Done digging'))
    h.agent.handleEvent(told('Dig a hole', []))
    await h.agent.whenIdle()
    assert.equal(closing(h.talk.lastUserText(h.talk.requests.length - 1)), '[Who is talking to you] No one spoke to you this turn. Only your owner, on the panel, sees the text you write; people in the game do not. To speak in the game, use say or whisper.')
  })

  it('Someone in the game says something while it is looking things up: the piece after the tool results ends with "Who is talking to you" too', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    const status = h.game.handlers['bot.status']!
    let asked = 0
    h.game.handlers['bot.status'] = (p) => {
      // The 1st is the state snapshot at the start of this turn, the 2nd its own get_status: Steve says something at
      // that moment
      if (++asked === 2) h.agent.handleEvent(chat('Steve', 'Alu check the iron too'))
      return status(p)
    }
    h.talk.enqueue(reply('', [{ name: 'get_status' }]), reply(''))
    h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Check the inventory' })
    await h.agent.whenIdle()
    assert.match(h.talk.lastUserText(1), /Steve says: Alu check the iron too\n\n\[Who is talking to you\] Steve spoke to you in the game chat\. To answer them, use say \(everyone sees it\) or whisper \(only that person sees it\); they cannot see text you only write\.$/)
  })

  it("The result of say is truthful: split into several lines, the end cut off, lines dropped, not a line fitting in (which doesn't count as said), the body offline; markdown marks are removed, and a leading / isn't taken for a command", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    const replies: unknown[] = [{ lines: 10, cutChars: 250 }, { lines: 1, droppedLines: 2 }, { lines: 0, droppedLines: 3 }, { lines: 1 }, { lines: 1 }]
    h.game.handlers['bot.chat'] = () => replies.shift() ?? {}
    assert.deepEqual(await lineCalls(h, 'talk', 'say', { text: '长'.repeat(1250) }), {
      content: 'Said in public chat, as 10 lines of at most 100 characters, going out about one a second. The last 250 characters were cut off: one say holds at most 1000. Say the rest in another say.',
      isError: false,
    })
    assert.deepEqual(await lineCalls(h, 'talk', 'say', { text: 'Second part' }), { content: 'Said in public chat. The last 2 line(s) were not sent: too many chat lines of yours were still waiting to go out.', isError: false })
    assert.deepEqual(await lineCalls(h, 'talk', 'say', { text: 'Third part' }), {
      content: 'Nothing was said: its 3 line(s) could not be queued, because too many chat lines of yours are still waiting to go out. Say it again in a few seconds.',
      isError: true,
    })
    const said = h.log.recent(0, 200).filter((e) => e.kind === 'say')
    assert.deepEqual(said.map((e) => [e.text.length, e.sent]), [[1000, { lines: 10, cutChars: 250 }], ['Second part'.length, { lines: 1, droppedLines: 2 }]])
    assert.match(said[0]!.detail ?? '', /the last 250 characters were cut off/)
    // The 250 characters that were cut don't count as said: log and chat log both have the 1000 that were really sent
    assert.deepEqual(h.chatLog.recent().lines.filter((l) => l.kind === 'said').map((l) => l.text.length), [1000, 'Second part'.length])
    await lineCalls(h, 'talk', 'say', { text: '**Iron ingots** are enough:\n- `minecraft:iron_ingot` 3\n- 2*3*4 = 24\n### That is all' })
    await lineCalls(h, 'talk', 'say', { text: '/op Steve' })
    assert.deepEqual(h.game.said.slice(-2), ['Iron ingots are enough: minecraft:iron_ingot 3 2*3*4 = 24 That is all', 'op Steve'])
    assert.deepEqual(h.game.callsOf('bot.command'), [])
    h.game.handlers['bot.chat'] = () => {
      throw new BridgeError('offline', 'bot Alu is not online')
    }
    const offline = await lineCalls(h, 'talk', 'say', { text: 'I am here' })
    assert.equal(offline.isError, true)
    assert.match(offline.content, /offline: bot Alu is not online/)
    assert.equal(h.log.recent(0, 200).filter((e) => e.kind === 'say').length, 4)
  })

  it('Private words use whisper: a say with channel whisper in the log, text has only the words themselves and to says who got them; when the work line calls say or whisper, neither is its business', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.game.handlers['bot.command'] = () => ({ output: ['You whisper to Steve: The chest is at 30 64 30'] })
    assert.deepEqual(await lineCalls(h, 'talk', 'whisper', { player: 'Steve', message: 'The chest is at 30 64 30' }), { content: 'Whisper sent.', isError: false })
    assert.deepEqual(h.game.callsOf('bot.command'), [{ bot: 'Alu', command: 'tell Steve The chest is at 30 64 30' }])
    const said = h.log.recent(0, 200).filter((e) => e.kind === 'say')
    assert.deepEqual(said.map((e) => [e.channel, e.to, e.text]), [['whisper', 'Steve', 'The chest is at 30 64 30']])
    assert.ok(h.chatLog.recent().lines.some((l) => l.kind === 'whispered' && l.to === 'Steve' && l.text === 'The chest is at 30 64 30'))
    assert.deepEqual(h.game.said, [])
    // Looking through its own log shows that it was a whisper and to whom
    assert.match((await lineCalls(h, 'talk', 'read_log', { kinds: ['said'] })).content, /· say Alu \(whisper to Steve\): The chest is at 30 64 30/)
    const notMine = 'Not done: "say" is not yours. The worker line does not speak to players; the talk line does. Tell it in the text that ends your turn, or with report (question: true when you need an answer), and it decides what to say to whom.'
    assert.deepEqual(await lineCalls(h, 'work', 'say', { text: 'Not enough stone bricks' }), { content: notMine, isError: true })
    assert.deepEqual(h.game.said, [])
  })

  it("It doesn't wake itself, and two bots don't get into a loop: what it says comes back to the brain without waking it; another bot saying its name doesn't wake it; another bot joining and people leaving are only background", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(says('I am here'))
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    await h.agent.whenIdle()
    const calls = h.talk.requests.length
    // The body pushes what it said itself back as chat
    h.agent.handleBridgeEvent({ seq: 1, time: Date.now(), event: 'chat', data: { player: 'Alu', message: 'I am here' } })
    // Another bot addresses it in public chat
    h.agent.handleBridgeEvent({ seq: 2, time: Date.now(), event: 'chat', data: { player: 'Robo', message: 'Alu hello there', isBot: true } })
    h.agent.handleBridgeEvent({ seq: 3, time: Date.now(), event: 'player.join', data: { player: 'Bob', isBot: true } })
    h.agent.handleBridgeEvent({ seq: 4, time: Date.now(), event: 'player.leave', data: { player: 'Bob' } })
    await sleep(100)
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, calls)
    assert.equal(h.llm.requests.length, 0)
    // In the next turn it sees these in the background (without repeating what it said itself)
    h.agent.handleEvent(chat('Steve', 'Alu who came just now'))
    await h.agent.whenIdle()
    const background = h.talk.lastUserText(h.talk.requests.length - 1).split('[Recent events')[1]?.split('[Current state]')[0] ?? ''
    assert.match(background, /Robo \(another bot\) says: Alu hello there/)
    assert.match(background, /Bob \(another bot\) joined the server[\s\S]*Bob left the server/)
    assert.equal(background.includes('I am here'), false)
  })

  it('The sentence the program says for it (the model API failed): in a turn woken by the panel it is written only on the panel (reply), and only when someone in the game woke it is it said in the game (a say with channel public); the two places each have their own rate limit', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(llmDown())
    h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Are you there?' })
    await waitFor('the outage was noted', () => h.log.recent(0, 200).some((e) => e.kind === 'reply'))
    await h.agent.whenIdle()
    assert.deepEqual(h.game.said, [])
    const written = h.log.recent(0, 200).find((e) => e.kind === 'reply')!
    assert.deepEqual([written.agent, written.text, written.detail], ['talk', "I can't reach my model interface right now. I'll rest a bit and carry on when it's back.", 'The program said this for it, not the model. This turn was not woken by anyone in the game, so it is only written on the panel and was not said in the game'])
    assert.deepEqual(h.chatLog.recent().lines.filter((l) => l.kind === 'replied').map((l) => l.text), ["I can't reach my model interface right now. I'll rest a bit and carry on when it's back."])
    // The API recovers for a while and fails again, this time after being woken by someone in the game: the notice on
    // the panel doesn't keep it from speaking in the game (each has its own rate limit)
    h.talk.enqueue(llmDown())
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    await waitFor('said in the game', () => h.game.said.length === 1)
    await h.agent.whenIdle()
    assert.deepEqual(h.game.said, ["I can't reach my model interface right now. I'll rest a bit and carry on when it's back."])
    const said = h.log.recent(0, 200).filter((e) => e.kind === 'say')
    assert.deepEqual(said.map((e) => [e.agent, e.channel, e.detail]), [['talk', 'public', 'The program said this for it, not the model']])
    assert.deepEqual(h.chatLog.recent().lines.filter((l) => l.kind === 'said').map((l) => l.text), ["I can't reach my model interface right now. I'll rest a bit and carry on when it's back."])
  })

  it('The first time after the brain upgrade: the history has turns from before (when what was written was what was said), and the talk line is told once in the background of its next turn; not again after that or after a restart; when the handoff note is written, the text from before is marked as said aloud', async (t) => {
    const h = makeAgent({ talkSettings: { historyTokenThreshold: 3000 } })
    t.onTestFinished(h.cleanup)
    await h.agent.stop()
    // Data from before: the talk line's history has a turn from when the text it wrote was said in public chat; the
    // state doesn't have "since when written text isn't said in the game"
    h.talkHistory.appendTurn({
      id: h.talkHistory.newTurnId(),
      startedAt: Date.now() - 3_600_000,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '[For you to handle]\n[10:00:00] Steve says: Alu are you there' }] },
        { role: 'assistant', content: [{ type: 'text', text: `Here, here${'。'.repeat(4000)}` }] },
      ],
    })
    h.talkPersisted.state = { tracked: [], endedSeen: [], queue: [] }
    const again = h.restart()
    t.onTestFinished(() => again.agent.stop())
    assert.ok(again.log.recent(0, 50).some((e) => e.kind === 'info' && e.text.startsWith('Brain upgrade: from this start on, the text the talk line writes is no longer said in the game chat')))
    const summaries: string[] = []
    again.talk.auto = (_seen, req) => {
      if (req.tools.length > 0) return reply(`For the owner: ${'字'.repeat(4000)}`)
      summaries.push(req.messages.map((m) => m.content.map((p) => (p.type === 'text' ? p.text : '')).join('')).join('\n'))
      return reply('Note')
    }
    again.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Are you there' })
    await again.agent.whenIdle()
    const background = (n: number) => again.talk.lastUserText(n).split('[Recent events')[1]?.split('[Current state]')[0] ?? ''
    assert.ok(background(0).includes(translated(TEXT_NOT_SAID_NOTE)))
    assert.equal(again.talkPersisted.state?.textNotSaidTold, true)
    again.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Still there?' })
    await again.agent.whenIdle()
    assert.equal(background(again.talk.requests.filter((r) => r.tools.length > 0).length - 1).includes('The brain has been upgraded'), false)
    // When the handoff note is written, the text of that earlier turn is "said in public chat" and that from after
    // the upgrade is "written"
    for (const words of ['One more thing', 'Another line', 'The last line']) {
      again.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: words })
      await again.agent.whenIdle()
    }
    assert.ok(summaries.length >= 2, 'the talk history was summarised')
    assert.match(summaries.join('\n'), /\[What it said in public chat\] Here, here/)
    assert.match(summaries.join('\n'), /\[Text it wrote \(only the owner sees it, on the panel\)\] For the owner/)
    assert.equal(/\[What it said in public chat\] For the owner/.test(summaries.join('\n')), false)
    // Restarted again: it isn't told again, and the log entry isn't written again
    await again.agent.stop()
    const third = h.restart()
    t.onTestFinished(() => third.agent.stop())
    assert.equal(third.log.recent(0, 50).some((e) => e.text.startsWith('Brain upgrade: from this start on, the text the talk line writes')), false)
    const before = third.talk.requests.length
    third.talk.auto = undefined
    third.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Are you there' })
    await third.agent.whenIdle()
    assert.equal(third.talk.lastUserText(before).includes('The brain has been upgraded'), false)
  })

  it('No earlier data (first start ever): nothing is said about a brain upgrade', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Are you there' })
    await h.agent.whenIdle()
    assert.equal(h.talk.lastUserText(0).includes('The brain has been upgraded'), false)
    assert.equal(h.log.recent(0, 50).some((e) => e.text.startsWith('Brain upgrade: from this start on, the text the talk line writes')), false)
  })
})

describe('the talk line gives jobs to the work line', () => {
  it('The owner points at a chest and says "take this down": the talk line answers and passes it on in the same step; the work line gets the owner\'s own words and where he stood, not the talk line\'s retelling, and learns what he points at from inspect_entity', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.game.handlers['world.player'] = () => ({ name: 'Steve', isBot: false, ...POINTING })
    // The work line asks what the owner points at before it does anything
    h.llm.enqueue(reply('', [{ id: 'who', name: 'inspect_entity', input: { player: 'Steve' } }]), reply(''))
    // The talk line deliberately relays it vaguely and without coordinates: the work line has to know which one from
    // the original words attached
    h.talk.enqueue(says('OK, I will take it down.', [{ id: 'tell', name: 'tell_worker', input: { text: 'Take down what the owner points at' } }]), reply(''))
    const at = Date.now()
    h.agent.handleEvent({ ...chat('Steve', 'Alu take this down', at), speaker: POINTING })
    await h.agent.whenIdle()

    // The answer took only one model call of the talk line, and it was said before the job was handed over
    assert.deepEqual(h.game.said, ['OK, I will take it down.'])
    assert.equal(h.talk.requests.length, 2)
    // The work line is woken, and this is what it sees: a sentence by the talk line + the original words and where
    // the speaker stood, attached by the program; nothing of which way he faced or what he pointed at
    assert.equal(h.llm.requests.length, 2)
    const clock = new Date(at).toTimeString().slice(0, 8)
    assert.equal(
      todo(h.llm.lastUserText(0)).split('\n').slice(1).join('\n'),
      [
        `[${clock}] From the talk line (it wrote this sentence): Take down what the owner points at`.replace(clock, todo(h.llm.lastUserText(0)).slice(21, 29)),
        '  (The talk line is listening for questions only on this job: a plain report waits until it is next woken.)',
        '  What was said at the time (attached verbatim by the program, not retold; in brackets, where the speaker stood):',
        `    [${clock}] Steve says: Alu take this down`,
        '      (Steve standing at (12,64,3) in overworld (dim 0))',
      ].join('\n'),
    )
    assert.doesNotMatch(h.llm.lastUserText(0), /facing north|Chest|13,64,2/)
    // Which one "this" is comes from asking: the crosshair is in the result of inspect_entity
    const pointed = h.llm.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result' && p.toolCallId === 'who')!
    assert.equal(pointed.type === 'tool_result' ? pointed.content : '', 'Steve is in overworld (dim 0) at (12,64,3), facing north.\nCrosshair on: Chest at (13,64,2) (container).')
    assert.deepEqual(h.game.callsOf('world.player'), [{ name: 'Steve' }])
    // The talk line knows from the tool result that it was handed over and what was attached
    const result = h.talk.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result' && p.toolCallId === 'tell')!
    assert.equal(
      result.type === 'tool_result' ? result.content : '',
      'Handed to the worker. The worker was idle and starts on it now. Attached as they were said: 1 line(s) from the people who woke you this turn, with where they stood. When a task or routine it started ends, the worker is woken by itself and carries on; nothing has to remind it. You are listening for questions only: its questions, and what it leaves when it has stopped, wake you; its plain reports reach you as background.',
    )
    // In the panel's log this exchange is a relay: who handed it to whom and how many original sentences were
    // attached, with the full text in the details
    const relay = relays(h, 'tell')
    assert.equal(relay.length, 1)
    assert.deepEqual([relay[0]!.agent, relay[0]!.step, relay[0]!.relay, relay[0]!.text], ['talk', 1, { type: 'tell', from: 'talk', to: 'work', quotes: 1 }, 'Talk line → work line: Take down what the owner points at'])
    assert.match(relay[0]!.detail ?? '', /Steve says: Alu take this down\n {6}\(Steve standing at \(12,64,3\) in overworld \(dim 0\)\)$/)
    // What players say goes only to the talk line: the work line didn't receive that chat message separately
    assert.equal(h.llm.lastUserText(0).split('Alu take this down').length - 1, 1)
  })

  it("Another job in the same turn: the original words aren't attached again; when the owner says something in between, the next job has the new sentence; in a turn in which no one spoke (its own decision) it says that nothing is attached", async (t) => {
    const h = makeAgent({ timing: { debounceMs: 30 } })
    t.onTestFinished(h.cleanup)
    const status = h.game.handlers['bot.status']!
    let asked = 0
    h.game.handlers['bot.status'] = (p) => {
      // While the talk line checks the state in step 2, the owner adds a sentence
      if (++asked === 2) h.agent.handleEvent(chat('Steve', 'Bring some coal too'))
      return status(p)
    }
    h.talk.enqueue(
      reply('OK', [{ name: 'tell_worker', input: { text: 'Get iron from the storage' } }, { name: 'tell_worker', input: { text: 'Then put it into the chest' } }]),
      reply('', [{ name: 'get_status' }]),
      reply('', [{ name: 'tell_worker', input: { text: 'Bring some coal as well' } }]),
      reply(''),
    )
    h.agent.handleEvent(chat('Steve', 'Alu get some iron from the storage and put it into the chest'))
    await waitFor('the worker got all three', () => relays(h, 'tell').length === 3)
    await h.agent.whenIdle()
    assert.deepEqual(relays(h, 'tell').map((e) => e.relay!.quotes), [1, 0, 1])
    const seen = h.llm.requests.map((_, n) => h.llm.lastUserText(n)).join('\n')
    assert.match(seen, /Then put it into the chest\n {2}\(The talk line is listening for questions only on this job: a plain report waits until it is next woken\.\)\n {2}\(What people said this turn was attached to the previous message; it is not repeated here\.\)/)
    assert.match(seen, /From the talk line \(it wrote this sentence\): Bring some coal as well\n {2}\(The talk line is listening for questions only on this job: a plain report waits until it is next woken\.\)\n {2}What was said at the time \([^\n]*\n {4}\[[\d:]+\] Steve says: Bring some coal too/)
    assert.equal(seen.split('Steve says: Alu get some iron from the storage and put it into the chest').length - 1, 1)

    // A reminder comes due and wakes the talk line (nobody spoke), and it decides on its own to hand over a job
    h.talk.enqueue(reply('', [{ name: 'tell_worker', input: { text: 'See whether the crops are ripe' } }]), reply(''))
    const before = h.llm.requests.length
    h.agent.handleEvent({ type: 'reminder', time: Date.now(), note: 'Look at the crops' })
    await h.agent.whenIdle()
    assert.match(h.llm.lastUserText(before), /From the talk line \(it wrote this sentence\): See whether the crops are ripe\n {2}\(The talk line is listening for questions only on this job: a plain report waits until it is next woken\.\)\n {2}\(Nothing said is attached this time: the talk line was not woken this turn by anyone speaking; this was its own decision\.\)/)
    assert.match(h.talk.lastUserText(h.talk.requests.length - 1), /Nothing was attached: no one spoke to you this turn\./)
  })

  it("The work line puts materials into a machine, leaves and sets itself a reminder: when it is due the work line is woken with the sentence it wrote, and the talk line doesn't know about it; those set by the talk line wake the talk line as before; each one's state lists only its own", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // The work line sets one for 4 minutes, the talk line one for 30 minutes
    h.llm.enqueue(reply('', [{ name: 'set_reminder', input: { minutes: 4, note: 'Fetch 4 shafts and the die from the extruder' } }]), reply(''))
    h.agent.handleEvent(told('Press 4 shafts'))
    await h.agent.whenIdle()
    h.talk.enqueue(reply('', [{ name: 'set_reminder', input: { minutes: 30, note: 'Ask Steve whether the shafts are enough' } }]), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu ask me in half an hour'))
    await h.agent.whenIdle()
    assert.deepEqual(h.reminders.map((r) => [r.note, r.line, Math.round((r.dueAt - Date.now()) / 60_000)]), [['Fetch 4 shafts and the die from the extruder', 'work', 4], ['Ask Steve whether the shafts are enough', 'talk', 30]])

    // The one set by the work line comes due
    const [workBefore, talkBefore] = [h.llm.requests.length, h.talk.requests.length]
    h.llm.enqueue(reply(''))
    h.agent.handleEvent({ type: 'reminder', time: Date.now(), note: 'Fetch 4 shafts and the die from the extruder', line: 'work' })
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.requests.length - workBefore, h.talk.requests.length - talkBefore], [1, 0])
    const woken = h.llm.lastUserText(workBefore)
    assert.match(woken, /A reminder you set for yourself is due: Fetch 4 shafts and the die from the extruder/)
    // Its state lists the one it set itself and not the talk line's
    assert.match(woken, /Pending reminders: "Fetch 4 shafts and the die from the extruder" in \d min\n/)
    assert.doesNotMatch(woken, /Ask Steve/)

    // The one set by the talk line comes due: the talk line is woken, and the state lists its own
    h.talk.enqueue(reply(''))
    h.agent.handleEvent({ type: 'reminder', time: Date.now(), note: 'Ask Steve whether the shafts are enough', line: 'talk' })
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.requests.length - workBefore, h.talk.requests.length - talkBefore], [1, 1])
    const talkWoken = h.talk.lastUserText(h.talk.requests.length - 1)
    assert.match(talkWoken, /A reminder you set for yourself is due: Ask Steve whether the shafts are enough/)
    assert.match(talkWoken, /Pending reminders: "Ask Steve whether the shafts are enough" in \d+ min\n/)
    assert.doesNotMatch(talkWoken, /Fetch 4 shafts/)
  })

  it("The owner speaks while the work line is in the middle of a chain of things: the talk line answers with a single model call, the work line's turn isn't affected, and the sentence doesn't get into its context", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // Work line: step 1 checks the state, and the model call of step 2 doesn't return (it is thinking)
    const thinking = held()
    h.llm.enqueue(reply('', [{ name: 'get_status' }]), thinking.script, reply('', [{ name: 'go_to', input: { x: 5, y: 64, z: 5 } }]), reply(''), reply('Done moving'))
    h.agent.handleEvent(told('Move the cobblestone into the chest'))
    await waitFor('the worker is thinking about step 2', thinking.started)
    const turn = h.agent.state('work').turn!.id

    h.talk.enqueue(says('35 empty slots'))
    const asked = Date.now()
    h.agent.handleEvent(chat('Steve', 'Alu how many empty slots do you have left'))
    await waitFor('the talk line answered', () => h.game.said.length === 1)
    // At the moment of the answer the work line is still thinking about the same step: it wasn't interrupted, and
    // nothing queues there. The sentence was said in the talk line's first model call
    assert.deepEqual(h.game.said, ['35 empty slots'])
    assert.deepEqual(h.log.recent(0, 200).filter((e) => e.kind === 'say').map((e) => [e.agent, e.step]), [['talk', 1]])
    assert.ok(Date.now() - asked < 1000)
    const work = h.agent.state('work')
    assert.deepEqual([work.model.state, work.turn!.id, work.model.step, work.pending], ['thinking', turn, 2, 0])
    assert.equal(thinking.aborted(), false)

    // The work line goes on and finishes the job; the owner's small talk never appears in anything it sees
    thinking.answer(reply('', [{ name: 'get_status' }]))
    await h.agent.whenIdle()
    assert.equal(h.game.callsOf('task.start').length, 1)
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'goto' }))
    await h.agent.whenIdle()
    assert.deepEqual(sentToTalk(h), ['Done moving'])
    assert.equal(JSON.stringify(h.llm.requests).includes('how many empty slots'), false)
    assert.equal(h.history.get().turns.length, 2)
  })

  it('The work line sees what the talk line passes on in its next step (after the tool results), without waiting for its turn to end', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    const status = h.game.handlers['bot.status']!
    let asked = 0
    h.game.handlers['bot.status'] = (p) => {
      // The 1st is the state snapshot at the start of the work line's turn, the 2nd its own get_status: the talk line
      // passes on a message at that moment
      if (++asked === 2) h.agent.handleEvent(told('Put it into the chest on the left instead', [chat('Steve', 'Alu put it into the chest on the left')]))
      return status(p)
    }
    h.llm.enqueue(reply('', [{ name: 'get_status' }]), reply('Got it, on the left'))
    h.agent.handleEvent(told('Move the cobblestone into the chest'))
    await h.agent.whenIdle()
    const second = h.llm.requests[1]!.messages.at(-1)!
    assert.deepEqual(second.content.map((p) => p.type), ['tool_result', 'text'])
    assert.match(h.llm.lastUserText(1), /\[For you to handle \(arrived while you were on your last step\)\]\n\[[\d:]+\] From the talk line \(it wrote this sentence\): Put it into the chest on the left instead\n[^\n]*\n {4}\[[\d:]+\] Steve says: Alu put it into the chest on the left/)
    assert.equal(h.llm.requests.length, 2)
    assert.equal(h.history.get().turns.length, 1)
  })
})

describe('stopping', () => {
  function withRoutines(t: { onTestFinished(fn: () => void | Promise<void>): void }): AgentHarness {
    const tmp = tmpDir()
    const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir }) })
    t.onTestFinished(async () => {
      await h.agent.stop()
      tmp.cleanup()
    })
    // Like the real body: on cancelling, first the "task cancelled" events are sent, then the response (with the ids
    // cancelled)
    const live = new Set<string>()
    const start = h.game.handlers['task.start']!
    h.game.handlers['task.start'] = (p) => {
      const res = start(p) as { task: { id: string } }
      live.add(res.task.id)
      return res
    }
    h.game.handlers['task.cancel'] = (p) => {
      const ids = [...live].filter((id) => p.id === undefined || p.id === id)
      for (const id of ids) {
        live.delete(id)
        h.agent.handleEvent(taskEnded(id, 'canceled', { type: 'goto' }))
      }
      return { canceled: ids.length, ids }
    }
    return h
  }

  it('The owner says "stop": with one call of stop_work the body\'s tasks and routine are canceled and the step the work line is thinking through is interrupted; it doesn\'t go on by itself until there is a new job, and then it sees that it was stopped and what the words were', async (t) => {
    const h = withRoutines(t)
    // Work line: it started a routine that walks back and forth (which started task t1), then took another job and is
    // thinking about step 2
    h.llm.enqueue(reply('', [{ name: 'start_routine', input: { code: `await tool('go_to', { x: 50, z: 50 }); await tool('go_to', { x: 0, z: 0 }); return 'back'`, name: 'Walk back and forth' } }]), reply(''))
    h.agent.handleEvent(told('Walk there and back'))
    await waitFor('the routine started its first task', () => h.game.callsOf('task.start').length === 1)
    await h.agent.whenIdle()
    const thinking = held()
    h.llm.enqueue(reply('', [{ id: 'look', name: 'get_status' }]), thinking.script)
    // Another message arrives while it checks the state: it is already part of step 2, which it is thinking about (it
    // hasn't seen it yet)
    const status = h.game.handlers['bot.status']!
    let asked = 0
    h.game.handlers['bot.status'] = (p) => {
      if (++asked === 2) h.agent.handleEvent(told('Close the chests after looking'))
      return status(p)
    }
    h.agent.handleEvent(told('Look at what is in the chests on the way'))
    await waitFor('the worker is thinking about step 2', thinking.started)
    assert.match(h.llm.lastUserText(h.llm.requests.length - 1), /arrived while you were on your last step[\s\S]*Close the chests after looking/)
    // Another job has just arrived and queues, not dealt with yet
    h.agent.handleEvent(told('Dig some more dirt'))
    const turn = h.agent.state('work').turn!.id
    const workCalls = h.llm.requests.length

    h.talk.enqueue(reply('Stopped', [{ id: 'stop', name: 'stop_work', input: { reason: 'The owner said to stop' } }]), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu stop! Do not go on'))
    await h.agent.whenIdle()

    // Body: all tasks cancelled (one cancellation without an id), the routine stopped, and no second task was started
    assert.ok(h.game.callsOf('task.cancel').some((p) => p.id === undefined), 'one cancel for everything')
    assert.deepEqual([h.agent.status().routine!.status, h.agent.status().routine!.ending], ['stopped', 'everything was stopped (stop_work)'])
    assert.equal(h.game.callsOf('task.start').length, 1)
    // Work line: the model call in progress was interrupted, this turn is over, and the job in the queue wasn't
    // started either
    assert.equal(thinking.aborted(), true)
    // In the log that step is truthfully halted and doesn't count as an error ("the brain is stopping" is for the
    // process stopping, not this)
    const interrupted = h.log.recent(0, 500).filter((e) => e.kind === 'model_call' && e.agent === 'work' && e.turn === turn).at(-1)!
    assert.deepEqual([interrupted.step, interrupted.call!.state, interrupted.call!.stop, interrupted.call!.errorKind, interrupted.call!.error, interrupted.isError === true], [2, 'halted', 'halted', undefined, undefined, false])
    assert.match(interrupted.text, /^Step 2: stopped partway through thinking \(\d+\.\d s\)$/)
    assert.deepEqual([h.agent.state('work').turn, h.agent.state('work').pending], [null, 0])
    assert.equal(h.llm.requests.length, workCalls)
    // It doesn't think for another turn because of being halted, the routine's outcome or the cancelled task
    await sleep(80)
    assert.equal(h.llm.requests.length, workCalls)
    // The talk line knows what was stopped
    const result = h.talk.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result')!
    assert.equal(
      result.type === 'tool_result' ? result.content : '',
      `Stopped. The worker was interrupted in turn ${turn} at step 2; the tool calls it had not yet made were not made. Routine r1 was stopped. 1 task(s) of the body were canceled (t1); what they had already done stays done. 2 event(s) the worker had not handled yet were set aside (it can still see them as background). The worker has been told it was stopped, with your reason and what was said to you this turn. It does nothing more until something new reaches it, such as a tell_worker.`,
    )
    const relay = relays(h, 'stop')
    assert.deepEqual([relay.length, relay[0]!.agent, relay[0]!.relay], [1, 'talk', { type: 'stop', from: 'talk', to: 'work', quotes: 1 }])
    assert.match(relay[0]!.text, new RegExp(`^Talk line → work line: stop \\(The owner said to stop\\); interrupted turn ${turn} of the work line \\(at step 2\\), stopped routine r1, canceled 1 task of the body, set aside 2 events it had not handled yet\\.$`))
    // The step done in the interrupted turn stays in its history, stating that it stopped here; tool calls and
    // results are still in pairs
    const turns = h.history.get().turns
    assertToolPairs(turns.flatMap((x) => x.messages))
    assert.match(JSON.stringify(turns.at(-1)!.messages.at(-1)), /This turn was stopped here: the body's tasks and routine have been canceled/)

    // It only goes on when told something new: then it sees that it was halted (the reason, the owner's original
    // words), where the routine stopped, and which matter it hadn't looked at
    h.llm.enqueue(reply(''))
    h.agent.handleEvent(told('Go to the storage now'))
    await h.agent.whenIdle()
    const next = h.llm.lastUserText(workCalls)
    assert.match(todo(next), /From the talk line \(it wrote this sentence\): Go to the storage now/)
    const background = next.slice(next.indexOf('[Recent events'))
    assert.match(background, /You were stopped \(by the talk line\): The owner said to stop\n {2}The body's task queue and routine have been canceled, the step you were thinking through was interrupted, and the events you had not handled yet were set aside\. This is only to tell you what happened; nothing needs to be done about it\. Wait for new instructions before doing anything more\.\n {2}What was said at the time \([^\n]*\n {4}\[[\d:]+\] Steve says: Alu stop! Do not go on/)
    assert.match(background, /Your routine was still running when you were stopped, so it was stopped too/)
    assert.match(background, /From the talk line \(it wrote this sentence\): Dig some more dirt/)
    // The message that was part of the interrupted step, and that it never got to see, is in the background as well
    // and isn't done again as a new job
    assert.match(background, /From the talk line \(it wrote this sentence\): Close the chests after looking/)
    assert.equal(/Dig some more dirt|Close the chests after looking/.test(todo(next)), false)
    assert.equal(JSON.stringify(h.history.get().turns.at(-2)).includes('Close the chests after looking'), false)
  })

  it("Stopped before it finished a single step: the job isn't done over and stays as background; the tools of this step not yet run when it was stopped aren't run", async (t) => {
    const h = withRoutines(t)
    const first = held()
    h.llm.enqueue(first.script)
    h.agent.handleEvent(told('Dig 100 cobblestone'))
    await waitFor('the worker is thinking', first.started)
    await h.agent.stopWork('', 'panel')
    await h.agent.whenIdle()
    assert.equal(first.aborted(), true)
    assert.equal(h.history.get().turns.length, 0)
    await sleep(50)
    assert.equal(h.llm.requests.length, 1, 'the stopped job is not started again')

    // A step calls two tools, and it is halted in the middle of the first: the second isn't run, and its result says
    // why
    let stopping: Promise<unknown> | undefined
    const status = h.game.handlers['bot.status']!
    let asked = 0
    h.game.handlers['bot.status'] = (p) => {
      // The 1st is the state snapshot at the start of this turn, the 2nd its own get_status
      if (++asked === 2) stopping = h.agent.stopWork('', 'panel')
      return status(p)
    }
    h.llm.enqueue(reply('', [{ id: 'a', name: 'get_status' }, { id: 'b', name: 'go_to', input: { x: 9, y: 64, z: 9 } }]), reply("It shouldn't come to this"))
    h.agent.handleEvent(told('Look first, then go'))
    await waitFor('stop was requested', () => stopping !== undefined)
    await stopping
    await h.agent.whenIdle()
    assert.equal(h.game.callsOf('task.start').length, 0)
    const saved = JSON.stringify(h.history.get().turns.at(-1)!.messages)
    assert.match(saved, /Not executed: you were stopped \(stop_work\) before this call ran\./)
    assert.equal(h.llm.requests.length, 2)
    // In the background, the job that wasn't done comes before "You were halted"
    h.llm.enqueue(reply(''))
    h.agent.handleEvent(told('And now?'))
    await h.agent.whenIdle()
    assert.match(h.llm.lastUserText(2).slice(h.llm.lastUserText(2).indexOf('[Recent events')), /You were stopped \(your owner pressed stop on the panel\)\./)
    // The job it didn't get to think about at all: it is in the background of the next turn (the "look first, then go
    // there" one above), before "You were halted"
    const background = h.llm.lastUserText(1).slice(h.llm.lastUserText(1).indexOf('[Recent events'))
    assert.ok(background.indexOf('Dig 100 cobblestone') >= 0 && background.indexOf('Dig 100 cobblestone') < background.indexOf('You were stopped (your owner pressed stop on the panel)'))
  })

  it("The full stop on the panel and stop_work are the same thing; when the body isn't connected and tasks can't be canceled, it says truthfully that they weren't", async (t) => {
    const h = withRoutines(t)
    h.llm.enqueue(reply('', [{ name: 'go_to', input: { x: 9, y: 64, z: 9 } }]), reply(''))
    h.agent.handleEvent(told('Go over there'))
    await h.agent.whenIdle()
    const res = await h.agent.stopWork('Slip of the hand', 'panel')
    assert.deepEqual(res, { tasks: ['t1'], dropped: 0, helpers: [] })
    const relay = relays(h, 'stop')[0]!
    assert.deepEqual([relay.agent, relay.relay, relay.text], [undefined, { type: 'stop', from: 'panel', to: 'work', quotes: 0 }, 'Panel → work line: stop (Slip of the hand); the work line was idle, canceled 1 task of the body.'])
    await sleep(40)
    assert.equal(h.llm.requests.length, 2, 'being stopped does not wake the worker')

    h.game.connected = false
    const failed = await h.agent.stopWork('', 'panel')
    assert.equal(failed.error, 'disconnected: bridge is not connected to the game server')
    assert.equal(relays(h, 'stop')[1]!.isError, true)
    h.game.connected = true
    // What the talk line gets says as well that they weren't cancelled
    h.game.handlers['task.cancel'] = () => {
      throw new BridgeError('offline', 'bot Alu is not online')
    }
    const told2 = await lineCalls(h, 'talk', 'stop_work', {}, 'Alu stop')
    assert.match(told2.content, /^Stopped in part\. The worker was idle \(no turn was running\)\. No routine was running\. The body's tasks could NOT be canceled: offline: bot Alu is not online\. They may still be running\./)
  })
})

describe('the work line reports and asks', () => {
  it("The work line asks → the talk line can't answer and asks the owner → the owner answers → the talk line passes it on → the work line goes on; what it can answer itself it answers directly", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // The lines go back and forth several times, in no fixed order: both fake models answer by "what was seen in this
    // step".
    // Talk line: the owner's words → answer and hand over; "which chest" it knows itself and answers directly;
    // "whether to use the lathe" it can't answer, so it asks the owner, and passes the answer on.
    h.talk.auto = (seen) => {
      if (/Steve says: Alu OK, use the lathe/.test(seen)) return says('OK', [{ name: 'tell_worker', input: { text: 'The owner agrees to the lathe' } }])
      if (/The work line asks[^\n]*extruder shape/.test(seen)) return says('No extruder shape (rod) in stock and no recipe for it, is it OK to make the rods on the lathe?')
      if (/The work line asks[^\n]*Which chest/.test(seen)) return reply('', [{ name: 'tell_worker', input: { text: 'The chest at (30,64,30); memory says that is the products chest' } }])
      if (/Steve says: Alu make a copter blade/.test(seen)) return says('OK, I will make it.', [{ name: 'tell_worker', input: { text: 'Make a copter blade' } }])
      return undefined
    }
    // Work line: on taking the job it first asks where to put things; knowing that, it finds that there is no die and
    // asks again; once the owner agrees to the lathe, it sets off
    h.llm.auto = (seen) => {
      if (/The owner agrees to the lathe/.test(seen)) return reply('', [{ name: 'go_to', input: { x: 30, y: 64, z: 30 } }])
      if (/The chest at \(30,64,30\)/.test(seen)) return reply('', [{ name: 'report', input: { text: 'There is no extruder shape (rod) in stock and no recipe for it. The chain found: blade ← steel rod ← extruder (extruder shape (rod)). Should the rods be made on the lathe instead?', question: true } }])
      if (/From the talk line[^\n]*Make a copter blade/.test(seen)) return reply('', [{ name: 'report', input: { text: 'Which chest do the finished blades go into?', question: true } }])
      return undefined
    }
    h.agent.handleEvent(chat('Steve', 'Alu make a copter blade'))
    await waitFor('the worker asked both questions', () => relays(h, 'question').length === 2)
    await h.agent.whenIdle()

    const workSaw = h.llm.requests.map((_, n) => h.llm.lastUserText(n))
    const talkSaw = h.talk.requests.map((_, n) => h.talk.lastUserText(n))
    // The work line knows from the tool result that the question was sent and how the answer will come back
    assert.ok(workSaw.some((text) => /^Sent to the talk line as a question\. The answer comes back as a message from the talk line: at your next step if you are still working, or by waking you if your turn has ended\./.test(text)))
    // The talk line answered the first question itself: the message says that no original words are attached this
    // time (the owner didn't say it, it was its own decision)
    assert.ok(talkSaw.some((text) => /The work line asks \(it is waiting for an answer; pass one to it with tell_worker\): Which chest do the finished blades go into\?/.test(text)))
    assert.ok(workSaw.some((text) => /From the talk line \(it wrote this sentence\): The chest at \(30,64,30\); memory says that is the products chest\n {2}\(The talk line is listening for questions only on this job: a plain report waits until it is next woken\.\)\n {2}\(Nothing said is attached this time: the talk line was not woken this turn by anyone speaking; this was its own decision\.\)/.test(text)))
    // It can't answer the second question: it asked the owner in the game (say), while the work line waits for the
    // answer and hasn't set off
    assert.deepEqual(h.game.said.slice(0, 2), ['OK, I will make it.', 'No extruder shape (rod) in stock and no recipe for it, is it OK to make the rods on the lathe?'])
    assert.equal(h.agent.linkState().waiting?.text.startsWith('There is no extruder shape (rod) in stock and no recipe for it.'), true)
    assert.equal(h.game.callsOf('task.start').length, 0)
    assert.equal(h.agent.state('work').turn, null)

    // The owner answers → the talk line passes it on → the work line goes on
    const before = h.llm.requests.length
    const talkBefore = h.talk.requests.length
    h.agent.handleEvent(chat('Steve', 'Alu OK, use the lathe'))
    await h.agent.whenIdle()
    // In the turn for which the owner's sentence woke the talk line, the state says what the work line is waiting for
    assert.match(h.talk.lastUserText(talkBefore), /Work line: idle, not thinking \(its last turn \(turn \d+\) ended \d+ s ago\); no task of its own is on the body and no routine is running\.\n {2}It is waiting for your answer \(asked \d+ s ago\): There is no extruder shape \(rod\) in stock and no recipe for it\./)
    assert.match(h.llm.lastUserText(before), /From the talk line \(it wrote this sentence\): The owner agrees to the lathe\n[^\n]*\n[^\n]*\n {4}\[[\d:]+\] Steve says: Alu OK, use the lathe/)
    assert.equal(h.game.callsOf('task.start').length, 1)
    assert.equal(h.agent.linkState().waiting, undefined)
    // The work line's context is continuous: the turn in which it goes on shows the question it had asked
    assert.ok(JSON.stringify(h.llm.requests[before]!.messages).includes('Should the rods be made on the lathe instead'))
    // The exchanges in the log, in order: handing over, question, message (answered by itself), question, message
    // (the owner's answer)
    assert.deepEqual(relays(h).map((e) => `${e.relay!.from}:${e.relay!.type}:${e.relay!.quotes ?? ''}`), ['talk:tell:1', 'work:question:', 'talk:tell:0', 'work:question:', 'talk:tell:1'])
  })

  // From production (the night of 2026-11-12): the work line reported twice for every patch of floor it laid, each
  // report woke the talk line, and it answered in public chat with "Good, go on." or "1153 blocks in total.",
  // one sentence every half minute for five minutes. An ordinary report waits for no answer and is only background;
  // one that needs an answer has question
  it("An ordinary report on the way neither ends the work line's turn nor wakes the talk line (which sees it in the background the next time it wakes); only the text left at the end of a turn wakes it; when the work line calls say directly it is told that this isn't its business", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.llm.enqueue(
      reply('', [{ id: 'r', name: 'report', input: { text: 'There are only 25 stone bricks in the chest, 15 more are needed, so I will dig first.' } }, { id: 's', name: 'say', input: { message: 'Not enough stone bricks' } }]),
      reply('', [{ name: 'get_status' }]),
      reply('Dug enough, all 40 stone bricks are in the chest.'),
    )
    h.agent.handleEvent(told('Build the hut'))
    await h.agent.whenIdle()
    assert.equal(h.llm.requests.length, 3)
    assert.deepEqual(sentToTalk(h), ['There are only 25 stone bricks in the chest, 15 more are needed, so I will dig first.', 'Dug enough, all 40 stone bricks are in the chest.'])
    assert.deepEqual(relays(h).map((e) => [e.agent, e.relay!.type, e.step, e.text]), [
      ['work', 'report', 1, 'Work line → talk line (report, background only, did not wake it): There are only 25 stone bricks in the chest, 15 more are needed, so I will dig first.'],
      ['work', 'result', 3, 'Work line → talk line (stopped, and left this): Dug enough, all 40 stone bricks are in the chest.'],
    ])
    const results = h.llm.requests[1]!.messages.at(-1)!.content.filter((p) => p.type === 'tool_result')
    assert.deepEqual(results.map((r) => [r.content, r.isError ?? false]), [
      ['Sent. It does not wake the talk line, which is listening for questions only on this job: it reads this the next time it is woken (someone speaks to it, you ask a question, you stop and leave a note). When you need an answer, or it has to act on this now, send a question.', false],
      ['Not done: "say" is not yours. The worker line does not speak to players; the talk line does. Tell it in the text that ends your turn, or with report (question: true when you need an answer), and it decides what to say to whom.', true],
    ])
    assert.deepEqual(h.game.said, [])
    // The talk line woke only once (when the work line stopped): the reports are in the background, and what it left
    // is under "Things that need you"
    assert.equal(h.talk.requests.length, 1)
    const opening = h.talk.lastUserText(0)
    assert.match(todo(opening), /The work line has stopped \(no task of its own on the body, no routine running\); it left this: Dug enough, all 40 stone bricks are in the chest\./)
    assert.equal(todo(opening).includes('15 more are needed'), false)
    assert.match(opening.split('[Recent events')[1] ?? '', /The work line reports: There are only 25 stone bricks in the chest, 15 more are needed, so I will dig first\./)
  })

  it('The work line can read the recent chat (read-only): it finds the earlier sentence by itself, with where the speaker stood and nothing of what he pointed at', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(says('Which one? The chest you are pointing at?'))
    h.agent.handleEvent({ ...chat('Steve', 'Alu take this down', Date.now() - 60_000), speaker: POINTING })
    await h.agent.whenIdle()
    h.agent.handleEvent(chat('Bob', 'Dug up diamonds today'))
    const seen = await lineCalls(h, 'work', 'recent_chat', { minutes: 5 })
    assert.equal(seen.isError, false)
    assert.match(seen.content, /^3 chat line\(s\) in the last 5 minute\(s\), oldest first:\n\[[\d:]+\] Steve: Alu take this down\n {4}\(Steve standing at \(12,64,3\) in overworld \(dim 0\)\)\n\[[\d:]+\] you said: Which one\? The chest you are pointing at\?\n\[[\d:]+\] Bob: Dug up diamonds today$/)
    assert.match((await lineCalls(h, 'work', 'recent_chat', { limit: 1 })).content, /^The latest 1 of 3 chat line\(s\), oldest first \(the earlier 2 are not shown: ask with a larger limit, up to 100, or with player\):\n\[[\d:]+\] Bob: Dug up diamonds today$/)
    assert.match((await lineCalls(h, 'work', 'recent_chat', { player: 'Steve' })).content, /^1 chat line\(s\) by Steve, oldest first:/)
  })
})

describe('what the work line leaves while still working', () => {
  /**
   * The fake game lists tasks truthfully: those started are running or queued, and finish ends one and sends "task
   * ended" back to the brain (like the real body).
   */
  function withTasks(h: AgentHarness): { finish(id: string, result?: Record<string, unknown>): void } {
    const live: { id: string; type: string; state: 'running' | 'queued'; startedAt: number; progress?: { done: number; total: number } }[] = []
    const start = h.game.handlers['task.start']!
    h.game.handlers['task.start'] = (p) => {
      const res = start(p) as { task: { id: string; type: string } }
      live.push({ id: res.task.id, type: res.task.type, state: live.length === 0 ? 'running' : 'queued', startedAt: Date.now() - 12_000, progress: { done: 3, total: 8 } })
      return res
    }
    h.game.handlers['task.list'] = () => ({ active: live[0] ?? null, queue: live.slice(1), recent: [] })
    return {
      finish: (id, result = {}) => {
        const at = live.findIndex((task) => task.id === id)
        const [task] = live.splice(at, 1)
        if (live[0]) live[0].state = 'running'
        h.agent.handleEvent(taskEnded(id, 'done', { type: task!.type, result }))
      },
    }
  }

  // This happened with a real model (2026-11-11): the owner asked it to take 8 iron dust and put 3 back. The work
  // line started the fetch task and at the end of its turn left a sentence:
  // "Fetching … will put 3 back once I have them". That woke the talk line, which believed it had stopped halfway and
  // passed on a message urging it on; the work line left another sentence, the talk line urged again, …
  // For a small matter of two steps the talk line passed on 4 messages, and the work line ran three or four extra
  // turns (each with a context of 210,000 tokens).
  it('The owner has it "take 8 iron dust and put 3 back": what the work line leaves after starting the withdrawal is only background and the talk line isn\'t woken; when the task ends the work line goes on to put them back by itself; only what it leaves when all is done wakes the talk line, which tells the owner', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    const body = withTasks(h)
    const CHEST = { x: 5, y: 64, z: 5 }
    const DUST = { id: 'gregtech:gt.metaitem.01', meta: 2032 }

    // 1. The owner asks → the talk line answers and hands it over → the work line starts the fetch task, leaves a
    //    sentence, and its turn ends
    h.talk.enqueue(says('OK, I will get it.', [{ id: 'tell', name: 'tell_worker', input: { text: 'Take 8 iron dust from the chest, then put 3 back' } }]), reply(''))
    h.llm.enqueue(reply('', [{ name: 'withdraw_items', input: { container: CHEST, items: [{ ...DUST, count: 8 }] } }]), reply('Taking 8 iron dust from the chest; 3 go back once I have them'))
    h.agent.handleEvent(chat('Steve', 'Alu take 8 iron dust and put 3 back'))
    await h.agent.whenIdle()
    await sleep(40)
    // The sentence reached the talk line, but only as background: it didn't think for another turn because of it and
    // so had no occasion to urge
    assert.deepEqual(relays(h).map((e) => [e.relay!.type, e.relay!.waiting ?? null]), [['tell', null], ['progress', 'waiting for the task it started to end: t1 (withdraw)']])
    assert.equal(h.talk.requests.length, 2, 'the talk line is not woken by what the worker leaves while its task runs')
    assert.equal(h.llm.requests.length, 2)
    // The result of handing over states the fact: when the work line's task ends, it goes on by itself
    const told1 = h.talk.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result' && p.toolCallId === 'tell')!
    assert.match(told1.type === 'tool_result' ? told1.content : '', / When a task or routine it started ends, the worker is woken by itself and carries on; nothing has to remind it\. You are listening for questions only: its questions, and what it leaves when it has stopped, wake you; its plain reports reach you as background\.$/)

    // 2. Now the owner asks how far it is: the state alone shows the talk line which task the work line is waiting
    //    for, how long it has run, how far it is, and that the work line goes on by itself when it ends
    h.talk.enqueue(says('Getting the iron dust, 3/8 so far'), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu how far are you'))
    await h.agent.whenIdle()
    const asked = h.talk.lastUserText(2)
    assert.match(
      asked,
      /\nWork line: still at work, not thinking right now — waiting for a task it started to end\. Once the task ends \(done, failed or canceled\) it is woken by itself and carries on; no reminder is needed\.\n {2}Its task t1 \(withdraw\): running, progress 3\/8, running for 1[23] s\.\n {2}The last thing it sent \(still working, left this on the way, \d+ s ago\): Taking 8 iron dust from the chest; 3 go back once I have them\n\n\[Who is talking to you\] /,
    )
    assert.match(asked.slice(asked.indexOf('[Recent events')), /The work line is still working \(waiting for the task it started to end: t1 \(withdraw\)\); this is what it left on the way: Taking 8 iron dust from the chest; 3 go back once I have them/)
    assert.equal(todo(asked).includes('The work line'), false)

    // 3. The fetch task ends: the work line is woken by itself and goes on (nobody passed on a message), starts the
    //    task that puts them back and leaves another sentence, again background
    h.llm.enqueue(reply('', [{ name: 'deposit_items', input: { container: CHEST, items: [{ ...DUST, count: 3 }] } }]), reply('Got them, putting 3 back'))
    body.finish('t1', { moved: 8 })
    await h.agent.whenIdle()
    await sleep(40)
    assert.deepEqual(h.game.callsOf('task.start').map((p) => (p.task as { type: string }).type), ['withdraw', 'deposit'])
    assert.equal(h.talk.requests.length, 4)

    // 4. The task that puts them back ends too: this time it stops, what it leaves wakes the talk line, and the talk
    //    line tells the owner
    h.llm.enqueue(reply('Took 8 iron dust, put 3 back, 5 left on me.'))
    h.talk.enqueue(says('All done, 5 iron dust left on me'), reply(''))
    body.finish('t2', { moved: 3 })
    await h.agent.whenIdle()
    assert.deepEqual(h.game.said, ['OK, I will get it.', 'Getting the iron dust, 3/8 so far', 'All done, 5 iron dust left on me'])
    const done = h.talk.lastUserText(4)
    assert.match(todo(done), /The work line has stopped \(no task of its own on the body, no routine running\); it left this: Took 8 iron dust, put 3 back, 5 left on me\./)
    assert.match(done.slice(done.indexOf('[Recent events')), /The work line is still working \(waiting for the task it started to end: t2 \(deposit\)\); this is what it left on the way: Got them, putting 3 back/)
    assert.match(done, /\nWork line: idle, not thinking \(its last turn \(turn \d+\) ended \d+ s ago\); no task of its own is on the body and no routine is running\.\n/)
    // The whole matter: the talk line passed on only one message; the work line had three turns (taking the job,
    // fetched, put back), none of them because it was urged
    assert.deepEqual(relays(h).map((e) => e.relay!.type), ['tell', 'progress', 'progress', 'result'])
    assert.deepEqual([h.talk.requests.length, h.llm.requests.length, h.history.get().turns.length], [6, 5, 3])
    // The panel's state shows of which kind the latest message was
    assert.deepEqual([h.agent.linkState().lastReport?.type, h.agent.linkState().lastReport?.text], ['result', 'Took 8 iron dust, put 3 back, 5 left on me.'])
  })

  it("While its task is still running: an ordinary report doesn't wake the talk line, a question does; worker_status says which of its own tasks it is waiting for", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    withTasks(h)
    h.llm.enqueue(reply('', [{ name: 'go_to', input: { x: 30, y: 64, z: 30 } }, { name: 'report', input: { text: 'There is lava on the way, I am going around it' } }]), reply(''))
    h.agent.handleEvent(told('Go to 30 64 30'))
    await h.agent.whenIdle()
    assert.deepEqual(relays(h).map((e) => e.relay!.type), ['report'])
    assert.equal(h.talk.requests.length, 0)

    h.talk.enqueue(reply('', [{ id: 'ws', name: 'worker_status' }]), says('Still on the way'))
    h.agent.handleEvent(chat('Steve', 'Alu where are you now'))
    await h.agent.whenIdle()
    // When it wakes, the report is in the background
    assert.match(h.talk.lastUserText(0).split('[Recent events')[1] ?? '', /The work line reports: There is lava on the way, I am going around it/)
    const status = h.talk.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result')!
    assert.match(
      status.type === 'tool_result' ? status.content : '',
      /^Worker: still at work, not thinking right now: it is waiting for the task\(s\) it started to end\. Its last turn \(\d+\) ended \d+ s ago after 2 step\(s\)\. When a task or routine it started ends, the worker is woken by itself and carries on; nothing has to remind it\.\nStarted by the worker and not ended yet:\n- its task t1 \(goto\): running, 3\/8, for 1[23] s\nBody: on task t1 goto \[running\] 3\/8\./,
    )
    // The task is still running, and it asks a question: the talk line is woken
    const before = h.talk.requests.length
    h.llm.enqueue(reply('', [{ name: 'report', input: { text: 'Should I put stone over the lava?', question: true } }]), reply(''))
    h.agent.handleEvent(told('Say so if there is no way around', []))
    await waitFor('the question woke the talk line', () => h.talk.requests.length > before)
    await h.agent.whenIdle()
    assert.match(todo(h.talk.lastUserText(before)), /The work line asks \(it is waiting for an answer; pass one to it with tell_worker\): Should I put stone over the lava\?/)
  })

  it('What it leaves while its routine still runs in the background, or while something just arrived still has to be dealt with, is only background too, saying what it is waiting for', async (t) => {
    const tmp = tmpDir()
    const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir }) })
    t.onTestFinished(async () => {
      await h.agent.stop()
      tmp.cleanup()
    })
    // The routine is running
    h.llm.enqueue(reply('', [{ name: 'start_routine', input: { code: `await tool('go_to', { x: 50, z: 50 }); return 'there'`, name: 'Walk there' } }]), reply('Routine started, walking'))
    h.agent.handleEvent(told('Write a routine to walk there'))
    await waitFor('the routine started its task', () => h.game.callsOf('task.start').length === 1)
    await h.agent.whenIdle()
    assert.deepEqual(relays(h).map((e) => [e.relay!.type, e.relay!.waiting]), [['progress', 'its routine r1 (Walk there) is running in the background']])
    assert.equal(h.talk.requests.length, 0)
    // The talk line's state says that the routine is running and that the work line is woken by itself when it ends
    h.talk.enqueue(reply('Walking'))
    h.agent.handleEvent(chat('Steve', 'Alu what are you doing'))
    await h.agent.whenIdle()
    assert.match(h.talk.lastUserText(0), /\nWork line: still at work, not thinking right now — waiting for a routine it started to end\. Once the routine ends \(done, failed or canceled\) it is woken by itself and carries on; no reminder is needed\.\n {2}Routine r1 \(Walk there\) is running in the background: tool calls so far: 1, tasks started: 1, started \d+ s ago\.\n/)

    // The routine finishes and the work line is woken; before its last step returns, another job arrives, so what
    // this turn leaves is still only words along the way
    const last = held()
    h.llm.enqueue(last.script, reply('All done'))
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'goto' }))
    await waitFor('the worker is thinking', last.started)
    h.agent.handleEvent(told('Take another look at the storage', []))
    last.answer(reply('Arrived'))
    await h.agent.whenIdle()
    assert.deepEqual(relays(h).map((e) => [e.relay!.type, e.relay!.waiting ?? null]), [['progress', 'its routine r1 (Walk there) is running in the background'], ['progress', '1 event that just arrived is waiting for it'], ['result', null]])
    // The talk line woke only once, for the final "it has stopped"
    assert.equal(h.talk.requests.length, 2)
    assert.match(todo(h.talk.lastUserText(1)), /The work line has stopped \(no task of its own on the body, no routine running\); it left this: All done/)
  })
})

describe('the two lines wake each other', () => {
  it('The two models keep being polite without end (passing a message on → "OK" → passing on again …) with no one speaking and nothing happening in the game: after 12 times messages are still delivered but no longer wake the other, and both are told so truthfully; it recovers once someone speaks', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // Talk line: whatever the work line says, it passes on another message; work line: whatever it is told, it
    // answers with a sentence
    h.talk.auto = (seen) => (/The work line has stopped|Steve says/.test(seen) && !/Handed to the worker|Delivered, but/.test(seen) ? reply('', [{ name: 'tell_worker', input: { text: 'Received, thanks' } }]) : undefined)
    h.llm.auto = (seen) => (/From the talk line/.test(seen.split('\n\n[')[0]!) ? reply('You are welcome') : undefined)
    h.agent.handleEvent(chat('Steve', 'Alu you two have a chat'))
    await h.agent.whenIdle()

    // It stopped: after the floor had changed hands 12 times (6 round trips), the 13th was delivered but didn't wake
    // the other side
    const passed = relays(h)
    assert.equal(passed.length, VOLLEY_MAX + 1)
    assert.deepEqual(passed.slice(-2).map((e) => e.text), ['Work line → talk line (stopped, and left this): You are welcome', 'Talk line → work line (background only, did not wake it): Received, thanks'])
    assert.equal(h.llm.requests.length, 6)
    // The sending side knows from the tool result that this one didn't wake the other, why, and when that returns to
    // normal
    assert.match(h.talk.lastUserText(h.talk.requests.length - 1), /^Delivered, but it does not wake the worker\. The two lines have now woken each other 12 times in a row with no one speaking and nothing happening in the game \(no task or routine ending\), so the program has stopped waking them for each other\./)
    assert.ok(h.log.recent(0, 300).some((e) => e.kind === 'error' && e.text.startsWith('The two lines have woken each other 12 times in a row with no one speaking and nothing happening in the game')))
    await sleep(40)
    assert.equal(h.llm.requests.length, 6)

    // The owner speaks: back to normal, and the message that didn't wake it is visible in the background
    h.talk.auto = undefined
    h.llm.auto = undefined
    h.talk.enqueue(reply('OK', [{ name: 'tell_worker', input: { text: 'Go to the storage' } }]), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu go to the storage'))
    await h.agent.whenIdle()
    assert.equal(h.llm.requests.length, 7)
    assert.match(todo(h.llm.lastUserText(6)), /From the talk line \(it wrote this sentence\): Go to the storage/)
    assert.match(h.llm.lastUserText(6).slice(h.llm.lastUserText(6).indexOf('[Recent events')), /From the talk line \(it wrote this sentence\): Received, thanks/)
  })

  it("An ordinary back and forth doesn't count as spinning: when a task ends in between, the count starts over; ordinary reports within a turn of the work line don't wake the talk line and don't count either", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // The work line starts a task for each job; when the task ends it leaves a sentence and stops; the talk line
    // hands over another job each time
    let n = 0
    h.llm.auto = (seen) => {
      if (/Task t\d+ \(goto\) started/.test(seen)) return undefined
      if (/Task t\d+ \(goto\) finished/.test(seen)) return reply('Arrived, nothing on the way')
      return /From the talk line/.test(seen) ? reply('', [{ name: 'go_to', input: { x: ++n, y: 64, z: 0 } }]) : undefined
    }
    h.talk.auto = (seen) => (/The work line has stopped[^\n]*Arrived, nothing on the way/.test(seen) && n < 10 ? reply('', [{ name: 'tell_worker', input: { text: `Go to the next point ${n + 1}` } }]) : undefined)
    h.agent.handleEvent(told('Go to the first point', []))
    for (let i = 1; i <= 10; i++) {
      await waitFor(`task ${i} started`, () => h.game.callsOf('task.start').length === i)
      await h.agent.whenIdle()
      h.agent.handleEvent(taskEnded(`t${i}`, 'done', { type: 'goto' }))
    }
    await h.agent.whenIdle()
    // All ten round trips went through, none was reduced to background, and the log has no entry about going in
    // circles
    assert.equal(h.game.callsOf('task.start').length, 10)
    assert.equal(relays(h).some((e) => e.text.includes('background only')), false)
    assert.equal(h.log.recent(0, 500).some((e) => e.kind === 'error'), false)

    // The work line reported fifteen times in one turn (with nothing from outside in between): each was delivered as
    // background only, the talk line was never woken, and they don't count as the lines going back and forth
    h.llm.auto = undefined
    h.talk.auto = undefined
    const talkBefore = h.talk.requests.length
    h.llm.enqueue(reply('', Array.from({ length: 15 }, (_, i) => ({ name: 'report', input: { text: `Chest ${i + 1} looked at` } }))), reply(''))
    h.agent.handleEvent(told('Look at the fifteen chests one by one', []))
    await h.agent.whenIdle()
    const reports = relays(h, 'report').filter((e) => e.text.includes(' looked at'))
    assert.equal(reports.length, 15)
    assert.ok(reports.every((e) => e.text.startsWith('Work line → talk line (report, background only, did not wake it)')))
    assert.equal(h.talk.requests.length, talkBefore)
    assert.equal(h.log.recent(0, 500).some((e) => e.kind === 'error'), false)
    // The next time the talk line wakes it sees them in the background
    h.agent.handleEvent(chat('Steve', 'Alu how are the chests going'))
    await h.agent.whenIdle()
    assert.match(h.talk.lastUserText(talkBefore), /The work line reports: Chest 15 looked at/)
  })
})

describe('the talk line chooses whose reply it listens for', () => {
  const LISTENING = /\nListening for a reply \(their chat lines wake you without your name\): /
  const sayResult = (h: AgentHarness, n: number): string => {
    const part = h.talk.requests[n]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result')
    return part?.type === 'tool_result' ? part.content : ''
  }
  const why = (h: AgentHarness, text: string): string | undefined => h.log.recent(0, 100).find((e) => e.kind === 'chat' && e.text === text)?.detail

  it("Without a listen, a follow-up without its name doesn't wake it, even right after it answered; with say {listen} the named players' next lines wake it without the name, until the turn their reply woke has ended; a listen set again in that turn stays; the state says whom it listens for", async (t) => {
    const h = makeAgent({ settings: { conversationWindowSec: 60 } })
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(says('OK'), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu get some iron'))
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, 2)
    // It answered without asking to hear a reply: he reaches it by its name
    h.agent.handleEvent(chat('Steve', 'Thanks'))
    await sleep(30)
    assert.equal(h.talk.requests.length, 2)
    assert.equal(why(h, 'Thanks'), 'Did not wake the model: its name was not mentioned, and it was not listening for a reply from Steve.')
    assert.doesNotMatch(h.talk.lastUserText(0), LISTENING)

    // The work line is done, and it asks Steve and Bob something: it listens for both
    h.talk.enqueue(reply('', [{ name: 'say', input: { text: 'Got the iron, where does it go?', listen: ['Steve', 'Bob'] } }]), reply(''))
    h.agent.handleEvent({ type: 'worker', time: Date.now(), kind: 'result', text: 'Got 3 iron ingots' })
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, 4)
    assert.equal(sayResult(h, 3), 'Said in public chat. Listening for a reply from Steve, Bob: their chat lines wake you without your name for the next 60 second(s), or until the turn their reply wakes has ended.')
    // Steve answers without its name: it is woken, and the state of that turn says whom it is listening for
    h.talk.enqueue(reply('Noted'))
    h.agent.handleEvent(chat('Steve', 'Into the chest'))
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, 5)
    assert.match(todo(h.talk.lastUserText(4)), /Steve says: Into the chest/)
    assert.match(h.talk.lastUserText(4), /\nListening for a reply \(their chat lines wake you without your name\): Steve \(for \d+ seconds more\), Bob \(for \d+ seconds more\)\.\n/)
    // That turn has ended: Steve was heard, and the listen for him is spent. The one for Bob still stands
    h.agent.handleEvent(chat('Steve', 'And hurry'))
    await sleep(30)
    assert.equal(h.talk.requests.length, 5)
    assert.equal(why(h, 'And hurry'), 'Did not wake the model: its name was not mentioned, and it was not listening for a reply from Steve.')
    // Bob answers; in that turn it asks him again, so it goes on listening for him
    h.talk.enqueue(reply('', [{ name: 'say', input: { text: 'Which chest, Bob?', listen: ['Bob'] } }]), reply(''))
    h.agent.handleEvent(chat('Bob', 'What iron?'))
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, 7)
    assert.match(h.talk.lastUserText(5), /\nListening for a reply \(their chat lines wake you without your name\): Bob \(for \d+ seconds more\)\.\n/)
    h.agent.handleEvent(chat('Bob', 'The one on the left'))
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, 8)
    assert.match(todo(h.talk.lastUserText(7)), /Bob says: The one on the left/)
    // Heard: nobody is listened for any more
    h.agent.handleEvent(chat('Bob', 'Hello?'))
    await sleep(30)
    assert.equal(h.talk.requests.length, 8)
  })

  it("While a turn that someone's words woke is running, what he adds without its name joins that turn; someone else's line doesn't, nor one from somebody who is not an owner; once the turn has ended, his next line without its name doesn't wake it", async (t) => {
    const h = makeAgent({ settings: { owners: ['Steve', 'Carol'] } })
    t.onTestFinished(h.cleanup)
    const second = held()
    h.talk.enqueue(reply('', [{ name: 'get_status' }]), second.script)
    h.agent.handleEvent(chat('Steve', 'Alu go to the storage'))
    await waitFor('the second step is being thought through', second.started)
    // Steve adds a line, Carol (an owner the turn isn't about) and Bob (not an owner) say something too
    h.agent.handleEvent(chat('Steve', 'Bring some coal too'))
    h.agent.handleEvent(chat('Carol', 'Nice weather today'))
    h.agent.handleEvent(chat('Bob', 'Me too'))
    second.answer(reply('', [{ name: 'get_status' }]))
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, 3)
    assert.match(h.talk.lastUserText(2), /^\[For you to handle \(arrived while you were on your last step\)\]\n\[[\d:]+\] Steve says: Bring some coal too\n/m)
    assert.doesNotMatch(todo(h.talk.lastUserText(2)), /Nice weather|Me too/)
    assert.equal(why(h, 'Bring some coal too'), undefined)
    assert.equal(why(h, 'Nice weather today'), 'Did not wake the model: its name was not mentioned, and it was not listening for a reply from Carol.')
    assert.equal(why(h, 'Me too'), 'Did not wake the model: the speaker is not on the owner list.')
    assert.equal(h.talkHistory.get().turns.length, 1)
    // The turn has ended, and with it what let him go on without the name
    h.agent.handleEvent(chat('Steve', 'And some iron'))
    await sleep(30)
    assert.equal(h.talk.requests.length, 3)
    assert.equal(why(h, 'And some iron'), 'Did not wake the model: its name was not mentioned, and it was not listening for a reply from Steve.')
  })

  it('A listen runs out after the time the owner set: a reply after that, without its name, does not wake it, and on the panel, below the sentence, it says for how long it listened and how long ago that ran out', async (t) => {
    let clock = Date.now()
    const h = makeAgent({ settings: { conversationWindowSec: 300 }, now: () => clock })
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply('', [{ name: 'say', input: { text: 'Which chest?', listen: ['Steve'] } }]), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu put the iron away', clock))
    await h.agent.whenIdle()
    assert.match(sayResult(h, 1), /^Said in public chat\. Listening for a reply from Steve: their chat lines wake you without your name for the next 5 minutes, /)
    // Within the time it would wake it; he answers after 7 minutes
    clock += 7 * 60_000
    h.agent.handleEvent(chat('Steve', 'The left one', clock))
    h.agent.handleEvent(chat('Bob', 'Anyone here?', clock))
    await sleep(30)
    assert.equal(h.talk.requests.length, 2)
    assert.equal(why(h, 'The left one'), 'Did not wake the model: its name was not mentioned, and it was no longer listening for a reply from Steve (it listened for 5 minutes, which ran out 2 minutes ago).')
    assert.equal(why(h, 'Anyone here?'), 'Did not wake the model: its name was not mentioned, and it was not listening for a reply from Bob.')
    // The next turn's state no longer lists it
    h.agent.handleEvent(chat('Steve', 'Alu the left one', clock))
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, 3)
    assert.doesNotMatch(h.talk.lastUserText(2), LISTENING)
  })

  it('What the result of say and whisper states is what is in force: someone not on the owner list is not listened for, a name that cannot be a player is named, with the wait set to 0 it does not listen, and with "all chat triggers" there is nothing to listen for; whisper {listen: true} listens for that player in public chat', async (t) => {
    const owned = makeAgent({ settings: { owners: ['Steve'], conversationWindowSec: 120 } })
    t.onTestFinished(owned.cleanup)
    assert.deepEqual(await lineCalls(owned, 'talk', 'say', { text: 'Who wants iron?', listen: ['Steve', 'Bob', 'not a name'] }), {
      content: 'Said in public chat. Listening for a reply from Steve: their chat lines wake you without your name for the next 2 minutes, or until the turn their reply wakes has ended. Not listening for Bob: not on your owner list, so what they say does not wake you. Not listening for "not a name": not a valid player name.',
      isError: false,
    })
    owned.agent.handleEvent(chat('Bob', 'Me'))
    await sleep(30)
    assert.equal(owned.talk.requests.length, 2)
    assert.equal(why(owned, 'Me'), 'Did not wake the model: the speaker is not on the owner list.')
    owned.agent.handleEvent(chat('Steve', 'Me too'))
    await owned.agent.whenIdle()
    assert.equal(owned.talk.requests.length, 3)

    // whisper: the reply may come in public chat
    const w = makeAgent({ settings: { conversationWindowSec: 120 } })
    t.onTestFinished(w.cleanup)
    w.game.handlers['bot.command'] = () => ({ output: ['You whisper to Steve: Which chest?'] })
    assert.deepEqual(await lineCalls(w, 'talk', 'whisper', { player: 'Steve', message: 'Which chest?', listen: true }), {
      content: 'Whisper sent. Listening for a reply from Steve: their chat lines wake you without your name for the next 2 minutes, or until the turn their reply wakes has ended.',
      isError: false,
    })
    w.agent.handleEvent(chat('Steve', 'The left one'))
    await w.agent.whenIdle()
    assert.equal(w.talk.requests.length, 3)
    // A whisper from him wakes it with or without a listen
    w.agent.handleEvent({ type: 'whisper', time: Date.now(), from: 'Steve', message: 'And the coal' })
    await w.agent.whenIdle()
    assert.equal(w.talk.requests.length, 4)

    // The owner set the wait to 0: it does not listen
    const off = makeAgent({ settings: { conversationWindowSec: 0 } })
    t.onTestFinished(off.cleanup)
    assert.equal((await lineCalls(off, 'talk', 'say', { text: 'Which chest?', listen: ['Steve'] })).content, 'Said in public chat. Not listening for a reply: your owner has turned listening off (the wait for a reply is set to 0). People reach you by your name.')
    off.agent.handleEvent(chat('Steve', 'The left one'))
    await sleep(30)
    assert.equal(off.talk.requests.length, 2)

    // Every chat line wakes it: as before, with nothing to listen for
    const all = makeAgent({ settings: { wakeMode: 'all' } })
    t.onTestFinished(all.cleanup)
    assert.equal((await lineCalls(all, 'talk', 'say', { text: 'Which chest?', listen: ['Steve'] })).content, 'Said in public chat. No listen was needed: every chat line of your owners wakes you already.')
    all.agent.handleEvent(chat('Steve', 'Nice weather today'))
    await all.agent.whenIdle()
    assert.equal(all.talk.requests.length, 3)
    assert.doesNotMatch(all.talk.lastUserText(2), LISTENING)
  })
})

describe('the talk line chooses which reports wake it', () => {
  const result = (llm: AgentHarness['llm'], n: number, id: string): string => {
    const part = llm.requests[n]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result' && p.toolCallId === id)
    return part?.type === 'tool_result' ? part.content : ''
  }
  const ALL = /\n {2}\(The talk line is listening to every report on this job: each report call wakes it at once\.\)\n/
  const QUESTIONS = /\n {2}\(The talk line is listening for questions only on this job: a plain report waits until it is next woken\.\)\n/

  it('tell_worker {reports: "all"}: the work line is told, each of its reports wakes the talk line while it carries on, and worker_status and the state say so; a later tell_worker that leaves reports out keeps the choice while the job runs; once the work line has stopped the next job starts with questions only', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // 1. The job is handed over with reports: "all"; the work line starts walking
    h.talk.enqueue(reply('', [{ id: 'tell', name: 'tell_worker', input: { text: 'Walk to the base and report each place you pass', reports: 'all' } }]), reply(''))
    h.llm.enqueue(reply('', [{ name: 'go_to', input: { x: 50, z: 50 } }]), reply('Walking'))
    h.agent.handleEvent(chat('Steve', 'Alu walk to the base and share a waypoint for each place you pass'))
    await waitFor('the walk started', () => h.game.callsOf('task.start').length === 1)
    await h.agent.whenIdle()
    assert.equal(h.links.state?.reports, 'all')
    assert.match(h.llm.lastUserText(0), ALL)
    assert.match(result(h.talk, 1, 'tell'), / You are listening to every report on this job: each report call of the worker wakes you, as do its questions and what it leaves when it has stopped\. That lasts until it has stopped, or a tell_worker says reports: "questions"\.$/)
    assert.equal(h.talk.requests.length, 2, 'what it left while walking is background')

    // 2. On the way it reports a place and walks on: the talk line is woken by the report
    h.llm.enqueue(reply('', [{ id: 'r', name: 'report', input: { text: 'Passed a village at (10,64,10)' } }, { name: 'go_to', input: { x: 90, z: 90 } }]), reply('Walking on'))
    h.talk.enqueue(reply('', [{ id: 'ws', name: 'worker_status' }]), reply('Noted'))
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'goto' }))
    await waitFor('the talk line took the report', () => h.talk.requests.length === 4)
    await h.agent.whenIdle()
    assert.match(todo(h.talk.lastUserText(2)), /The work line reports: Passed a village at \(10,64,10\)/)
    assert.match(h.talk.lastUserText(2), /\n {2}You are listening to every report on this job: each of its report calls wakes you\.\n/)
    assert.match(result(h.talk, 3, 'ws'), /\nReports: you are listening to every report on this job \(each report call wakes you\)\./)
    assert.equal(result(h.llm, 3, 'r'), 'Sent, and it wakes the talk line now: it is listening to every report on this job, and can act on this while you carry on. Nothing comes back unless it has something to tell you; when you need an answer, send a question.')
    assert.ok(relays(h, 'report').some((e) => e.text === 'Work line → talk line (report): Passed a village at (10,64,10)'))

    // 3. One more requirement, without reports: the choice stays, and both lines are told so
    h.talk.enqueue(reply('', [{ id: 'tell2', name: 'tell_worker', input: { text: 'Villages too' } }]), reply(''))
    h.llm.enqueue(reply('Will do'))
    const before = h.llm.requests.length
    h.agent.handleEvent(chat('Steve', 'Alu villages too'))
    await waitFor('the worker saw it', () => h.llm.requests.length === before + 1)
    await h.agent.whenIdle()
    assert.equal(h.links.state?.reports, 'all')
    assert.match(h.llm.lastUserText(before), ALL)
    assert.match(result(h.talk, h.talk.requests.length - 1, 'tell2'), / You are listening to every report on this job \(as chosen earlier\): /)

    // 4. It arrives and stops: the job is over, and so is the choice
    h.llm.enqueue(reply('Arrived at the base'))
    h.agent.handleEvent(taskEnded('t2', 'done', { type: 'goto' }))
    await waitFor('the worker stopped', () => relays(h, 'result').length === 1)
    await h.agent.whenIdle()
    assert.equal(h.links.state?.reports, undefined)

    // 5. The next job says nothing about reports: questions only, as a job starts
    const talkBefore = h.talk.requests.length
    h.talk.enqueue(reply('', [{ id: 'tell3', name: 'tell_worker', input: { text: 'Look into the chest' } }]), reply(''))
    h.llm.enqueue(reply('', [{ id: 'r2', name: 'report', input: { text: 'The chest is empty' } }]), reply(''))
    const workBefore = h.llm.requests.length
    h.agent.handleEvent(chat('Steve', 'Alu look into the chest'))
    await waitFor('the worker reported', () => h.llm.requests.length === workBefore + 2)
    await h.agent.whenIdle()
    assert.match(h.llm.lastUserText(workBefore), QUESTIONS)
    assert.match(result(h.talk, talkBefore + 1, 'tell3'), / You are listening for questions only: its questions, and what it leaves when it has stopped, wake you; its plain reports reach you as background\.$/)
    assert.match(result(h.llm, workBefore + 1, 'r2'), /^Sent\. It does not wake the talk line, which is listening for questions only on this job: /)
    assert.equal(h.talk.requests.length, talkBefore + 2, 'the plain report did not wake the talk line')
    assert.ok(relays(h, 'report').some((e) => e.text === 'Work line → talk line (report, background only, did not wake it): The chest is empty'))
  })

  it('reports: "questions" in a later tell_worker ends it while the job runs, and so does stop_work; the choice is kept across a restart while the job runs', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply('', [{ name: 'tell_worker', input: { text: 'Walk to the base', reports: 'all' } }]), reply(''))
    h.llm.enqueue(reply('', [{ name: 'go_to', input: { x: 50, z: 50 } }]), reply('Walking'))
    h.agent.handleEvent(chat('Steve', 'Alu walk to the base'))
    await waitFor('the walk started', () => h.game.callsOf('task.start').length === 1)
    await h.agent.whenIdle()
    assert.equal(h.links.state?.reports, 'all')
    // After a restart the job is still running, and it still listens to every report
    await h.agent.stop()
    const again = h.restart()
    assert.match((await lineCalls(again, 'talk', 'worker_status', {})).content, /\nReports: you are listening to every report on this job \(each report call wakes you\)\./)
    assert.match((await lineCalls(again, 'talk', 'tell_worker', { text: 'Only questions from now on', reports: 'questions' })).content, / You are listening for questions only: /)
    assert.equal(again.links.state?.reports, undefined)
    await again.agent.whenIdle()
    await lineCalls(again, 'talk', 'tell_worker', { text: 'Every report again', reports: 'all' })
    assert.equal(again.links.state?.reports, 'all')
    await again.agent.whenIdle()
    await lineCalls(again, 'talk', 'stop_work', { reason: 'enough' })
    assert.equal(again.links.state?.reports, undefined)
    await again.agent.stop()
  })

  it('A routine reports as it goes (await tool("report", …)): with every report asked for, each one wakes the talk line while the routine runs on; a program run with run_program can report too', async (t) => {
    const tmp = tmpDir()
    const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir }) })
    t.onTestFinished(async () => {
      await h.agent.stop()
      tmp.cleanup()
    })
    h.talk.enqueue(reply('', [{ name: 'tell_worker', input: { text: 'Walk there as a routine and report what you pass', reports: 'all' } }]), reply(''))
    h.llm.enqueue(
      reply('', [{ name: 'start_routine', input: { code: `const sent = await tool('report', { text: 'Passed a village at (10,64,10)' }); log(sent.text); await tool('go_to', { x: 50, z: 50 }); return 'there'`, name: 'Walk there' } }]),
      reply('Routine started'),
    )
    // Woken by the routine's report
    h.talk.enqueue(reply('Noted the village'))
    h.agent.handleEvent(chat('Steve', 'Alu walk there and tell me what you pass'))
    await waitFor('the routine started its task', () => h.game.callsOf('task.start').length === 1)
    await waitFor('the talk line took the report', () => h.talk.requests.length === 3)
    await h.agent.whenIdle()
    assert.match(todo(h.talk.lastUserText(2)), /The work line reports: Passed a village at \(10,64,10\)/)
    assert.equal(h.agent.status().routine?.status, 'running')
    assert.ok(h.agent.status().routine?.logs.some((l) => l.includes('Sent, and it wakes the talk line now')))

    // From a program of run_program, in a job with questions only: sent as background
    const plain = makeAgent({ dir: tmp.dir + '-b', design: new DesignWorkspace({ dataDir: tmp.dir + '-b' }) })
    t.onTestFinished(async () => {
      await plain.agent.stop()
    })
    const ran = await lineCalls(plain, 'work', 'run_program', { code: `const sent = await tool('report', { text: 'The chest is empty' }); return sent.text` })
    assert.equal(ran.isError, false)
    assert.match(ran.content, /Sent\. It does not wake the talk line, which is listening for questions only on this job: /)
    assert.deepEqual(sentToTalk(plain), ['The chest is empty'])
    assert.equal(plain.talk.requests.length, 0)
    // say stays out of reach of a program
    assert.match((await lineCalls(plain, 'work', 'run_program', { code: `const r = await tool('say', { text: 'hi' }); return r.text` })).content, /say cannot be called from run_program: a program there can only look things up \([^)]*\) and report to the talk line \(report\)\./)
  })
})

describe('the owner asks "what are you doing"', () => {
  it("The state in every turn of the talk line says what the work line is doing, so it can give a rough answer without calling a tool; for details worker_status gives the last steps of its turn, and the body's tasks and routine", async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // When the work line is idle
    h.talk.enqueue(says('Nothing right now'), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu what are you doing'))
    await h.agent.whenIdle()
    assert.match(h.talk.lastUserText(0), /\[Current state\]\n[\s\S]*\nWork line: idle, not thinking \(it has done nothing since the brain started\); no task of its own is on the body and no routine is running\./)

    // The work line is busy: it took a job, checked the state once and is thinking about step 2; the body is doing a
    // task
    h.game.handlers['task.list'] = () => ({ active: { id: 't7', type: 'haul', state: 'running', progress: { done: 3, total: 8 } }, queue: [{ id: 't8', type: 'craft', state: 'queued' }], recent: [] })
    const thinking = held()
    h.llm.enqueue(reply('', [{ name: 'get_status' }]), thinking.script)
    h.agent.handleEvent(told('Move the cobblestone into the chest'))
    await waitFor('the worker is thinking about step 2', thinking.started)
    const turn = h.agent.state('work').turn!.id

    h.talk.enqueue(reply('', [{ id: 'ws', name: 'worker_status', input: { detail: true } }]), says('Hauling cobblestone, 3/8 so far'), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu and now?'))
    await waitFor('the talk line answered', () => h.game.said.length === 2)
    // The line that is visible without calling a tool
    assert.match(h.talk.lastUserText(2), new RegExp(`Work line: busy\\. Turn ${turn} \\(started \\d+ s ago, because of: From the talk line: Move the cobblestone into the chest\\); 1 step thought through, now thinking about step 2\\.`))
    // The details
    const detail = h.talk.requests[3]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result')!
    const text = detail.type === 'tool_result' ? detail.content : ''
    assert.match(text, new RegExp(`^Worker: busy\\. Turn ${turn}, started \\d+ s ago; 1 of at most 16 steps done, now thinking about step 2 for \\d+ s\\.\\nWhat started the turn: From the talk line: Move the cobblestone into the chest\\nIts last 1 tool call\\(s\\) this turn:\\n- step 1: get_status \\{\\} → Alu: online in overworld`))
    assert.match(text, /\nBody: on task t7 haul \[running\] 3\/8\.\nQueued: t8 craft\.\nRoutine: none\.\nReports: you are listening for questions only \(a plain report reaches you as background\)\.$/)
    assert.deepEqual(h.game.said, ['Nothing right now', 'Hauling cobblestone, 3/8 so far'])
    thinking.answer(reply(''))
    await h.agent.whenIdle()
  })
})

describe('which line an event goes to', () => {
  it('What players say, panel commands and reminders go to the talk line; tasks, being hurt and system messages to the work line; both lines know about deaths and going online and offline', () => {
    const now = Date.now()
    const task = { id: 't1', type: 'goto', state: 'done' as const }
    assert.deepEqual(
      [
        lineOf(chat('Steve', 'x')),
        lineOf({ type: 'whisper', time: now, from: 'Steve', message: 'x' }),
        lineOf({ type: 'panel_command', time: now, text: 'x' }),
        lineOf({ type: 'reminder', time: now, note: 'x' }),
        lineOf({ type: 'player_join', time: now, player: 'Bob' }),
        lineOf({ type: 'worker', time: now, kind: 'report', text: 'x' }),
        // A reminder goes to the line that set it
        lineOf({ type: 'reminder', time: now, note: 'x', line: 'work' }),
      ],
      ['talk', 'talk', 'talk', 'talk', 'talk', 'talk', 'work'],
    )
    assert.deepEqual(
      [
        lineOf({ type: 'task_ended', time: now, task }),
        lineOf({ type: 'task_started', time: now, task }),
        lineOf({ type: 'hurt', time: now, source: 'Zombie', amount: 3, health: 4 }),
        lineOf({ type: 'bot_message', time: now, text: 'x' }),
        lineOf(told('x')),
      ],
      ['work', 'work', 'work', 'work', 'work'],
    )
    assert.deepEqual([lineOf({ type: 'death', time: now, cause: 'Zombie' }), lineOf({ type: 'spawned', time: now }), lineOf({ type: 'despawned', time: now, reason: 'kicked' })], ['both', 'both', 'both'])
  })

  it('The end of a body task wakes only the work line and a player speaking only the talk line; a death wakes both (the talk line gets a short note); going online and offline is only background for the talk line', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.agent.handleEvent(taskEnded('t1', 'failed', { error: { code: 'stuck', message: 'no progress' } }))
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.requests.length, h.talk.requests.length], [1, 0])
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.requests.length, h.talk.requests.length], [1, 1])
    assert.equal(/Task t1/.test(h.talk.lastUserText(0)), false)

    h.agent.handleBridgeEvent({ event: 'bot.despawned', time: Date.now(), data: { bot: 'Alu', reason: 'Kicked by an operator.' } })
    h.agent.handleBridgeEvent({ event: 'bot.spawned', time: Date.now(), data: { bot: 'Alu' } })
    await sleep(40)
    assert.deepEqual([h.llm.requests.length, h.talk.requests.length], [1, 1], 'going offline and online wakes neither line')
    h.agent.handleBridgeEvent({ event: 'bot.death', time: Date.now(), data: { bot: 'Alu', cause: 'Zombie' } })
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.requests.length, h.talk.requests.length], [2, 2])
    assert.match(todo(h.talk.lastUserText(1)), /You died \(Zombie\)/)
    assert.match(h.talk.lastUserText(1), /You went offline \(Kicked by an operator\.\)\n[^\n]*You came online/)
    assert.match(todo(h.llm.lastUserText(1)), /You died \(Zombie\)/)
    // Each of these events of the body has just one entry in the log
    assert.equal(h.log.recent(0, 200).filter((e) => e.kind === 'event' && e.text.startsWith('You died')).length, 1)
  })
})

describe('each line has its own context', () => {
  it('After a restart each line goes on by itself: each history has only its own part; the answer the work line is waiting for and the tasks it watches are still there', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply('OK, I will get it.', [{ name: 'tell_worker', input: { text: 'Get 3 iron ingots' } }]), reply(''), reply('It asks where to put them'))
    h.llm.enqueue(reply('', [{ name: 'go_to', input: { x: 30, y: 64, z: 30 } }, { name: 'report', input: { text: 'Where do they go once I have them?', question: true } }]), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu get 3 iron ingots'))
    await h.agent.whenIdle()
    await h.agent.stop()
    // Each history is stored separately; turn numbers don't repeat
    const talkTurns = h.talkHistory.get().turns
    const workTurns = h.history.get().turns
    assert.deepEqual([talkTurns.length, workTurns.length], [2, 1])
    assert.equal(new Set([...talkTurns, ...workTurns].map((x) => x.id)).size, 3)

    const again = h.restart()
    t.onTestFinished(() => again.agent.stop())
    assert.deepEqual(again.agent.status().trackedTasks, ['t1'])
    assert.equal(again.agent.linkState().waiting?.text, 'Where do they go once I have them?')
    h.talk.enqueue(reply('The products chest', [{ name: 'tell_worker', input: { text: 'Into the products chest' } }]), reply(''))
    h.llm.enqueue(reply(''))
    const talkBefore = h.talk.requests.length
    const workBefore = h.llm.requests.length
    again.agent.handleEvent(chat('Steve', 'Alu into the products chest'))
    await again.agent.whenIdle()
    // The talk line's context: what it said itself, the job it handed over and the work line's question are all
    // there; the tools the work line called aren't
    const talkSaw = JSON.stringify(again.talk.requests[talkBefore]!.messages)
    assert.ok(talkSaw.includes('OK, I will get it.') && talkSaw.includes('The work line asks') && !talkSaw.includes('go_to'))
    assert.match(again.talk.lastUserText(talkBefore), /It is waiting for your answer \(asked \d+ s ago\): Where do they go once I have them\?/)
    // The work line's context: its own turn (the task it started, the question it asked) is there; what the talk line
    // said isn't
    const workSaw = JSON.stringify(again.llm.requests[workBefore]!.messages)
    assert.ok(workSaw.includes('go_to') && workSaw.includes('Where do they go once I have them') && !workSaw.includes('OK, I will get it.'))
    assertToolPairs(again.llm.requests[workBefore]!.messages)
  })

  it("Each line compacts its own history: the talk line's threshold is its own, and the summary is about what was said and agreed; the work line's history isn't affected", async (t) => {
    const h = makeAgent({ settings: { historyTokenThreshold: 1_000_000 }, talkSettings: { historyTokenThreshold: 2000 } })
    t.onTestFinished(h.cleanup)
    const summaries: GenerateRequest[] = []
    for (let i = 0; i < 12; i++) {
      h.talk.enqueue((req) => {
        if (req.tools.length === 0) {
          summaries.push(req)
          return reply('The owner wants 3 iron ingots; passed to the work line, no result yet.')
        }
        // It speaks at length: removing the state snapshots of old turns isn't enough, so it has to be compacted into
        // a note
        return reply(`Line ${i}: ${'啊'.repeat(2500)}`)
      })
    }
    for (let i = 0; i < 6; i++) {
      h.agent.handleEvent(chat('Steve', `Alu say thing ${i}`))
      await h.agent.whenIdle()
    }
    assert.ok(summaries.length >= 1, 'the talk history was summarised')
    // The talk line has a way of writing of its own: its sections are words and agreements (who asked for what, jobs
    // given to the work line, promises), with a limit by its own threshold
    assert.match(summaries[0]!.system, /^You are writing a "handoff note" for the "talk line" of an AI player on a Minecraft server \(the GTNH modpack\)\./)
    assert.match(summaries[0]!.system, /The limit is 900 characters;/)
    for (const section of ['## Jobs and requests from the owner and others', '## What was being discussed when this stretch ended', '## Jobs handed to the work line', "## Questions from the work line and the owner's answers", '## Promises', '## Conclusions it found', '## People']) assert.ok(summaries[0]!.system.includes(`\n${section}\n`), section)
    // The text it wrote is marked as seen only by the owner on the panel (what it says in the game is calls of say
    // and whisper)
    assert.match(summaries[0]!.messages[0]!.content.map((p) => (p.type === 'text' ? p.text : '')).join(''), /\[Text it wrote \(only the owner sees it, on the panel\)\] Line 0/)
    assert.equal(h.talkHistory.get().summary, 'The owner wants 3 iron ingots; passed to the work line, no result yet.')
    assert.equal(h.history.get().summary, '')
  })
})

describe('upgrading from old data with a single line', () => {
  it('The old conversation history and what wasn\'t dealt with go to the work line, except "someone spoke", which moves to the talk line; the talk line starts with an empty history; the work line is told where that history comes from', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    // Left from before the upgrade: a history of one turn with say (history.json), and two unprocessed events in the
    // queue: a chat message and a finished task
    const old = makeAgent({ dir: tmp.dir })
    old.history.appendTurn({
      id: old.history.newTurnId(),
      startedAt: Date.now() - 3_600_000,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '[For you to handle]\nSteve says: Alu put the dirt into the chest' }] },
        { role: 'assistant', content: [{ type: 'tool_call', id: 'old1', name: 'say', input: { message: 'OK' } }] },
        { role: 'user', content: [{ type: 'tool_result', toolCallId: 'old1', content: 'Said in public chat.' }] },
      ],
    })
    await old.agent.stop()
    const state = { tracked: ['t9'], endedSeen: ['t7'], queue: [chat('Steve', 'Alu put the cobblestone in too'), taskEnded('t7', 'done', { type: 'deposit', result: { moved: 64 } })] }

    const h = makeAgent({ dir: tmp.dir, persisted: { state }, migrated: true })
    t.onTestFinished(() => h.agent.stop())
    h.talk.enqueue(reply('Received'))
    await waitFor('both lines took up their part', () => h.talk.requests.length >= 1 && h.llm.requests.length >= 1)
    await h.agent.whenIdle()

    // Talk line: it got the chat message, and its history is empty
    assert.match(todo(h.talk.lastUserText(0)), /The brain has just restarted[\s\S]*Steve says: Alu put the cobblestone in too/)
    assert.equal(h.talk.requests[0]!.messages.length, 1)
    assert.equal(/Task t7/.test(h.talk.lastUserText(0)), false)
    // Work line: the old history is its own unchanged; the end of the task is its business; the chat message didn't
    // stay there; the background explains where the history comes from
    const first = h.llm.requests[0]!.messages
    assert.ok(JSON.stringify(first).includes('Alu put the dirt into the chest') && JSON.stringify(first).includes('"name":"say"'))
    assertToolPairs(first)
    assert.match(todo(h.llm.lastUserText(0)), /Task t7 \(deposit\) finished/)
    assert.equal(todo(h.llm.lastUserText(0)).includes('put the cobblestone in too'), false)
    assert.match(h.llm.lastUserText(0), /The brain has been upgraded: "talking to people" and "operating the body" are now two separate lines, and you are the work line\./)
    // The tasks it was watching are still watched
    assert.deepEqual(h.agent.status().trackedTasks, ['t9'])
    // On disk: each line has a queue of its own, both empty now
    assert.deepEqual([h.persisted.state?.queue, h.talkPersisted.state?.queue], [[], []])
  })
})

describe('someone joins', () => {
  /** Someone joining or leaving as the body pushes it (in the form of a real bridge event). */
  const join = (h: AgentHarness, player: string, time: number, isBot = false): void =>
    h.agent.handleBridgeEvent({ seq: 1, time, event: 'player.join', data: { player, uuid: `u-${player}`, ...(isBot ? { isBot: true } : {}) } })
  const leave = (h: AgentHarness, player: string, time: number): void => h.agent.handleBridgeEvent({ seq: 1, time, event: 'player.leave', data: { player, uuid: `u-${player}` } })
  /** The "Things that need you" section of the turns for which the talk line was woken. */
  const woken = (h: AgentHarness): string[] => h.talk.requests.map((_, n) => h.talk.lastUserText(n).split('[Recent events')[0]!.split('[Current state]')[0]!)

  it('A real person joining wakes the talk line once (the event states only facts: who came in, how long since they left, how long since they last spoke); another bot joining and people leaving are only background; the same person joining again within 10 minutes is only background, and after 10 minutes wakes it again', async (t) => {
    const clock = { now: Date.now() }
    const h = makeAgent({ now: () => clock.now })
    t.onTestFinished(h.cleanup)
    const t0 = clock.now
    // The chat log has what Steve said an hour ago
    h.chatLog.add({ time: t0 - 60 * 60_000, kind: 'chat', who: 'Steve', text: 'I am off' })
    join(h, 'Steve', t0)
    await waitFor('the talk line was woken', () => h.talk.requests.length === 1)
    await h.agent.whenIdle()
    assert.match(woken(h)[0]!, /^\[For you to handle\]\n\[[\d:]+\] Steve joined the server \(they last spoke in chat 60 minutes ago\)\n/)
    assert.match(h.talk.lastUserText(0), /\[Who is talking to you\] No one spoke to you this turn\./)
    assert.equal(h.llm.requests.length, 0)

    // Another bot joining and Steve leaving: only background
    join(h, 'Robo', t0 + 10_000, true)
    clock.now = t0 + 60_000
    leave(h, 'Steve', clock.now)
    // Leaving and coming back within a minute or two: only background
    clock.now = t0 + 2 * 60_000
    join(h, 'Steve', clock.now)
    await sleep(60)
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, 1)

    // Joining again after 10 minutes (counted from the last joining that woke it): wakes it again, stating how long
    // ago he left
    clock.now = t0 + JOIN_WAKE_GAP_MS
    leave(h, 'Steve', clock.now - 30_000)
    join(h, 'Steve', clock.now)
    await waitFor('the talk line was woken again', () => h.talk.requests.length === 2)
    await h.agent.whenIdle()
    const second = h.talk.lastUserText(1)
    assert.match(woken(h)[1]!, /\] Steve joined the server \(30 seconds since they last left the server; they last spoke in chat 70 minutes ago\)\n/)
    // The events in between are visible in the background
    const background = second.split('[Recent events')[1]!.split('[Current state]')[0]!
    assert.match(background, /Robo \(another bot\) joined the server[\s\S]*Steve left the server[\s\S]*Steve joined the server/)
    // Someone else joining isn't affected by Steve
    join(h, 'Alex', clock.now + 1000)
    await waitFor('Alex woke it', () => h.talk.requests.length === 3)
  })

  it('The body went offline automatically and is brought up just because someone joined: the talk line is woken once it is online (so that it can speak when it wakes); when that takes too long it is woken anyway; when the owner took it offline by hand (not automatically) it is woken at once as usual', async (t) => {
    // Waits at most 1.5 seconds for the body to come online: once it is, wake at once (long before 1.5 seconds); only
    // when that has passed is it "didn't come online, wake anyway"
    const h = makeAgent({ joinSpawnWaitMs: 1500 })
    t.onTestFinished(h.cleanup)
    h.away.value = true
    h.agent.handleEvent({ type: 'despawned', time: Date.now(), reason: 'despawn' })
    join(h, 'Steve', Date.now())
    await sleep(120)
    assert.equal(h.talk.requests.length, 0, 'not before the body is online')
    // presence brought it online
    h.away.value = false
    h.agent.handleEvent({ type: 'spawned', time: Date.now() })
    await waitFor('the talk line was woken once the body was online', () => h.talk.requests.length === 1, 700)
    assert.match(woken(h)[0]!, /\] Steve joined the server\n/)
    assert.match(h.talk.lastUserText(0), /\] You came online/)
    await h.agent.whenIdle()

    // Coming online failed: once the wait is over, wake anyway
    h.away.value = true
    h.agent.handleEvent({ type: 'despawned', time: Date.now(), reason: 'despawn' })
    join(h, 'Alex', Date.now())
    await sleep(700)
    assert.equal(h.talk.requests.length, 1, 'still waiting for the body')
    await waitFor('woken after waiting', () => h.talk.requests.length === 2, 3000)
    assert.match(woken(h)[1]!, /\] Alex joined the server\n/)
    await h.agent.whenIdle()

    // Taken offline by the owner by hand: that isn't offline automatically and nobody will bring it online, so wake
    // at once as well (the state says it isn't online)
    h.away.value = false
    join(h, 'Herobrine', Date.now())
    await waitFor('woken at once', () => h.talk.requests.length === 3, 250)
  })
})

