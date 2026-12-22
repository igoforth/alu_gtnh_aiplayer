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

/** The owner stands at (12,64,3) facing north with the crosshair on the chest at (13,64,2). */
const POINTING = { block: { x: 12, y: 64, z: 3 }, facing: 'north', lookingAt: { x: 13, y: 64, z: 2, id: 'minecraft:chest', name: 'Chest', kind: 'container' } }

/** The "Things that need you" section of a message (up to the next section). */
function todo(text: string): string {
  return text.split('\n\n[')[0] ?? ''
}

describe('对话线说话：写的字只给主人在面板上看，在游戏里说话用 say、whisper', () => {
  /** The last sentence of the message that starts a turn ([Who is talking to you]). */
  const closing = (text: string): string => text.split('\n\n').at(-1)!

  it('被面板叫醒：它写的字就是回主人，日志里是一条 reply（不是 say），游戏里一个字都没说；最后一句写着这是主人在面板上说的', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply('我看一下', [{ name: 'get_status' }]), reply('身上有 64 个泥土'))
    h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: '你身上有什么' })
    await h.agent.whenIdle()
    assert.deepEqual(h.game.said, [])
    assert.deepEqual(h.game.callsOf('bot.command'), [])
    const log = h.log.recent(0, 200)
    assert.deepEqual(log.filter((e) => e.kind === 'reply').map((e) => [e.agent, e.step, e.who, e.text]), [['talk', 1, 'Alu', '我看一下'], ['talk', 2, 'Alu', '身上有 64 个泥土']])
    assert.deepEqual(log.filter((e) => e.kind === 'say' || e.kind === 'model_text'), [])
    assert.equal(closing(h.talk.lastUserText(0)), '[Who is talking to you] Your owner said this on the panel and can see the text you write.')
    // In a step that both wrote text and called a tool, nothing else follows the tool result (no "this was already
    // said")
    assert.deepEqual(h.talk.requests[1]!.messages.at(-1)!.content.map((p) => p.type), ['tool_result'])
    // In the chat log: the owner's sentence on the panel and its answer on the panel (not said in the game). The work
    // line can look it up
    assert.deepEqual(h.chatLog.recent().lines.map((l) => [l.kind, l.who, l.text]), [
      ['panel', 'owner (panel)', '你身上有什么'],
      ['replied', 'Alu', '我看一下'],
      ['replied', 'Alu', '身上有 64 个泥土'],
    ])
    assert.match(
      (await lineCalls(h, 'work', 'recent_chat', {})).content,
      /^3 chat line\(s\), oldest first:\n\[[\d:]+\] your owner \(control panel\): 你身上有什么\n\[[\d:]+\] you replied on the panel: 我看一下\n\[[\d:]+\] you replied on the panel: 身上有 64 个泥土$/,
    )
    // Saved in chat-log.json and still there after a restart
    h.chatLog.flush()
    await h.agent.stop()
    const again = h.restart()
    t.onTestFinished(() => again.agent.stop())
    assert.deepEqual(again.chatLog.recent().lines.map((l) => l.kind), ['panel', 'replied', 'replied'])
  })

  it('被游戏聊天叫醒、用 say 回：在公共聊天里说了（先说，再调同一步的别的工具），日志里是 say、channel public，进了聊天记录；最后一句写着要用 say 或 whisper 回', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(says('我看一下', [{ name: 'get_status' }]), says('身上有 64 个泥土'))
    h.agent.handleEvent(chat('Steve', 'Alu 你身上有什么'))
    await h.agent.whenIdle()
    assert.deepEqual(h.game.said, ['我看一下', '身上有 64 个泥土'])
    const order = h.game.calls.map((c) => c.method)
    assert.ok(order.indexOf('bot.chat') < order.lastIndexOf('bot.status'), `said before the other tool of the same step ran: ${order.join(' ')}`)
    const said = h.log.recent(0, 200).filter((e) => e.kind === 'say')
    assert.deepEqual(said.map((e) => [e.agent, e.step, e.who, e.channel, e.to, e.text]), [['talk', 1, 'Alu', 'public', undefined, '我看一下'], ['talk', 2, 'Alu', 'public', undefined, '身上有 64 个泥土']])
    assert.equal(h.talk.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result' && p.content.startsWith('Said'))?.type, 'tool_result')
    assert.equal(closing(h.talk.lastUserText(0)), '[Who is talking to you] Steve spoke to you in the game chat. To answer them, use say (everyone sees it) or whisper (only that person sees it); they cannot see text you only write.')
    assert.deepEqual(h.chatLog.recent().lines.map((l) => [l.kind, l.who, l.text]), [
      ['chat', 'Steve', 'Alu 你身上有什么'],
      ['said', 'Alu', '我看一下'],
      ['said', 'Alu', '身上有 64 个泥土'],
    ])
  })

  it('被游戏聊天叫醒却只写了字：游戏里没说；日志里看得出它只写了字（一条 reply，没有 say）', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply('身上有 64 个泥土'))
    h.agent.handleEvent(chat('Steve', 'Alu 你身上有什么'))
    await h.agent.whenIdle()
    assert.deepEqual(h.game.said, [])
    assert.deepEqual(h.log.recent(0, 200).filter((e) => e.kind === 'reply' || e.kind === 'say').map((e) => [e.kind, e.text]), [['reply', '身上有 64 个泥土']])
    // In the chat log that sentence is "replied on the panel", not "said"
    assert.deepEqual(h.chatLog.recent().lines.map((l) => [l.kind, l.text]), [['chat', 'Alu 你身上有什么'], ['replied', '身上有 64 个泥土']])
  })

  it('几个人一起叫醒它：游戏里说的、悄悄说的、面板上说的各写一句；没有人说话的一轮（干活线停下来了）写着游戏里的人看不到它写的字', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    h.agent.handleEvent(chat('Bob', 'Alu 也帮我看看'))
    h.agent.handleEvent({ type: 'whisper', time: Date.now(), from: 'Eve', message: '偷偷问一句' })
    h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: '先别理他们' })
    await h.agent.whenIdle()
    assert.equal(
      closing(h.talk.lastUserText(0)),
      '[谁在跟你说话] Steve、Bob 是在游戏聊天里对你说的；要回他们得用 say（所有人都看到）或 whisper（只有那个人看到），只写字他们看不到。 Eve 是在游戏里悄悄对你说的；要回他得用 whisper 或 say，只写字他看不到。 面板上那句是主人说的，你写的字他看得到。',
    )
    h.llm.enqueue(reply('挖完了'))
    h.agent.handleEvent(told('挖个坑', []))
    await h.agent.whenIdle()
    assert.equal(closing(h.talk.lastUserText(h.talk.requests.length - 1)), '[Who is talking to you] No one spoke to you this turn. Only your owner, on the panel, sees the text you write; people in the game do not. To speak in the game, use say or whisper.')
  })

  it('它查东西的时候游戏里有人说了一句：接在工具结果后面的那段也以“谁在跟你说话”结尾', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    const status = h.game.handlers['bot.status']!
    let asked = 0
    h.game.handlers['bot.status'] = (p) => {
      // The 1st is the state snapshot at the start of this turn, the 2nd its own get_status: Steve says something at
      // that moment
      if (++asked === 2) h.agent.handleEvent(chat('Steve', 'Alu 顺便看看铁'))
      return status(p)
    }
    h.talk.enqueue(reply('', [{ name: 'get_status' }]), reply(''))
    h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: '看看背包' })
    await h.agent.whenIdle()
    assert.match(h.talk.lastUserText(1), /Steve 说：Alu 顺便看看铁\n\n\[谁在跟你说话\] Steve 是在游戏聊天里对你说的；要回他得用 say（所有人都看到）或 whisper（只有那个人看到），只写字他看不到。$/)
  })

  it('say 的结果照实：分成几行、截了尾、丢了几行、一行都没排进去（不算说过）、身体不在线；markdown 记号去掉，开头的 / 不会被当成指令', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    const replies: unknown[] = [{ lines: 10, cutChars: 250 }, { lines: 1, droppedLines: 2 }, { lines: 0, droppedLines: 3 }, { lines: 1 }, { lines: 1 }]
    h.game.handlers['bot.chat'] = () => replies.shift() ?? {}
    assert.deepEqual(await lineCalls(h, 'talk', 'say', { text: '长'.repeat(1250) }), {
      content: 'Said in public chat, as 10 lines of at most 100 characters, going out about one a second. The last 250 characters were cut off: one say holds at most 1000. Say the rest in another say.',
      isError: false,
    })
    assert.deepEqual(await lineCalls(h, 'talk', 'say', { text: '第二段' }), { content: 'Said in public chat. The last 2 line(s) were not sent: too many chat lines of yours were still waiting to go out.', isError: false })
    assert.deepEqual(await lineCalls(h, 'talk', 'say', { text: '第三段' }), {
      content: 'Nothing was said: its 3 line(s) could not be queued, because too many chat lines of yours are still waiting to go out. Say it again in a few seconds.',
      isError: true,
    })
    const said = h.log.recent(0, 200).filter((e) => e.kind === 'say')
    assert.deepEqual(said.map((e) => [e.text.length, e.sent]), [[1000, { lines: 10, cutChars: 250 }], [3, { lines: 1, droppedLines: 2 }]])
    assert.match(said[0]!.detail ?? '', /最后 250 个字被截掉了/)
    // The 250 characters that were cut don't count as said: log and chat log both have the 1000 that were really sent
    assert.deepEqual(h.chatLog.recent().lines.filter((l) => l.kind === 'said').map((l) => l.text.length), [1000, 3])
    await lineCalls(h, 'talk', 'say', { text: '**铁锭**够了：\n- `minecraft:iron_ingot` 3 个\n- 2*3*4 = 24\n### 就这些' })
    await lineCalls(h, 'talk', 'say', { text: '/op Steve' })
    assert.deepEqual(h.game.said.slice(-2), ['铁锭够了： minecraft:iron_ingot 3 个 2*3*4 = 24 就这些', 'op Steve'])
    assert.deepEqual(h.game.callsOf('bot.command'), [])
    h.game.handlers['bot.chat'] = () => {
      throw new BridgeError('offline', 'bot Alu is not online')
    }
    const offline = await lineCalls(h, 'talk', 'say', { text: '我在' })
    assert.equal(offline.isError, true)
    assert.match(offline.content, /offline: bot Alu is not online/)
    assert.equal(h.log.recent(0, 200).filter((e) => e.kind === 'say').length, 4)
  })

  it('悄悄话用 whisper：日志里是 say、channel whisper，text 只有原话，发给谁在 to 里；干活线调 say、whisper 都不归它', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.game.handlers['bot.command'] = () => ({ output: ['You whisper to Steve: 箱子在 30 64 30'] })
    assert.deepEqual(await lineCalls(h, 'talk', 'whisper', { player: 'Steve', message: '箱子在 30 64 30' }), { content: 'Whisper sent.', isError: false })
    assert.deepEqual(h.game.callsOf('bot.command'), [{ bot: 'Alu', command: 'tell Steve 箱子在 30 64 30' }])
    const said = h.log.recent(0, 200).filter((e) => e.kind === 'say')
    assert.deepEqual(said.map((e) => [e.channel, e.to, e.text]), [['whisper', 'Steve', '箱子在 30 64 30']])
    assert.ok(h.chatLog.recent().lines.some((l) => l.kind === 'whispered' && l.to === 'Steve' && l.text === '箱子在 30 64 30'))
    assert.deepEqual(h.game.said, [])
    // Looking through its own log shows that it was a whisper and to whom
    assert.match((await lineCalls(h, 'talk', 'read_log', { kinds: ['said'] })).content, /· say Alu \(whisper to Steve\): 箱子在 30 64 30/)
    const notMine = 'Not done: "say" is not yours. The worker line does not speak to players; the talk line does. Tell it in the text that ends your turn, or with report (a plain report waits until the talk line is next woken; question: true wakes it), and it decides what to say to whom.'
    assert.deepEqual(await lineCalls(h, 'work', 'say', { text: '石砖不够' }), { content: notMine, isError: true })
    assert.deepEqual(h.game.said, [])
  })

  it('不会自己叫醒自己、两个 bot 不会互相套娃：它 say 出去的话回到大脑不叫醒它；另一个 bot 叫它的名字不叫醒它；另一个 bot 进服、有人离开只作背景', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(says('在的'))
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    await h.agent.whenIdle()
    const calls = h.talk.requests.length
    // The body pushes what it said itself back as chat
    h.agent.handleBridgeEvent({ seq: 1, time: Date.now(), event: 'chat', data: { player: 'Alu', message: '在的' } })
    // Another bot addresses it in public chat
    h.agent.handleBridgeEvent({ seq: 2, time: Date.now(), event: 'chat', data: { player: 'Robo', message: 'Alu 你好呀', isBot: true } })
    h.agent.handleBridgeEvent({ seq: 3, time: Date.now(), event: 'player.join', data: { player: 'Bob', isBot: true } })
    h.agent.handleBridgeEvent({ seq: 4, time: Date.now(), event: 'player.leave', data: { player: 'Bob' } })
    await sleep(100)
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, calls)
    assert.equal(h.llm.requests.length, 0)
    // In the next turn it sees these in the background (without repeating what it said itself)
    h.agent.handleEvent(chat('Steve', 'Alu 刚才谁来了'))
    await h.agent.whenIdle()
    const background = h.talk.lastUserText(h.talk.requests.length - 1).split('[最近发生的事')[1]?.split('[Current state]')[0] ?? ''
    assert.match(background, /Robo（另一个 bot） 说：Alu 你好呀/)
    assert.match(background, /Bob（另一个 bot） 进入了服务器[\s\S]*Bob 离开了服务器/)
    assert.equal(background.includes('在的'), false)
  })

  it('程序替它说的那句（模型接口出错）：这一轮是面板上叫醒的只写在面板上（reply），游戏里的人叫醒的才在游戏里说（say、channel public）；两处各自限频', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(llmDown())
    h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: '你在吗' })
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

  it('大脑升级以后头一回：历史里有以前的轮（那时写的字就是说出去的话），对话线下一轮在背景里被告知一次；之后、重启以后都不再说；写交接记录时以前那些字标成说出去的话', async (t) => {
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
        { role: 'assistant', content: [{ type: 'text', text: `在的在的${'。'.repeat(4000)}` }] },
      ],
    })
    h.talkPersisted.state = { tracked: [], endedSeen: [], queue: [] }
    const again = h.restart()
    t.onTestFinished(() => again.agent.stop())
    assert.ok(again.log.recent(0, 50).some((e) => e.kind === 'info' && e.text.startsWith('大脑升级：从这次启动起，对话线写的字不再说进游戏聊天')))
    const summaries: string[] = []
    again.talk.auto = (_seen, req) => {
      if (req.tools.length > 0) return reply(`写给主人看的：${'字'.repeat(4000)}`)
      summaries.push(req.messages.map((m) => m.content.map((p) => (p.type === 'text' ? p.text : '')).join('')).join('\n'))
      return reply('记录')
    }
    again.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Are you there' })
    await again.agent.whenIdle()
    const background = (n: number) => again.talk.lastUserText(n).split('[最近发生的事')[1]?.split('[Current state]')[0] ?? ''
    assert.ok(background(0).includes(translated(TEXT_NOT_SAID_NOTE)))
    assert.equal(again.talkPersisted.state?.textNotSaidTold, true)
    again.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Still there?' })
    await again.agent.whenIdle()
    assert.equal(background(again.talk.requests.filter((r) => r.tools.length > 0).length - 1).includes('大脑升级了'), false)
    // When the handoff note is written, the text of that earlier turn is "said in public chat" and that from after
    // the upgrade is "written"
    for (const words of ['One more thing', '又一句', '最后一句']) {
      again.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: words })
      await again.agent.whenIdle()
    }
    assert.ok(summaries.length >= 2, 'the talk history was summarised')
    assert.match(summaries.join('\n'), /\[它在公共聊天里说的话\] 在的在的/)
    assert.match(summaries.join('\n'), /\[它写的字（只有主人在面板上看得到）\] 写给主人看的/)
    assert.equal(/\[它在公共聊天里说的话\] 写给主人看的/.test(summaries.join('\n')), false)
    // Restarted again: it isn't told again, and the log entry isn't written again
    await again.agent.stop()
    const third = h.restart()
    t.onTestFinished(() => third.agent.stop())
    assert.equal(third.log.recent(0, 50).some((e) => e.text.startsWith('大脑升级：从这次启动起，对话线写的字')), false)
    const before = third.talk.requests.length
    third.talk.auto = undefined
    third.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Are you there' })
    await third.agent.whenIdle()
    assert.equal(third.talk.lastUserText(before).includes('大脑升级了'), false)
  })

  it('没有以前的数据（头一回启动）：不说大脑升级了', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.agent.handleEvent({ type: 'panel_command', time: Date.now(), text: 'Are you there' })
    await h.agent.whenIdle()
    assert.equal(h.talk.lastUserText(0).includes('大脑升级了'), false)
    assert.equal(h.log.recent(0, 50).some((e) => e.text.startsWith('大脑升级：从这次启动起，对话线写的字')), false)
  })
})

describe('对话线把事交给干活线', () => {
  it('主人指着一个箱子说“把这个拆了”：对话线同一步里应一声并交出去；干活线拿到的是主人的原话和他指着的坐标，不是对话线的转述', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // The talk line deliberately relays it vaguely and without coordinates: the work line has to know which one from
    // the original words attached
    h.talk.enqueue(says('好，我去拆。', [{ id: 'tell', name: 'tell_worker', input: { text: '把主人指的那个东西拆掉' } }]), reply(''))
    const at = Date.now()
    h.agent.handleEvent({ ...chat('Steve', 'Alu 把这个拆了', at), speaker: POINTING })
    await h.agent.whenIdle()

    // The answer took only one model call of the talk line, and it was said before the job was handed over
    assert.deepEqual(h.game.said, ['好，我去拆。'])
    assert.equal(h.talk.requests.length, 2)
    // The work line is woken, and this is what it sees: a sentence by the talk line + the original words, position
    // and pointing attached by the program
    assert.equal(h.llm.requests.length, 1)
    const clock = new Date(at).toTimeString().slice(0, 8)
    assert.equal(
      todo(h.llm.lastUserText(0)).split('\n').slice(1).join('\n'),
      [
        `[${clock}] 对话线交给你的（这一句是它写的）：把主人指的那个东西拆掉`.replace(clock, todo(h.llm.lastUserText(0)).slice(11, 19)),
        '  What was said at the time (attached verbatim by the program, not retold; in brackets, where the speaker stood and what they pointed at):',
        `    [${clock}] Steve 说：Alu 把这个拆了`,
        '      （Steve 站在 (12,64,3) 面朝北，指着 Chest (13,64,2)［容器］）',
      ].join('\n'),
    )
    // The talk line knows from the tool result that it was handed over and what was attached
    const result = h.talk.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result' && p.toolCallId === 'tell')!
    assert.equal(
      result.type === 'tool_result' ? result.content : '',
      'Handed to the worker. The worker was idle and starts on it now. Attached as they were said: 1 line(s) from the people who woke you this turn, with where they stood and what they pointed at. When a task or routine it started ends, the worker is woken by itself and carries on; nothing has to remind it. What it reports or asks, and what it leaves when it has stopped, come to you as events.',
    )
    // In the panel's log this exchange is a relay: who handed it to whom and how many original sentences were
    // attached, with the full text in the details
    const relay = relays(h, 'tell')
    assert.equal(relay.length, 1)
    assert.deepEqual([relay[0]!.agent, relay[0]!.step, relay[0]!.relay, relay[0]!.text], ['talk', 1, { type: 'tell', from: 'talk', to: 'work', quotes: 1 }, '对话线 → 干活线：把主人指的那个东西拆掉'])
    assert.match(relay[0]!.detail ?? '', /Steve 说：Alu 把这个拆了\n {6}（Steve 站在 \(12,64,3\) 面朝北，指着 Chest \(13,64,2\)［容器］）/)
    // What players say goes only to the talk line: the work line didn't receive that chat message separately
    assert.equal(h.llm.lastUserText(0).split('Alu 把这个拆了').length - 1, 1)
  })

  it('同一轮里再交一件事：原话不重复附；中途主人又说了一句，下一次交事附的是新的那句；没有人说话的那一轮（它自己的决定）写明没有附', async (t) => {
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
      reply('OK', [{ name: 'tell_worker', input: { text: '去仓库拿铁' } }, { name: 'tell_worker', input: { text: '拿完放进箱子' } }]),
      reply('', [{ name: 'get_status' }]),
      reply('', [{ name: 'tell_worker', input: { text: '再带点煤' } }]),
      reply(''),
    )
    h.agent.handleEvent(chat('Steve', 'Alu 去仓库拿点铁放箱子里'))
    await waitFor('the worker got all three', () => relays(h, 'tell').length === 3)
    await h.agent.whenIdle()
    assert.deepEqual(relays(h, 'tell').map((e) => e.relay!.quotes), [1, 0, 1])
    const seen = h.llm.requests.map((_, n) => h.llm.lastUserText(n)).join('\n')
    assert.match(seen, /拿完放进箱子\n {2}（这一轮里的人的原话已经随上一条附过，这里不重复。）/)
    assert.match(seen, /对话线交给你的（这一句是它写的）：再带点煤\n {2}当时的原话（[^\n]*\n {4}\[[\d:]+\] Steve 说：顺便带点煤/)
    assert.equal(seen.split('Steve 说：Alu 去仓库拿点铁放箱子里').length - 1, 1)

    // A reminder comes due and wakes the talk line (nobody spoke), and it decides on its own to hand over a job
    h.talk.enqueue(reply('', [{ name: 'tell_worker', input: { text: '去看看作物熟了没' } }]), reply(''))
    const before = h.llm.requests.length
    h.agent.handleEvent({ type: 'reminder', time: Date.now(), note: '看作物' })
    await h.agent.whenIdle()
    assert.match(h.llm.lastUserText(before), /对话线交给你的（这一句是它写的）：去看看作物熟了没\n {2}（这次没有附原话：对话线这一轮不是被谁说的话叫醒的，是它自己的决定。）/)
    assert.match(h.talk.lastUserText(h.talk.requests.length - 1), /Nothing was attached: no one spoke to you this turn\./)
  })

  it('干活线把料放进机器就走，给自己定了个提醒：到点叫醒的是干活线，带着它写的那句话，对话线不知道这回事；对话线定的照旧叫醒对话线；各自的状态里只列自己定的', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // The work line sets one for 4 minutes, the talk line one for 30 minutes
    h.llm.enqueue(reply('', [{ name: 'set_reminder', input: { minutes: 4, note: '去压模机取 4 根柄和模头' } }]), reply(''))
    h.agent.handleEvent(told('压 4 根柄'))
    await h.agent.whenIdle()
    h.talk.enqueue(reply('', [{ name: 'set_reminder', input: { minutes: 30, note: '问问 Steve 柄够不够' } }]), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu 半小时后问我一声'))
    await h.agent.whenIdle()
    assert.deepEqual(h.reminders.map((r) => [r.note, r.line, Math.round((r.dueAt - Date.now()) / 60_000)]), [['去压模机取 4 根柄和模头', 'work', 4], ['问问 Steve 柄够不够', 'talk', 30]])

    // The one set by the work line comes due
    const [workBefore, talkBefore] = [h.llm.requests.length, h.talk.requests.length]
    h.llm.enqueue(reply(''))
    h.agent.handleEvent({ type: 'reminder', time: Date.now(), note: '去压模机取 4 根柄和模头', line: 'work' })
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.requests.length - workBefore, h.talk.requests.length - talkBefore], [1, 0])
    const woken = h.llm.lastUserText(workBefore)
    assert.match(woken, /你给自己定的提醒到点了：去压模机取 4 根柄和模头/)
    // Its state lists the one it set itself and not the talk line's
    assert.match(woken, /Pending reminders: \d 分钟后「去压模机取 4 根柄和模头」\n/)
    assert.doesNotMatch(woken, /问问 Steve/)

    // The one set by the talk line comes due: the talk line is woken, and the state lists its own
    h.talk.enqueue(reply(''))
    h.agent.handleEvent({ type: 'reminder', time: Date.now(), note: '问问 Steve 柄够不够', line: 'talk' })
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.requests.length - workBefore, h.talk.requests.length - talkBefore], [1, 1])
    const talkWoken = h.talk.lastUserText(h.talk.requests.length - 1)
    assert.match(talkWoken, /你给自己定的提醒到点了：问问 Steve 柄够不够/)
    assert.match(talkWoken, /Pending reminders: \d+ 分钟后「问问 Steve 柄够不够」\n/)
    assert.doesNotMatch(talkWoken, /去压模机取/)
  })

  it('干活线正连着做一串事时主人说话：对话线只用一次模型调用就回了话，干活线那一轮不受影响，那句话也没有进它的上下文', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // Work line: step 1 checks the state, and the model call of step 2 doesn't return (it is thinking)
    const thinking = held()
    h.llm.enqueue(reply('', [{ name: 'get_status' }]), thinking.script, reply('', [{ name: 'go_to', input: { x: 5, y: 64, z: 5 } }]), reply(''), reply('搬完了'))
    h.agent.handleEvent(told('Move the cobblestone into the chest'))
    await waitFor('the worker is thinking about step 2', thinking.started)
    const turn = h.agent.state('work').turn!.id

    h.talk.enqueue(says('35 个空格'))
    const asked = Date.now()
    h.agent.handleEvent(chat('Steve', 'Alu 你身上还有几个空格'))
    await waitFor('the talk line answered', () => h.game.said.length === 1)
    // At the moment of the answer the work line is still thinking about the same step: it wasn't interrupted, and
    // nothing queues there. The sentence was said in the talk line's first model call
    assert.deepEqual(h.game.said, ['35 个空格'])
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
    assert.deepEqual(sentToTalk(h), ['搬完了'])
    assert.equal(JSON.stringify(h.llm.requests).includes('几个空格'), false)
    assert.equal(h.history.get().turns.length, 2)
  })

  it('对话线带的话在干活线的下一步就看到（接在工具结果后面），不用等它这一轮结束', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    const status = h.game.handlers['bot.status']!
    let asked = 0
    h.game.handlers['bot.status'] = (p) => {
      // The 1st is the state snapshot at the start of the work line's turn, the 2nd its own get_status: the talk line
      // passes on a message at that moment
      if (++asked === 2) h.agent.handleEvent(told('改成放到左边的箱子', [chat('Steve', 'Alu 放左边那个箱子')]))
      return status(p)
    }
    h.llm.enqueue(reply('', [{ name: 'get_status' }]), reply('知道了，放左边'))
    h.agent.handleEvent(told('Move the cobblestone into the chest'))
    await h.agent.whenIdle()
    const second = h.llm.requests[1]!.messages.at(-1)!
    assert.deepEqual(second.content.map((p) => p.type), ['tool_result', 'text'])
    assert.match(h.llm.lastUserText(1), /\[需要你处理的事（你做上一步的时候新到的）\]\n\[[\d:]+\] 对话线交给你的（这一句是它写的）：改成放到左边的箱子\n[^\n]*\n {4}\[[\d:]+\] Steve 说：Alu 放左边那个箱子/)
    assert.equal(h.llm.requests.length, 2)
    assert.equal(h.history.get().turns.length, 1)
  })
})

describe('叫停', () => {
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

  it('主人说“停”：stop_work 一次调用，身体的任务和例程都取消，干活线正在想的那一步被打断；之后它不会自己接着干，直到有新的交代，那时它看得到自己是被叫停的、原话是什么', async (t) => {
    const h = withRoutines(t)
    // Work line: it started a routine that walks back and forth (which started task t1), then took another job and is
    // thinking about step 2
    h.llm.enqueue(reply('', [{ name: 'start_routine', input: { code: `await tool('go_to', { x: 50, z: 50 }); await tool('go_to', { x: 0, z: 0 }); return 'back'`, name: '来回走' } }]), reply(''))
    h.agent.handleEvent(told('来回走一趟'))
    await waitFor('the routine started its first task', () => h.game.callsOf('task.start').length === 1)
    await h.agent.whenIdle()
    const thinking = held()
    h.llm.enqueue(reply('', [{ id: 'look', name: 'get_status' }]), thinking.script)
    // Another message arrives while it checks the state: it is already part of step 2, which it is thinking about (it
    // hasn't seen it yet)
    const status = h.game.handlers['bot.status']!
    let asked = 0
    h.game.handlers['bot.status'] = (p) => {
      if (++asked === 2) h.agent.handleEvent(told('箱子看完顺手关上'))
      return status(p)
    }
    h.agent.handleEvent(told('顺便看看箱子里有什么'))
    await waitFor('the worker is thinking about step 2', thinking.started)
    assert.match(h.llm.lastUserText(h.llm.requests.length - 1), /你做上一步的时候新到的[\s\S]*箱子看完顺手关上/)
    // Another job has just arrived and queues, not dealt with yet
    h.agent.handleEvent(told('再去挖点土'))
    const turn = h.agent.state('work').turn!.id
    const workCalls = h.llm.requests.length

    h.talk.enqueue(reply('停了', [{ id: 'stop', name: 'stop_work', input: { reason: '主人让停' } }]), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu 停！别走了'))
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
    assert.match(interrupted.text, /^第 2 步：想到一半被叫停了（\d+\.\d 秒）$/)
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
    assert.match(relay[0]!.text, new RegExp(`^对话线 → 干活线：停（主人让停）。打断了干活线的第 ${turn} 轮（第 2 步），停掉例程 r1，取消了 1 个身体任务，放下了 2 件它还没处理的事。$`))
    // The step done in the interrupted turn stays in its history, stating that it stopped here; tool calls and
    // results are still in pairs
    const turns = h.history.get().turns
    assertToolPairs(turns.flatMap((x) => x.messages))
    assert.match(JSON.stringify(turns.at(-1)!.messages.at(-1)), /这一轮在这里被叫停了：身体的任务和例程都已经取消/)

    // It only goes on when told something new: then it sees that it was halted (the reason, the owner's original
    // words), where the routine stopped, and which matter it hadn't looked at
    h.llm.enqueue(reply(''))
    h.agent.handleEvent(told('现在去仓库'))
    await h.agent.whenIdle()
    const next = h.llm.lastUserText(workCalls)
    assert.match(todo(next), /对话线交给你的（这一句是它写的）：现在去仓库/)
    const background = next.slice(next.indexOf('[最近发生的事'))
    assert.match(background, /你被叫停了（对话线叫的）：主人让停\n {2}身体的任务队列和例程都已经取消，你当时正在想的那一步被打断，还没处理的事也放下了。这条只是告诉你发生了什么，不需要为它做任何事；之后要做什么等新的交代。\n {2}当时的原话（[^\n]*\n {4}\[[\d:]+\] Steve 说：Alu 停！别走了/)
    assert.match(background, /被叫停时你的例程还在跑，已经一起停下/)
    assert.match(background, /对话线交给你的（这一句是它写的）：再去挖点土/)
    // The message that was part of the interrupted step, and that it never got to see, is in the background as well
    // and isn't done again as a new job
    assert.match(background, /对话线交给你的（这一句是它写的）：箱子看完顺手关上/)
    assert.equal(/再去挖点土|箱子看完顺手关上/.test(todo(next)), false)
    assert.equal(JSON.stringify(h.history.get().turns.at(-2)).includes('箱子看完顺手关上'), false)
  })

  it('它一步都还没想完就被叫停：那件事不重做，留作背景；被叫停时它这一步里还没执行的工具不再执行', async (t) => {
    const h = withRoutines(t)
    const first = held()
    h.llm.enqueue(first.script)
    h.agent.handleEvent(told('去挖 100 个圆石'))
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
    h.agent.handleEvent(told('先看看再过去'))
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
    assert.match(h.llm.lastUserText(2).slice(h.llm.lastUserText(2).indexOf('[最近发生的事')), /You were stopped \(your owner pressed stop on the panel\)\./)
    // The job it didn't get to think about at all: it is in the background of the next turn (the "look first, then go
    // there" one above), before "You were halted"
    const background = h.llm.lastUserText(1).slice(h.llm.lastUserText(1).indexOf('[最近发生的事'))
    assert.ok(background.indexOf('去挖 100 个圆石') >= 0 && background.indexOf('去挖 100 个圆石') < background.indexOf('你被叫停了（主人在控制面板上按的停止）'))
  })

  it('面板上的总停止和 stop_work 是同一件事；身体没连上、任务取消不了时照实说没取消成', async (t) => {
    const h = withRoutines(t)
    h.llm.enqueue(reply('', [{ name: 'go_to', input: { x: 9, y: 64, z: 9 } }]), reply(''))
    h.agent.handleEvent(told('过去'))
    await h.agent.whenIdle()
    const res = await h.agent.stopWork('手滑了', 'panel')
    assert.deepEqual(res, { tasks: ['t1'], dropped: 0, helpers: [] })
    const relay = relays(h, 'stop')[0]!
    assert.deepEqual([relay.agent, relay.relay, relay.text], [undefined, { type: 'stop', from: 'panel', to: 'work', quotes: 0 }, '面板 → 干活线：停（手滑了）。干活线当时空闲，取消了 1 个身体任务。'])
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
    const told2 = await lineCalls(h, 'talk', 'stop_work', {}, 'Alu 停')
    assert.match(told2.content, /^Stopped in part\. The worker was idle \(no turn was running\)\. No routine was running\. The body's tasks could NOT be canceled: offline: bot Alu is not online\. They may still be running\./)
  })
})

describe('干活线汇报和提问', () => {
  it('干活线提问 → 对话线答不了就问主人 → 主人回答 → 对话线带话 → 干活线接着干；它自己答得了的直接带话答', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // The lines go back and forth several times, in no fixed order: both fake models answer by "what was seen in this
    // step".
    // Talk line: the owner's words → answer and hand over; "which chest" it knows itself and answers directly;
    // "whether to use the lathe" it can't answer, so it asks the owner, and passes the answer on.
    h.talk.auto = (seen) => {
      if (/Steve 说：Alu 行，用车床/.test(seen)) return says('OK', [{ name: 'tell_worker', input: { text: '主人同意用车床' } }])
      if (/干活线提问[^\n]*模头/.test(seen)) return says('模头（杆）没库存也没配方，改用车床做钢杆行吗？')
      if (/干活线提问[^\n]*放哪个箱子/.test(seen)) return reply('', [{ name: 'tell_worker', input: { text: '放 (30,64,30) 的箱子，记忆里写着那是成品箱' } }])
      if (/Steve 说：Alu 做一个直升机桨叶/.test(seen)) return says('好，我去做。', [{ name: 'tell_worker', input: { text: '做一个直升机桨叶' } }])
      return undefined
    }
    // Work line: on taking the job it first asks where to put things; knowing that, it finds that there is no die and
    // asks again; once the owner agrees to the lathe, it sets off
    h.llm.auto = (seen) => {
      if (/主人同意用车床/.test(seen)) return reply('', [{ name: 'go_to', input: { x: 30, y: 64, z: 30 } }])
      if (/放 \(30,64,30\) 的箱子/.test(seen)) return reply('', [{ name: 'report', input: { text: '模头（杆）没有库存也没有配方。查到的链：桨叶 ← 钢杆 ← 压模机(模头（杆）)。要不要改用车床做钢杆？', question: true } }])
      if (/对话线交给你的[^\n]*做一个直升机桨叶/.test(seen)) return reply('', [{ name: 'report', input: { text: '做好的桨叶放哪个箱子？', question: true } }])
      return undefined
    }
    h.agent.handleEvent(chat('Steve', 'Alu 做一个直升机桨叶'))
    await waitFor('the worker asked both questions', () => relays(h, 'question').length === 2)
    await h.agent.whenIdle()

    const workSaw = h.llm.requests.map((_, n) => h.llm.lastUserText(n))
    const talkSaw = h.talk.requests.map((_, n) => h.talk.lastUserText(n))
    // The work line knows from the tool result that the question was sent and how the answer will come back
    assert.ok(workSaw.some((text) => /^Sent to the talk line as a question\. The answer comes back as a message from the talk line: at your next step if you are still working, or by waking you if your turn has ended\./.test(text)))
    // The talk line answered the first question itself: the message says that no original words are attached this
    // time (the owner didn't say it, it was its own decision)
    assert.ok(talkSaw.some((text) => /干活线提问（它在等回答，用 tell_worker 带话给它）：做好的桨叶放哪个箱子？/.test(text)))
    assert.ok(workSaw.some((text) => /对话线交给你的（这一句是它写的）：放 \(30,64,30\) 的箱子，记忆里写着那是成品箱\n {2}（这次没有附原话：对话线这一轮不是被谁说的话叫醒的，是它自己的决定。）/.test(text)))
    // It can't answer the second question: it asked the owner in the game (say), while the work line waits for the
    // answer and hasn't set off
    assert.deepEqual(h.game.said.slice(0, 2), ['好，我去做。', '模头（杆）没库存也没配方，改用车床做钢杆行吗？'])
    assert.equal(h.agent.linkState().waiting?.text.startsWith('模头（杆）没有库存也没有配方。'), true)
    assert.equal(h.game.callsOf('task.start').length, 0)
    assert.equal(h.agent.state('work').turn, null)

    // The owner answers → the talk line passes it on → the work line goes on
    const before = h.llm.requests.length
    const talkBefore = h.talk.requests.length
    h.agent.handleEvent(chat('Steve', 'Alu 行，用车床'))
    await h.agent.whenIdle()
    // In the turn for which the owner's sentence woke the talk line, the state says what the work line is waiting for
    assert.match(h.talk.lastUserText(talkBefore), /干活线：空闲，没有在想（上一轮（第 \d+ 轮）\d+ 秒前结束）；身体上没有它开的任务，也没有例程在跑。\n {2}它在等你回答（\d+ 秒前问的）：模头（杆）没有库存也没有配方。/)
    assert.match(h.llm.lastUserText(before), /对话线交给你的（这一句是它写的）：主人同意用车床\n[^\n]*\n {4}\[[\d:]+\] Steve 说：Alu 行，用车床/)
    assert.equal(h.game.callsOf('task.start').length, 1)
    assert.equal(h.agent.linkState().waiting, undefined)
    // The work line's context is continuous: the turn in which it goes on shows the question it had asked
    assert.ok(JSON.stringify(h.llm.requests[before]!.messages).includes('要不要改用车床做钢杆'))
    // The exchanges in the log, in order: handing over, question, message (answered by itself), question, message
    // (the owner's answer)
    assert.deepEqual(relays(h).map((e) => `${e.relay!.from}:${e.relay!.type}:${e.relay!.quotes ?? ''}`), ['talk:tell:1', 'work:question:', 'talk:tell:0', 'work:question:', 'talk:tell:1'])
  })

  // From production (the night of 2026-11-12): the work line reported twice for every patch of floor it laid, each
  // report woke the talk line, and it answered in public chat with "Good, go on." or "1153 blocks in total.",
  // one sentence every half minute for five minutes. An ordinary report waits for no answer and is only background;
  // one that needs an answer has question
  it('中途的普通汇报不结束干活线这一轮，也不叫醒对话线（它下次醒来在背景里看到）；一轮结束留下的文字才叫醒它；干活线直接调 say 会被告知这不归它', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.llm.enqueue(
      reply('', [{ id: 'r', name: 'report', input: { text: '箱子里只有 25 块石砖，还差 15 块，我先去挖。' } }, { id: 's', name: 'say', input: { message: '石砖不够' } }]),
      reply('', [{ name: 'get_status' }]),
      reply('挖够了，40 块石砖都在箱子里。'),
    )
    h.agent.handleEvent(told('盖小屋'))
    await h.agent.whenIdle()
    assert.equal(h.llm.requests.length, 3)
    assert.deepEqual(sentToTalk(h), ['箱子里只有 25 块石砖，还差 15 块，我先去挖。', '挖够了，40 块石砖都在箱子里。'])
    assert.deepEqual(relays(h).map((e) => [e.agent, e.relay!.type, e.step, e.text]), [
      ['work', 'report', 1, '干活线 → 对话线（汇报，只作背景，没有叫醒它）：箱子里只有 25 块石砖，还差 15 块，我先去挖。'],
      ['work', 'result', 3, '干活线 → 对话线（停下来了，留下的话）：挖够了，40 块石砖都在箱子里。'],
    ])
    const results = h.llm.requests[1]!.messages.at(-1)!.content.filter((p) => p.type === 'tool_result')
    assert.deepEqual(results.map((r) => [r.content, r.isError ?? false]), [
      ['Sent. It does not wake the talk line: it reads this the next time it is woken (someone speaks to it, you ask a question, you stop and leave a note). When you need an answer, send a question.', false],
      ['Not done: "say" is not yours. The worker line does not speak to players; the talk line does. Tell it in the text that ends your turn, or with report (a plain report waits until the talk line is next woken; question: true wakes it), and it decides what to say to whom.', true],
    ])
    assert.deepEqual(h.game.said, [])
    // The talk line woke only once (when the work line stopped): the reports are in the background, and what it left
    // is under "Things that need you"
    assert.equal(h.talk.requests.length, 1)
    const opening = h.talk.lastUserText(0)
    assert.match(todo(opening), /干活线停下来了（身体上没有它开的任务，也没有例程在跑），它留下的话：挖够了，40 块石砖都在箱子里。/)
    assert.equal(todo(opening).includes('还差 15 块'), false)
    assert.match(opening.split('[最近发生的事')[1] ?? '', /干活线汇报：箱子里只有 25 块石砖，还差 15 块，我先去挖。/)
  })

  it('干活线能读最近的聊天记录（只读）：更早那句带着指向的话它自己查得到', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(says('哪个？是你指着的那个箱子吗'))
    h.agent.handleEvent({ ...chat('Steve', 'Alu 把这个拆了', Date.now() - 60_000), speaker: POINTING })
    await h.agent.whenIdle()
    h.agent.handleEvent(chat('Bob', 'Dug up diamonds today'))
    const seen = await lineCalls(h, 'work', 'recent_chat', { minutes: 5 })
    assert.equal(seen.isError, false)
    assert.match(seen.content, /^3 chat line\(s\) in the last 5 minute\(s\), oldest first:\n\[[\d:]+\] Steve: Alu 把这个拆了\n {4}\(Steve 站在 \(12,64,3\) 面朝北，指着 Chest \(13,64,2\)［容器］\)\n\[[\d:]+\] you said: 哪个？是你指着的那个箱子吗\n\[[\d:]+\] Bob: 今天挖到钻石了$/)
    assert.match((await lineCalls(h, 'work', 'recent_chat', { limit: 1 })).content, /^The latest 1 of 3 chat line\(s\), oldest first \(the earlier 2 are not shown: ask with a larger limit, up to 100, or with player\):\n\[[\d:]+\] Bob: Dug up diamonds today$/)
    assert.match((await lineCalls(h, 'work', 'recent_chat', { player: 'Steve' })).content, /^1 chat line\(s\) by Steve, oldest first:/)
  })
})

describe('干活线还在干的时候留下的话', () => {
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
  it('主人让它“拿 8 个铁粉再放回 3 个”：干活线开了取料任务后留的话只作背景，对话线没有被叫醒；任务结束干活线自己接着放回；全做完了留的话才叫醒对话线，由它说给主人', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    const body = withTasks(h)
    const CHEST = { x: 5, y: 64, z: 5 }
    const DUST = { id: 'gregtech:gt.metaitem.01', meta: 2032 }

    // 1. The owner asks → the talk line answers and hands it over → the work line starts the fetch task, leaves a
    //    sentence, and its turn ends
    h.talk.enqueue(says('好，我去拿。', [{ id: 'tell', name: 'tell_worker', input: { text: '从箱子里拿 8 个铁粉，再放回去 3 个' } }]), reply(''))
    h.llm.enqueue(reply('', [{ name: 'withdraw_items', input: { container: CHEST, items: [{ ...DUST, count: 8 }] } }]), reply('正在从箱子取 8 个铁粉；取到后会放回 3 个'))
    h.agent.handleEvent(chat('Steve', 'Alu 拿 8 个铁粉再放回 3 个'))
    await h.agent.whenIdle()
    await sleep(40)
    // The sentence reached the talk line, but only as background: it didn't think for another turn because of it and
    // so had no occasion to urge
    assert.deepEqual(relays(h).map((e) => [e.relay!.type, e.relay!.waiting ?? null]), [['tell', null], ['progress', '在等它开的任务结束：t1（withdraw）']])
    assert.equal(h.talk.requests.length, 2, 'the talk line is not woken by what the worker leaves while its task runs')
    assert.equal(h.llm.requests.length, 2)
    // The result of handing over states the fact: when the work line's task ends, it goes on by itself
    const told1 = h.talk.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result' && p.toolCallId === 'tell')!
    assert.match(told1.type === 'tool_result' ? told1.content : '', / When a task or routine it started ends, the worker is woken by itself and carries on; nothing has to remind it\. What it reports or asks, and what it leaves when it has stopped, come to you as events\.$/)

    // 2. Now the owner asks how far it is: the state alone shows the talk line which task the work line is waiting
    //    for, how long it has run, how far it is, and that the work line goes on by itself when it ends
    h.talk.enqueue(says('在取铁粉，取了 3/8'), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu 到哪一步了'))
    await h.agent.whenIdle()
    const asked = h.talk.lastUserText(2)
    assert.match(
      asked,
      /\n干活线：还在干，这会儿没有在想——在等它自己开的任务结束。任务一结束（做完、失败或被取消）它自己会被叫醒接着做，不需要提醒。\n {2}它开的任务 t1（withdraw）：在跑，进度 3\/8，已经跑了 1[23] 秒。\n {2}它最近一次送来的（还在干，中途留下的话，\d+ 秒前）：正在从箱子取 8 个铁粉；取到后会放回 3 个\n\n\[谁在跟你说话\] /,
    )
    assert.match(asked.slice(asked.indexOf('[最近发生的事')), /干活线还在干（在等它开的任务结束：t1（withdraw）），这是它中途留下的话：正在从箱子取 8 个铁粉；取到后会放回 3 个/)
    assert.equal(todo(asked).includes('The work line'), false)

    // 3. The fetch task ends: the work line is woken by itself and goes on (nobody passed on a message), starts the
    //    task that puts them back and leaves another sentence, again background
    h.llm.enqueue(reply('', [{ name: 'deposit_items', input: { container: CHEST, items: [{ ...DUST, count: 3 }] } }]), reply('取到了，正在放回 3 个'))
    body.finish('t1', { moved: 8 })
    await h.agent.whenIdle()
    await sleep(40)
    assert.deepEqual(h.game.callsOf('task.start').map((p) => (p.task as { type: string }).type), ['withdraw', 'deposit'])
    assert.equal(h.talk.requests.length, 4)

    // 4. The task that puts them back ends too: this time it stops, what it leaves wakes the talk line, and the talk
    //    line tells the owner
    h.llm.enqueue(reply('拿了 8 个铁粉，放回 3 个，身上留 5 个。'))
    h.talk.enqueue(says('弄好啦，身上留了 5 个铁粉'), reply(''))
    body.finish('t2', { moved: 3 })
    await h.agent.whenIdle()
    assert.deepEqual(h.game.said, ['好，我去拿。', '在取铁粉，取了 3/8', '弄好啦，身上留了 5 个铁粉'])
    const done = h.talk.lastUserText(4)
    assert.match(todo(done), /干活线停下来了（身体上没有它开的任务，也没有例程在跑），它留下的话：拿了 8 个铁粉，放回 3 个，身上留 5 个。/)
    assert.match(done.slice(done.indexOf('[最近发生的事')), /干活线还在干（在等它开的任务结束：t2（deposit）），这是它中途留下的话：取到了，正在放回 3 个/)
    assert.match(done, /\nWork line: idle, not thinking \(its last turn \(turn \d+\) ended \d+ s ago\); no task of its own is on the body and no routine is running\.\n/)
    // The whole matter: the talk line passed on only one message; the work line had three turns (taking the job,
    // fetched, put back), none of them because it was urged
    assert.deepEqual(relays(h).map((e) => e.relay!.type), ['tell', 'progress', 'progress', 'result'])
    assert.deepEqual([h.talk.requests.length, h.llm.requests.length, h.history.get().turns.length], [6, 5, 3])
    // The panel's state shows of which kind the latest message was
    assert.deepEqual([h.agent.linkState().lastReport?.type, h.agent.linkState().lastReport?.text], ['result', '拿了 8 个铁粉，放回 3 个，身上留 5 个。'])
  })

  it('它的任务还在跑时：普通汇报不叫醒对话线，提问叫醒；worker_status 写明它在等自己开的哪个任务', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    withTasks(h)
    h.llm.enqueue(reply('', [{ name: 'go_to', input: { x: 30, y: 64, z: 30 } }, { name: 'report', input: { text: '路上有岩浆，我绕着走' } }]), reply(''))
    h.agent.handleEvent(told('去 30 64 30'))
    await h.agent.whenIdle()
    assert.deepEqual(relays(h).map((e) => e.relay!.type), ['report'])
    assert.equal(h.talk.requests.length, 0)

    h.talk.enqueue(reply('', [{ id: 'ws', name: 'worker_status' }]), says('还在路上'))
    h.agent.handleEvent(chat('Steve', 'Alu 走到哪了'))
    await h.agent.whenIdle()
    // When it wakes, the report is in the background
    assert.match(h.talk.lastUserText(0).split('[最近发生的事')[1] ?? '', /干活线汇报：路上有岩浆，我绕着走/)
    const status = h.talk.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result')!
    assert.match(
      status.type === 'tool_result' ? status.content : '',
      /^Worker: still at work, not thinking right now: it is waiting for the task\(s\) it started to end\. Its last turn \(\d+\) ended \d+ s ago after 2 step\(s\)\. When a task or routine it started ends, the worker is woken by itself and carries on; nothing has to remind it\.\nStarted by the worker and not ended yet:\n- its task t1 \(goto\): running, 3\/8, for 1[23] s\nBody: on task t1 goto \[running\] 3\/8\./,
    )
    // The task is still running, and it asks a question: the talk line is woken
    const before = h.talk.requests.length
    h.llm.enqueue(reply('', [{ name: 'report', input: { text: '岩浆那边要不要垫石头？', question: true } }]), reply(''))
    h.agent.handleEvent(told('绕不过去就说一声', []))
    await waitFor('the question woke the talk line', () => h.talk.requests.length > before)
    await h.agent.whenIdle()
    assert.match(todo(h.talk.lastUserText(before)), /干活线提问（它在等回答，用 tell_worker 带话给它）：岩浆那边要不要垫石头？/)
  })

  it('它的例程还在后台跑、或者还有刚到的事等它处理时留的话，同样只作背景，写明它在等什么', async (t) => {
    const tmp = tmpDir()
    const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir }) })
    t.onTestFinished(async () => {
      await h.agent.stop()
      tmp.cleanup()
    })
    // The routine is running
    h.llm.enqueue(reply('', [{ name: 'start_routine', input: { code: `await tool('go_to', { x: 50, z: 50 }); return 'there'`, name: '走过去' } }]), reply('例程开了，在走'))
    h.agent.handleEvent(told('写个例程走过去'))
    await waitFor('the routine started its task', () => h.game.callsOf('task.start').length === 1)
    await h.agent.whenIdle()
    assert.deepEqual(relays(h).map((e) => [e.relay!.type, e.relay!.waiting]), [['progress', '它的例程 r1（走过去）在后台跑']])
    assert.equal(h.talk.requests.length, 0)
    // The talk line's state says that the routine is running and that the work line is woken by itself when it ends
    h.talk.enqueue(reply('在走'))
    h.agent.handleEvent(chat('Steve', 'Alu 在干嘛'))
    await h.agent.whenIdle()
    assert.match(h.talk.lastUserText(0), /\n干活线：还在干，这会儿没有在想——在等它自己开的例程结束。例程一结束（做完、失败或被取消）它自己会被叫醒接着做，不需要提醒。\n {2}例程 r1（走过去）在后台跑：已调 1 次工具，开了 1 个任务，\d+ 秒前开始。\n/)

    // The routine finishes and the work line is woken; before its last step returns, another job arrives, so what
    // this turn leaves is still only words along the way
    const last = held()
    h.llm.enqueue(last.script, reply('都办完了'))
    h.agent.handleEvent(taskEnded('t1', 'done', { type: 'goto' }))
    await waitFor('the worker is thinking', last.started)
    h.agent.handleEvent(told('再去仓库看一眼', []))
    last.answer(reply('走到了'))
    await h.agent.whenIdle()
    assert.deepEqual(relays(h).map((e) => [e.relay!.type, e.relay!.waiting ?? null]), [['progress', '它的例程 r1（走过去）在后台跑'], ['progress', '1 event that just arrived is waiting for it'], ['result', null]])
    // The talk line woke only once, for the final "it has stopped"
    assert.equal(h.talk.requests.length, 2)
    assert.match(todo(h.talk.lastUserText(1)), /干活线停下来了（身体上没有它开的任务，也没有例程在跑），它留下的话：都办完了/)
  })
})

describe('两条线互相叫醒', () => {
  it('两个模型客气个没完（带话 → “好的” → 再带话……），中间没人说话、游戏里也没事：话头倒够 12 次以后照常送到但不再互相叫醒，两边都被如实告知；有人说话后恢复', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // Talk line: whatever the work line says, it passes on another message; work line: whatever it is told, it
    // answers with a sentence
    h.talk.auto = (seen) => (/干活线停下来了|Steve 说/.test(seen) && !/Handed to the worker|Delivered, but/.test(seen) ? reply('', [{ name: 'tell_worker', input: { text: '收到，辛苦了' } }]) : undefined)
    h.llm.auto = (seen) => (/对话线交给你的/.test(seen.split('\n\n[')[0]!) ? reply('不客气') : undefined)
    h.agent.handleEvent(chat('Steve', 'Alu 你们俩聊聊'))
    await h.agent.whenIdle()

    // It stopped: after the floor had changed hands 12 times (6 round trips), the 13th was delivered but didn't wake
    // the other side
    const passed = relays(h)
    assert.equal(passed.length, VOLLEY_MAX + 1)
    assert.deepEqual(passed.slice(-2).map((e) => e.text), ['干活线 → 对话线（停下来了，留下的话）：不客气', '对话线 → 干活线（只作背景，没有叫醒它）：收到，辛苦了'])
    assert.equal(h.llm.requests.length, 6)
    // The sending side knows from the tool result that this one didn't wake the other, why, and when that returns to
    // normal
    assert.match(h.talk.lastUserText(h.talk.requests.length - 1), /^Delivered, but it does not wake the worker\. The two lines have now woken each other 12 times in a row with no one speaking and nothing happening in the game \(no task or routine ending\), so the program has stopped waking them for each other\./)
    assert.ok(h.log.recent(0, 300).some((e) => e.kind === 'error' && e.text.startsWith('两条线已经连着互相叫醒了 12 次，中间没有人说话、游戏里也没有事发生')))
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
    assert.match(h.llm.lastUserText(6).slice(h.llm.lastUserText(6).indexOf('[最近发生的事')), /对话线交给你的（这一句是它写的）：收到，辛苦了/)
  })

  it('正常的你来我往不算空转：中间有任务结束就从头数；干活线一轮里的普通汇报不叫醒对话线，也不算往来', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // The work line starts a task for each job; when the task ends it leaves a sentence and stops; the talk line
    // hands over another job each time
    let n = 0
    h.llm.auto = (seen) => {
      if (/Task t\d+ \(goto\) started/.test(seen)) return undefined
      if (/任务 t\d+（goto）完成了/.test(seen)) return reply('到了，路上没事')
      return /对话线交给你的/.test(seen) ? reply('', [{ name: 'go_to', input: { x: ++n, y: 64, z: 0 } }]) : undefined
    }
    h.talk.auto = (seen) => (/干活线停下来了[^\n]*到了，路上没事/.test(seen) && n < 10 ? reply('', [{ name: 'tell_worker', input: { text: `去下一个点 ${n + 1}` } }]) : undefined)
    h.agent.handleEvent(told('去第一个点', []))
    for (let i = 1; i <= 10; i++) {
      await waitFor(`task ${i} started`, () => h.game.callsOf('task.start').length === i)
      await h.agent.whenIdle()
      h.agent.handleEvent(taskEnded(`t${i}`, 'done', { type: 'goto' }))
    }
    await h.agent.whenIdle()
    // All ten round trips went through, none was reduced to background, and the log has no entry about going in
    // circles
    assert.equal(h.game.callsOf('task.start').length, 10)
    assert.equal(relays(h).some((e) => e.text.includes('只作背景')), false)
    assert.equal(h.log.recent(0, 500).some((e) => e.kind === 'error'), false)

    // The work line reported fifteen times in one turn (with nothing from outside in between): each was delivered as
    // background only, the talk line was never woken, and they don't count as the lines going back and forth
    h.llm.auto = undefined
    h.talk.auto = undefined
    const talkBefore = h.talk.requests.length
    h.llm.enqueue(reply('', Array.from({ length: 15 }, (_, i) => ({ name: 'report', input: { text: `第 ${i + 1} 箱看完了` } }))), reply(''))
    h.agent.handleEvent(told('把十五个箱子挨个看一遍', []))
    await h.agent.whenIdle()
    const reports = relays(h, 'report').filter((e) => e.text.includes('箱看完了'))
    assert.equal(reports.length, 15)
    assert.ok(reports.every((e) => e.text.startsWith('干活线 → 对话线（汇报，只作背景，没有叫醒它）')))
    assert.equal(h.talk.requests.length, talkBefore)
    assert.equal(h.log.recent(0, 500).some((e) => e.kind === 'error'), false)
    // The next time the talk line wakes it sees them in the background
    h.agent.handleEvent(chat('Steve', 'Alu 箱子看得怎么样'))
    await h.agent.whenIdle()
    assert.match(h.talk.lastUserText(talkBefore), /干活线汇报：第 15 箱看完了/)
  })
})

describe('对话窗口', () => {
  it('它在游戏里说了话（干活线做完了，它 say 告诉人）以后，最近跟它说过话的人接一句不用再叫名字；只写了字（只在面板上）不算', async (t) => {
    const h = makeAgent({ settings: { conversationWindowSec: 0.25 } })
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(says('OK'), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu 去拿点铁'))
    await h.agent.whenIdle()
    // Past the conversation window: a message without its name doesn't wake it any more
    await sleep(320)
    h.agent.handleEvent(chat('Steve', 'Nice weather today'))
    await sleep(30)
    assert.equal(h.talk.requests.length, 2)

    // The work line is done and the talk line says that it has the iron; Steve answers right after, without its name
    h.talk.enqueue(says('铁拿到了，放哪？'), reply(''), reply(''))
    h.agent.handleEvent({ type: 'worker', time: Date.now(), kind: 'result', text: '拿到 3 个铁锭' })
    await h.agent.whenIdle()
    assert.deepEqual(h.game.said, ['OK', '铁拿到了，放哪？'])
    h.agent.handleEvent(chat('Steve', '放箱子里'))
    await h.agent.whenIdle()
    assert.equal(h.talk.requests.length, 5)
    assert.match(todo(h.talk.lastUserText(4)), /Steve 说：放箱子里/)
    // Someone else joining in doesn't count: those who haven't talked with it still have to say its name
    await sleep(320)
    h.talk.enqueue(says('都放好了'), reply(''))
    h.agent.handleEvent({ type: 'worker', time: Date.now(), kind: 'result', text: '放好了' })
    await h.agent.whenIdle()
    h.agent.handleEvent(chat('Bob', '放哪了'))
    await sleep(30)
    assert.equal(h.talk.requests.length, 7)
    // The work line finishes something else and the talk line only writes (which nobody in the game sees): Steve's
    // message without its name doesn't wake it
    await sleep(320)
    h.talk.enqueue(reply('又放好了一箱'))
    h.agent.handleEvent({ type: 'worker', time: Date.now(), kind: 'result', text: '又放好了' })
    await h.agent.whenIdle()
    h.agent.handleEvent(chat('Steve', '辛苦了'))
    await sleep(30)
    assert.equal(h.talk.requests.length, 8)
  })

  it('过了对话窗口、又没带名字的话不叫醒它（叫醒方式是“叫到名字”）：面板上那句话下面写着窗口多长、他上次和它说上话是多久以前', async (t) => {
    let clock = Date.now()
    const h = makeAgent({ settings: { conversationWindowSec: 300 }, now: () => clock })
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(says('Here'), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu are you there', clock))
    await h.agent.whenIdle()
    clock += 7 * 60_000
    h.agent.handleEvent(chat('Steve', '帮我看看箱子', clock))
    h.agent.handleEvent(chat('Bob', '有人吗', clock))
    await sleep(30)
    assert.equal(h.talk.requests.length, 2)
    const why = (text: string): string | undefined => h.log.recent(0, 100).find((e) => e.kind === 'chat' && e.text === text)?.detail
    assert.equal(why('帮我看看箱子'), '没有叫醒模型：没提到它的名字，说话的人也不在对话窗口内（窗口 5 分钟；Steve 上次和它说上话是 7 分钟前）。')
    // Someone who hasn't talked with it: only the window is mentioned
    assert.equal(why('有人吗'), 'Did not wake the model: its name was not mentioned and the speaker is not within the conversation window (the window is 5 minutes).')
  })
})

describe('主人问“你在干嘛”', () => {
  it('对话线每一轮的状态里写着干活线的现状，不调工具就答得出大概；要细节时 worker_status 给出它这一轮最近几步、身体的任务和例程', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    // When the work line is idle
    h.talk.enqueue(says('闲着呢'), reply(''))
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

    h.talk.enqueue(reply('', [{ id: 'ws', name: 'worker_status', input: { detail: true } }]), says('在搬圆石，搬了 3/8'), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu 现在呢'))
    await waitFor('the talk line answered', () => h.game.said.length === 2)
    // The line that is visible without calling a tool
    assert.match(h.talk.lastUserText(2), new RegExp(`Work line: busy. Turn ${turn} (started \\d+ s ago, because of: From the talk line (it wrote this sentence): Move the cobblestone into the chest); 1 step thought through, now thinking about step 2.`))
    // The details
    const detail = h.talk.requests[3]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result')!
    const text = detail.type === 'tool_result' ? detail.content : ''
    assert.match(text, new RegExp(`^Worker: busy\\. Turn ${turn}, started \\d+ s ago; 1 of at most 16 steps done, now thinking about step 2 for \\d+ s\\.\\nWhat started the turn: From the talk line (it wrote this sentence): Move the cobblestone into the chest\\nIts last 1 tool call\\(s\\) this turn:\\n- step 1: get_status \\{\\} → Alu: online in overworld`))
    assert.match(text, /\nBody: on task t7 haul \[running\] 3\/8\.\nQueued: t8 craft\.\nRoutine: none\.$/)
    assert.deepEqual(h.game.said, ['闲着呢', '在搬圆石，搬了 3/8'])
    thinking.answer(reply(''))
    await h.agent.whenIdle()
  })
})

describe('事件分给哪条线', () => {
  it('玩家说的话、面板指令、提醒到对话线；任务、受伤、系统消息到干活线；死亡和上线下线两条线都知道', () => {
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

  it('身体任务结束只叫醒干活线，玩家说话只叫醒对话线；死了两条线都被叫醒（对话线得的是一句简报）；上线下线对对话线只是背景', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.agent.handleEvent(taskEnded('t1', 'failed', { error: { code: 'stuck', message: 'no progress' } }))
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.requests.length, h.talk.requests.length], [1, 0])
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.requests.length, h.talk.requests.length], [1, 1])
    assert.equal(/任务 t1/.test(h.talk.lastUserText(0)), false)

    h.agent.handleBridgeEvent({ event: 'bot.despawned', time: Date.now(), data: { bot: 'Alu', reason: 'Kicked by an operator.' } })
    h.agent.handleBridgeEvent({ event: 'bot.spawned', time: Date.now(), data: { bot: 'Alu' } })
    await sleep(40)
    assert.deepEqual([h.llm.requests.length, h.talk.requests.length], [1, 1], 'going offline and online wakes neither line')
    h.agent.handleBridgeEvent({ event: 'bot.death', time: Date.now(), data: { bot: 'Alu', cause: 'Zombie' } })
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.requests.length, h.talk.requests.length], [2, 2])
    assert.match(todo(h.talk.lastUserText(1)), /你死了（Zombie）/)
    assert.match(h.talk.lastUserText(1), /You went offline \(Kicked by an operator\.\)\n[^\n]*You came online/)
    assert.match(todo(h.llm.lastUserText(1)), /你死了（Zombie）/)
    // Each of these events of the body has just one entry in the log
    assert.equal(h.log.recent(0, 200).filter((e) => e.kind === 'event' && e.text.startsWith('你死了')).length, 1)
  })
})

describe('两条线各有各的上下文', () => {
  it('重启后两条线各自接上：各自的历史只有自己的那一份；干活线在等的回答、盯着的任务都还在', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply('好，我去拿。', [{ name: 'tell_worker', input: { text: '去拿 3 个铁锭' } }]), reply(''), reply('它问放哪'))
    h.llm.enqueue(reply('', [{ name: 'go_to', input: { x: 30, y: 64, z: 30 } }, { name: 'report', input: { text: '拿到以后放哪？', question: true } }]), reply(''))
    h.agent.handleEvent(chat('Steve', 'Alu 拿 3 个铁锭'))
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
    assert.equal(again.agent.linkState().waiting?.text, '拿到以后放哪？')
    h.talk.enqueue(reply('成品箱', [{ name: 'tell_worker', input: { text: '放成品箱' } }]), reply(''))
    h.llm.enqueue(reply(''))
    const talkBefore = h.talk.requests.length
    const workBefore = h.llm.requests.length
    again.agent.handleEvent(chat('Steve', 'Alu 放成品箱'))
    await again.agent.whenIdle()
    // The talk line's context: what it said itself, the job it handed over and the work line's question are all
    // there; the tools the work line called aren't
    const talkSaw = JSON.stringify(again.talk.requests[talkBefore]!.messages)
    assert.ok(talkSaw.includes('好，我去拿。') && talkSaw.includes('The work linequestion') && !talkSaw.includes('go_to'))
    assert.match(again.talk.lastUserText(talkBefore), /它在等你回答（\d+ 秒前问的）：拿到以后放哪？/)
    // The work line's context: its own turn (the task it started, the question it asked) is there; what the talk line
    // said isn't
    const workSaw = JSON.stringify(again.llm.requests[workBefore]!.messages)
    assert.ok(workSaw.includes('go_to') && workSaw.includes('拿到以后放哪') && !workSaw.includes('好，我去拿。'))
    assertToolPairs(again.llm.requests[workBefore]!.messages)
  })

  it('两条线各压各的历史：对话线的阈值是它自己的，压成的摘要写的是话和约定；干活线的历史不受影响', async (t) => {
    const h = makeAgent({ settings: { historyTokenThreshold: 1_000_000 }, talkSettings: { historyTokenThreshold: 2000 } })
    t.onTestFinished(h.cleanup)
    const summaries: GenerateRequest[] = []
    for (let i = 0; i < 12; i++) {
      h.talk.enqueue((req) => {
        if (req.tools.length === 0) {
          summaries.push(req)
          return reply('主人要 3 个铁锭，已经交给干活线，还没结果。')
        }
        // It speaks at length: removing the state snapshots of old turns isn't enough, so it has to be compacted into
        // a note
        return reply(`第 ${i} 句：${'啊'.repeat(2500)}`)
      })
    }
    for (let i = 0; i < 6; i++) {
      h.agent.handleEvent(chat('Steve', `Alu 说第 ${i} 件事`))
      await h.agent.whenIdle()
    }
    assert.ok(summaries.length >= 1, 'the talk history was summarised')
    // The talk line has a way of writing of its own: its sections are words and agreements (who asked for what, jobs
    // given to the work line, promises), with a limit by its own threshold
    assert.match(summaries[0]!.system, /^你在替一个 Minecraft（GTNH 整合包）服务器里的 AI 玩家的“对话线”写“交接记录”。/)
    assert.match(summaries[0]!.system, /上限 900 字，/)
    for (const section of ['## 主人和别人交代的事、提的要求', '## 这一段结束时在聊的', '## 交给干活线的事', '## 干活线问过的、主人答过的', '## 答应过的事', '## 查到的结论', '## 人']) assert.ok(summaries[0]!.system.includes(`\n${section}\n`), section)
    // The text it wrote is marked as seen only by the owner on the panel (what it says in the game is calls of say
    // and whisper)
    assert.match(summaries[0]!.messages[0]!.content.map((p) => (p.type === 'text' ? p.text : '')).join(''), /\[它写的字（只有主人在面板上看得到）\] 第 0 句/)
    assert.equal(h.talkHistory.get().summary, '主人要 3 个铁锭，已经交给干活线，还没结果。')
    assert.equal(h.history.get().summary, '')
  })
})

describe('从只有一条线的老数据升上来', () => {
  it('老的对话历史和没处理完的事归干活线，其中“有人说话”那一类挪给对话线；对话线从空历史开始；干活线被告知那段历史是怎么来的', async (t) => {
    const tmp = tmpDir()
    t.onTestFinished(tmp.cleanup)
    // Left from before the upgrade: a history of one turn with say (history.json), and two unprocessed events in the
    // queue: a chat message and a finished task
    const old = makeAgent({ dir: tmp.dir })
    old.history.appendTurn({
      id: old.history.newTurnId(),
      startedAt: Date.now() - 3_600_000,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '[需要你处理的事]\nSteve 说：Alu 把土放进箱子' }] },
        { role: 'assistant', content: [{ type: 'tool_call', id: 'old1', name: 'say', input: { message: 'OK' } }] },
        { role: 'user', content: [{ type: 'tool_result', toolCallId: 'old1', content: 'Said in public chat.' }] },
      ],
    })
    await old.agent.stop()
    const state = { tracked: ['t9'], endedSeen: ['t7'], queue: [chat('Steve', 'Alu 圆石也放进去'), taskEnded('t7', 'done', { type: 'deposit', result: { moved: 64 } })] }

    const h = makeAgent({ dir: tmp.dir, persisted: { state }, migrated: true })
    t.onTestFinished(() => h.agent.stop())
    h.talk.enqueue(reply('收到'))
    await waitFor('both lines took up their part', () => h.talk.requests.length >= 1 && h.llm.requests.length >= 1)
    await h.agent.whenIdle()

    // Talk line: it got the chat message, and its history is empty
    assert.match(todo(h.talk.lastUserText(0)), /大脑刚重启过[\s\S]*Steve 说：Alu 圆石也放进去/)
    assert.equal(h.talk.requests[0]!.messages.length, 1)
    assert.equal(/任务 t7/.test(h.talk.lastUserText(0)), false)
    // Work line: the old history is its own unchanged; the end of the task is its business; the chat message didn't
    // stay there; the background explains where the history comes from
    const first = h.llm.requests[0]!.messages
    assert.ok(JSON.stringify(first).includes('Alu 把土放进箱子') && JSON.stringify(first).includes('"name":"say"'))
    assertToolPairs(first)
    assert.match(todo(h.llm.lastUserText(0)), /任务 t7（deposit）完成了/)
    assert.equal(todo(h.llm.lastUserText(0)).includes('圆石也放进去'), false)
    assert.match(h.llm.lastUserText(0), /大脑升级过：从现在起“跟人说话”和“操作身体干活”分成了两条线，你是干活线。/)
    // The tasks it was watching are still watched
    assert.deepEqual(h.agent.status().trackedTasks, ['t9'])
    // On disk: each line has a queue of its own, both empty now
    assert.deepEqual([h.persisted.state?.queue, h.talkPersisted.state?.queue], [[], []])
  })
})

describe('有人进服', () => {
  /** Someone joining or leaving as the body pushes it (in the form of a real bridge event). */
  const join = (h: AgentHarness, player: string, time: number, isBot = false): void =>
    h.agent.handleBridgeEvent({ seq: 1, time, event: 'player.join', data: { player, uuid: `u-${player}`, ...(isBot ? { isBot: true } : {}) } })
  const leave = (h: AgentHarness, player: string, time: number): void => h.agent.handleBridgeEvent({ seq: 1, time, event: 'player.leave', data: { player, uuid: `u-${player}` } })
  /** The "Things that need you" section of the turns for which the talk line was woken. */
  const woken = (h: AgentHarness): string[] => h.talk.requests.map((_, n) => h.talk.lastUserText(n).split('[最近发生的事')[0]!.split('[Current state]')[0]!)

  it('真人进服叫醒对话线一次（事件只写事实：谁进来了、距他上次离开多久、他上次说话是多久以前）；别的 bot 进服、有人离开只作背景；同一个人 10 分钟内再进服只作背景，过了 10 分钟再叫醒', async (t) => {
    const clock = { now: Date.now() }
    const h = makeAgent({ now: () => clock.now })
    t.onTestFinished(h.cleanup)
    const t0 = clock.now
    // The chat log has what Steve said an hour ago
    h.chatLog.add({ time: t0 - 60 * 60_000, kind: 'chat', who: 'Steve', text: '我先下了' })
    join(h, 'Steve', t0)
    await waitFor('the talk line was woken', () => h.talk.requests.length === 1)
    await h.agent.whenIdle()
    assert.match(woken(h)[0]!, /^\[需要你处理的事\]\n\[[\d:]+\] Steve 进入了服务器（他上次在聊天里说话是 60 分钟前）\n/)
    assert.match(h.talk.lastUserText(0), /\[谁在跟你说话\] 这一轮没有人跟你说话。/)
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
    assert.match(woken(h)[1]!, /\] Steve 进入了服务器（距他上次离开服务器 30 秒；他上次在聊天里说话是 70 分钟前）\n/)
    // The events in between are visible in the background
    const background = second.split('[最近发生的事')[1]!.split('[Current state]')[0]!
    assert.match(background, /Robo（另一个 bot） 进入了服务器[\s\S]*Steve 离开了服务器[\s\S]*Steve 进入了服务器/)
    // Someone else joining isn't affected by Steve
    join(h, 'Alex', clock.now + 1000)
    await waitFor('Alex woke it', () => h.talk.requests.length === 3)
  })

  it('身体是自动下线的、正因为有人进服被叫上来：等它上线了再叫醒对话线（它醒来就说得了话）；等太久没上来照样叫醒；主人手动下线的（不是自动下线）照样马上叫醒', async (t) => {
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

