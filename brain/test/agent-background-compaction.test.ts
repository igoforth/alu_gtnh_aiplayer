// The handoff note is written in the background (limits.backgroundCompaction, on by default): past the threshold at
// the end of a turn, a snapshot is taken and written up in the background while the line goes on taking turns;
// once it has returned it is swapped in before the next turn starts (never in the middle of a turn, which would break
// the prompt cache): the returned note + the turns of the snapshot that weren't replaced + the turns recorded in the
// history meanwhile.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { LlmError } from '../src/llm/index.ts'
import type { GenerateRequest, GenerateResult, Message } from '../src/llm/index.ts'
import { DEFAULT_LIMITS, normalizeConfig } from '../src/store/config.ts'
import type { HistoryStore } from '../src/store/history.ts'
import type { LineName } from '../src/tools/index.ts'
import { ScriptedLlm, assertToolPairs, chat, makeAgent, reply, sentToTalk, told } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { sleep, waitFor } from './helpers.ts'

/**
 * The fake model of one line: calls within a turn (with tools) answer by script, and once the script is used up with
 * a text of pad characters (so the history grows turn by turn);
 * calls that write a handoff note (without tools) go to writer, and the test decides when it answers and with what.
 */
class SplitLlm extends ScriptedLlm {
  readonly writes: GenerateRequest[] = []
  pad = 1500
  writer: (req: GenerateRequest, n: number) => Promise<GenerateResult> = async () => reply('<summary>记录</summary>')

  constructor() {
    super()
    this.auto = () => reply(`做完了。${'话'.repeat(this.pad)}`)
  }

  override async generate(req: GenerateRequest): Promise<GenerateResult> {
    if (req.tools.length > 0) return super.generate(req)
    this.writes.push(req)
    return this.writer(req, this.writes.length)
  }
}

/**
 * A writer that is held back: it doesn't answer before open, throws the error if open was given one, and throws
 * aborted like a real client when the request is aborted. signals are the signals of the requests it received.
 */
function held(text = '<summary>后台写的记录</summary>') {
  let open!: (failure?: Error) => void
  const opened = new Promise<Error | undefined>((resolve) => (open = resolve))
  const signals: AbortSignal[] = []
  const writer = (req: GenerateRequest): Promise<GenerateResult> =>
    new Promise((resolve, reject) => {
      if (req.signal) {
        signals.push(req.signal)
        req.signal.addEventListener('abort', () => reject(new LlmError('aborted', 'request aborted')), { once: true })
      }
      void opened.then((failure) => (failure ? reject(failure) : resolve(reply(text))))
    })
  return { writer, open, signals }
}

const NAME: Record<LineName, string> = { talk: '对话线', work: '干活线' }

/** Something that wakes this line: for the talk line Steve speaking, for the work line a job from the talk line. */
function event(line: LineName, n: number) {
  return line === 'talk' ? chat('Steve', `Alu 第 ${n} 句`) : told(`做第 ${n} 件`)
}

function lineOf(h: AgentHarness, line: LineName): { llm: SplitLlm; history: HistoryStore; settings: AgentHarness['settings'] } {
  return line === 'talk' ? { llm: h.talk as SplitLlm, history: h.talkHistory, settings: h.talkSettings } : { llm: h.llm as SplitLlm, history: h.history, settings: h.settings }
}

type SplitHarness = AgentHarness & { llm: SplitLlm; talk: SplitLlm }

/** A setup where both lines use SplitLlm and the threshold starts out very high. now: the brain's clock. */
function harness(now?: () => number): SplitHarness {
  return makeAgent({ llm: new SplitLlm(), talk: new SplitLlm(), settings: { historyTokenThreshold: 1_000_000 }, ...(now ? { now } : {}) }) as SplitHarness
}

/**
 * First runs five turns with a very high threshold, then sets this line's threshold to "the current context", then a
 * sixth turn: at its end the line is crossed and writing starts in the background (the writer is held back).
 * Returns the ids of the turns in the snapshot, the threshold, and the held writer.
 */
async function startWriting(h: AgentHarness, line: LineName, pen = held()): Promise<{ snapshot: number[]; threshold: number; pen: ReturnType<typeof held> }> {
  const { llm, history, settings } = lineOf(h, line)
  for (let n = 1; n <= 5; n++) {
    h.agent.handleEvent(event(line, n))
    await h.agent.whenIdle()
  }
  settings.historyTokenThreshold = h.agent.contextTokens(line)
  llm.writer = pen.writer
  const writes = llm.writes.length
  h.agent.handleEvent(event(line, 6))
  await waitFor('the record is being written in the background', () => llm.writes.length === writes + 1 && !h.agent.statusOf(line).busy)
  return { snapshot: history.get().turns.map((t) => t.id), threshold: settings.historyTokenThreshold, pen }
}

/** This line finishes another turn (whenIdle can't be used while the background is still writing). */
async function oneTurn(h: AgentHarness, line: LineName, n: number): Promise<void> {
  const { history } = lineOf(h, line)
  const before = history.get().turns.length
  h.agent.handleEvent(event(line, n))
  await waitFor(`turn ${n} of the ${line} line to end`, () => history.get().turns.length === before + 1 && !h.agent.statusOf(line).busy)
}

/** The text of this line's info and error entries in the activity log. */
function logOf(h: AgentHarness, line: LineName): string[] {
  return h.log
    .recent(0, 1000)
    .filter((e) => e.agent === line && (e.kind === 'info' || e.kind === 'error'))
    .map((e) => e.text)
}

/** All text of a message. */
function textOf(m: Message | undefined): string {
  return (m?.content ?? []).map((p) => (p.type === 'text' ? p.text : '')).join('')
}

/** The calls within turns (those with tools). */
const turnCalls = (llm: SplitLlm): GenerateRequest[] => llm.requests.filter((r) => r.tools.length > 0)

describe('在后台写交接记录', () => {
  for (const line of ['work', 'talk'] as const) {
    it(`${NAME[line]}：过了阈值就在后台写，这期间这条线照常接下一轮；写回来以后换进去——记录 + 快照里没换掉的轮 + 这期间新的轮（原样、按顺序、不重不漏）`, async (t) => {
      const h = harness()
      t.onTestFinished(h.cleanup)
      const { llm, history } = lineOf(h, line)
      const started = Date.now()
      const { snapshot, pen } = await startWriting(h, line)
      const upTo = snapshot[snapshot.length - 1]!

      // The earlier turns of the snapshot are being written up, not the most recent stretch; the state shows which
      // turns, up to which turn the snapshot goes, and when it started
      const writing = h.agent.state(line).compacting!
      assert.ok(writing, 'the state shows the record being written')
      assert.deepEqual([writing.from, writing.upTo], [snapshot[0], upTo])
      assert.ok(writing.to < upTo && writing.turns === snapshot.filter((id) => id <= writing.to).length, JSON.stringify(writing))
      assert.ok(writing.since >= started && writing.since <= Date.now())
      const begun = logOf(h, line).filter((text) => text.includes('开始在后台'))
      assert.equal(begun.length, 1)
      assert.match(begun[0]!, new RegExp(`^历史超过了阈值（上下文约 \\d+ token）：开始在后台把较早的 ${writing.turns} 轮（第 ${writing.from} 轮到第 ${writing.to} 轮）写成交接记录，这条线照常接着跑。写回来以后在下一轮开始之前换进去，第 ${upTo} 轮以后的轮原样接在后面。$`))

      // While it was writing, the line ran two more turns (no longer waiting for it to finish); a line writes only
      // one at a time
      llm.pad = 100
      await oneTurn(h, line, 7)
      await oneTurn(h, line, 8)
      assert.equal(llm.writes.length, 1)
      assert.ok(h.agent.state(line).compacting)
      assert.equal(h.agent.state(line).compacting!.waiting, undefined)
      // These two turns still saw the original history: no handoff note at the front
      for (const req of turnCalls(llm).slice(-2)) assert.equal(textOf(req.messages[0]).startsWith('[更早经历的交接记录'), false)
      const newer = history.get().turns.filter((turn) => turn.id > upTo)
      assert.equal(newer.length, 2)
      const newerBytes = JSON.stringify(newer)

      pen.open()
      await h.agent.whenIdle()
      const after = history.get()
      assert.equal(after.summary, '后台写的记录')
      assert.deepEqual(after.summaryOf, { from: writing.from, to: writing.to, turns: writing.turns })
      // The turns of the snapshot that weren't replaced, then the two new ones: in order, none repeated or missing
      const kept = snapshot.filter((id) => id > writing.to)
      assert.deepEqual(after.turns.map((turn) => turn.id), [...kept, ...newer.map((turn) => turn.id)])
      // Not a byte of the two new turns changed
      assert.equal(JSON.stringify(after.turns.slice(-2)), newerBytes)
      assertToolPairs(after.turns.flatMap((turn) => turn.messages))
      assert.equal(h.agent.state(line).compacting, undefined)
      const swapped = logOf(h, line).filter((text) => text.startsWith('这份交接记录是在后台写的'))
      assert.equal(swapped.length, 1)
      assert.match(swapped[0]!, new RegExp(`^这份交接记录是在后台写的：从开始写到换进去 \\d+ 秒，这期间这条线照常跑了 2 轮；换进去时把这期间新记进历史的 2 轮（第 ${newer[0]!.id} 轮到第 ${newer[1]!.id} 轮）原样接在了后面。$`))

      // What the next turn sends to the model: the note is at the front, opening with up to which turn it goes and
      // that the turns after it are newer
      h.agent.handleEvent(event(line, 9))
      await h.agent.whenIdle()
      const sent = turnCalls(llm).at(-1)!.messages
      assert.ok(
        textOf(sent[0]).startsWith(`[更早经历的交接记录：第 ${writing.from} 轮到第 ${writing.to} 轮（共 ${writing.turns} 轮）的经过换成了下面这一份，那些轮的原文不在你的对话历史里了。这一份写到第 ${writing.to} 轮结束时为止，后面接着的轮都比它新。`),
        textOf(sent[0]).slice(0, 200),
      )
      assert.ok(textOf(sent[0]).endsWith('\n后台写的记录'))
      assertToolPairs(sent)
    })
  }

  it('干活线一轮很长、写回来时它正跑到一半：这一轮内保持原来的前缀和 thinking 块不动（不打断本轮缓存），本轮结束时再换进去，下一轮才用新的历史', async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    const { snapshot, pen } = await startWriting(h, 'work')
    const upTo = snapshot[snapshot.length - 1]!
    const writing = h.agent.state('work').compacting!
    h.llm.pad = 100
    // In the first step the writer is let go and the background task awaited (this turn is still running): the second
    // step still uses the old prefix and this turn's thinking block
    h.llm.enqueue(async () => {
      pen.open()
      await sleep(50)
      return {
        message: {
          role: 'assistant',
          content: [
            { type: 'opaque', provider: 'anthropic-messages', data: { type: 'thinking', thinking: 'keep-this-turn', signature: 'sig-mid' } },
            { type: 'tool_call', id: 'c_mid', name: 'get_status', input: {} },
          ],
        },
        stopReason: 'tool_use',
        usage: { inputTokens: 10, outputTokens: 5 },
        model: 'm',
      }
    }, reply('看过了'))
    h.agent.handleEvent(told('看一眼状态'))
    await h.agent.whenIdle()
    const [first, second] = turnCalls(h.llm).slice(-2)
    assert.equal(textOf(first!.messages[0]).startsWith('[更早经历的交接记录'), false)
    assert.equal(textOf(second!.messages[0]).startsWith('[更早经历的交接记录'), false)
    // This turn's own prefix and thinking block are kept as they were
    assert.deepEqual(second!.messages.slice(0, first!.messages.length), first!.messages)
    assert.ok(second!.messages.at(-2)!.content.some((p) => p.type === 'tool_call' && p.name === 'get_status'))
    assert.equal(second!.messages.at(-2)!.content.some((p) => p.type === 'opaque'), true)
    assertToolPairs(second!.messages)
    // Swapped in when this turn ended: note + the turns that weren't replaced + this turn (its thinking block was
    // cleared, since the prefix changed)
    assert.equal(h.agent.state('work').compacting, undefined)
    const after = h.history.get()
    const thisTurn = after.turns.at(-1)!
    assert.ok(thisTurn.id > upTo)
    assert.deepEqual(after.turns.map((turn) => turn.id), [...snapshot.filter((id) => id > writing.to), thisTurn.id])
    assert.equal(
      thisTurn.messages.flatMap((m) => (m.role === 'assistant' ? m.content.filter((p) => p.type === 'opaque') : [])).length,
      0,
    )
    assert.ok(
      logOf(h, 'work').some((text) => new RegExp(`^这份交接记录是在后台写的：从开始写到换进去 \\d+ 秒，这期间这条线照常跑了 1 轮；换进去时把这期间新记进历史的 1 轮（第 ${thisTurn.id} 轮）原样接在了后面。$`).test(text)),
      logOf(h, 'work').join('\n'),
    )
    // Only the next turn sees the new handoff note
    h.agent.handleEvent(told('再看一眼'))
    await h.agent.whenIdle()
    const nextReq = turnCalls(h.llm).at(-1)!
    assert.ok(textOf(nextReq.messages[0]).startsWith(`[更早经历的交接记录：第 ${writing.from} 轮到第 ${writing.to} 轮`))
  })

  it('写的这段时间里历史被别的路径整个换过（面板上清空了）：写回来的这份不用，历史照现在的样子，日志写明为什么；这期间面板上“现在就压”如实说后台在写', async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    const { pen } = await startWriting(h, 'work')
    // A line writes only one at a time: a real compaction from the panel answers busy
    assert.deepEqual(await h.agent.compactNow('work', {}), { ok: false, reason: 'busy', message: '干活线后台正在写一份交接记录，等它回来再压（或者带 dryRun 只试不存）' })
    // The history is cleared on the panel (which is what POST /api/history/clear does), and another turn runs after
    // that
    h.history.clear()
    h.llm.pad = 100
    await oneTurn(h, 'work', 7)
    const now = structuredClone(h.history.get())
    assert.equal(now.turns.length, 1)
    pen.open()
    await h.agent.whenIdle()
    assert.deepEqual(h.history.get(), now)
    assert.ok(logOf(h, 'work').some((text) => /^后台写的交接记录没有用：写的这 \d+ 秒里这条线的历史被别的路径整个换过（面板上清空了历史，或者别处压过一次），这一份是照换之前的历史写的。历史照现在的样子，没动。$/.test(text)))
    assert.equal(logOf(h, 'work').some((text) => text.startsWith('这份交接记录是在后台写的')), false)
  })

  it('后台那份还没回来、上下文又过了阈值的 1.5 倍：这条线等它回来再接下一轮，日志写明在等', async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    const { threshold, pen } = await startWriting(h, 'work')
    // This turn wrote a very long text: past 1.5 times the threshold at once
    h.llm.enqueue(reply(`很长。${'话'.repeat(Math.round(threshold * 1.4))}`))
    h.agent.handleEvent(told('做第 7 件'))
    await waitFor('the line waits for the record', () => logOf(h, 'work').some((text) => text.endsWith('这条线等它回来再接下一轮。')))
    const waiting = logOf(h, 'work').find((text) => text.endsWith('这条线等它回来再接下一轮。'))!
    assert.match(waiting, new RegExp(`^上下文约 \\d+ token，超过了阈值的 1\\.5 倍（${Math.round(threshold * 1.5)} token），后台那份交接记录还没写完：这条线等它回来再接下一轮。$`))
    assert.ok(Number(/上下文约 (\d+) token/.exec(waiting)![1]) > threshold * 1.5)
    // In the state: no turn is running, but the background one is being written and this line is waiting for it
    assert.deepEqual([h.agent.state('work').turn, h.agent.state('work').compacting?.waiting], [null, true])
    // It still occupies the line: what arrives now queues, and no new turn starts
    const asked = turnCalls(h.llm).length
    h.agent.handleEvent(told('做第 8 件'))
    await sleep(100)
    assert.deepEqual([h.agent.statusOf('work').busy, h.agent.statusOf('work').pending, turnCalls(h.llm).length], [true, 1, asked])
    pen.open()
    await h.agent.whenIdle()
    // Only once it has returned and been swapped in is the 8th job taken up
    assert.equal(h.history.get().summary, '后台写的记录')
    assert.ok(turnCalls(h.llm).length > asked)
    assert.ok(textOf(turnCalls(h.llm)[asked]!.messages[0]).startsWith('[更早经历的交接记录'))
    assert.ok(logOf(h, 'work').some((text) => text.startsWith('这份交接记录是在后台写的')))
  })

  it('后台没有在写的那份、上下文却一下子过了阈值的 1.5 倍：就地压，写完才接下一轮', async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    for (let n = 1; n <= 5; n++) {
      h.agent.handleEvent(told(`做第 ${n} 件`))
      await h.agent.whenIdle()
    }
    const threshold = h.agent.contextTokens('work')
    h.settings.historyTokenThreshold = threshold
    const pen = held('<summary>就地写的记录</summary>')
    h.llm.writer = pen.writer
    h.llm.enqueue(reply(`很长。${'话'.repeat(Math.round(threshold * 1.8))}`))
    h.agent.handleEvent(told('做第 6 件'))
    await waitFor('the record is being written', () => h.llm.writes.length === 1)
    assert.ok(logOf(h, 'work').some((text) => new RegExp(`^上下文约 \\d+ token，超过了阈值的 1\\.5 倍（${Math.round(threshold * 1.5)} token），后台没有在写的交接记录：就地压，写完再接下一轮。$`).test(text)))
    // The line is occupied: what arrives now queues; the state doesn't say "writing in the background"
    const asked = turnCalls(h.llm).length
    h.agent.handleEvent(told('做第 7 件'))
    await sleep(100)
    assert.deepEqual([h.agent.statusOf('work').busy, h.agent.statusOf('work').pending, turnCalls(h.llm).length, h.agent.state('work').compacting], [true, 1, asked, undefined])
    pen.open()
    await h.agent.whenIdle()
    assert.equal(h.history.get().summary, '就地写的记录')
    assert.ok(textOf(turnCalls(h.llm)[asked]!.messages[0]).startsWith('[更早经历的交接记录'))
  })

  it('后台没写成：历史一个字不动、一轮都不丢，日志写明几分钟以后再试；这之前的一轮结束时不再试，到点以后的一轮结束时再在后台写', async (t) => {
    let later = 0
    const h = harness(() => Date.now() + later)
    t.onTestFinished(h.cleanup)
    const { pen } = await startWriting(h, 'work')
    const before = structuredClone(h.history.get())
    pen.open(new Error('model is down'))
    await h.agent.whenIdle()
    assert.deepEqual(h.history.get(), before)
    const failed = h.log.recent(0, 1000).filter((e) => e.agent === 'work' && e.kind === 'error' && e.text.startsWith('后台写的交接记录没写成'))
    assert.deepEqual(
      failed.map((e) => e.text.replace(/\d+ (字符|秒)/g, 'N $1')),
      ['后台写的交接记录没写成：model is down（写它调了 1 次模型、给它看了 N 字符、等了 N 秒）。历史没动，没有丢掉任何一轮；5 分钟以后再在后台试，在那之前上下文超过阈值的 1.5 倍就就地压。'],
    )
    // A turn four minutes later still ends above the threshold, but it isn't time to try again yet: nothing is
    // written
    h.llm.pad = 100
    later = 4 * 60_000
    h.agent.handleEvent(told('做第 7 件'))
    await h.agent.whenIdle()
    assert.equal(h.llm.writes.length, 1)
    assert.equal(h.history.get().summary, '')
    // Five minutes have passed: at the end of this turn it writes in the background again, and this time it works
    later = 5 * 60_000 + 1000
    h.llm.writer = async () => reply('<summary>第二次写成的记录</summary>')
    h.agent.handleEvent(told('做第 8 件'))
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.writes.length, h.history.get().summary], [2, '第二次写成的记录'])
  })

  it('模型说上下文太长：后台在写的那份先停掉（它的请求被中止，结果不用），改成就地强制压，压完重试这一步', async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    const pen = held('<summary>后台那份（不该用上）</summary>')
    await startWriting(h, 'work', pen)
    h.llm.writer = async (req, n) => (n === 1 ? pen.writer(req) : reply('<summary>强制压出来的记录</summary>'))
    h.llm.enqueue(new LlmError('context_length', 'prompt is too long', { status: 400 }), reply('好的'))
    h.agent.handleEvent(told('做第 7 件'))
    await h.agent.whenIdle()
    assert.equal(pen.signals[0]!.aborted, true)
    assert.equal(h.llm.writes.length, 2)
    assert.equal(h.history.get().summary, '强制压出来的记录')
    assert.equal(sentToTalk(h).at(-1), '好的')
    const log = logOf(h, 'work')
    const at = log.indexOf('模型说上下文太长，先压缩历史再试一次。')
    assert.ok(at >= 0 && log[at + 1] === '后台正在写的那份交接记录停掉了：模型说上下文太长，改成就地压。', log.join('\n'))
    assert.equal(log.some((text) => text.startsWith('这份交接记录是在后台写的')), false)
    // The aborted call is truthfully in the log
    assert.ok(h.log.recent(0, 1000).some((e) => e.kind === 'model_call' && e.call?.state === 'failed' && e.call.error === '后台写的这份交接记录停掉了（大脑在停，或者模型说上下文太长、改成了就地压）'))
    // The background one finishes on its own and isn't swapped in any more
    await sleep(50)
    assert.equal(h.history.get().summary, '强制压出来的记录')
  })

  it('叫停干活线不影响后台那份：照写，回来照换', async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    const { pen } = await startWriting(h, 'work')
    await h.agent.stopWork('主人在面板上叫停', 'panel')
    assert.equal(pen.signals[0]!.aborted, false)
    assert.ok(h.agent.state('work').compacting)
    pen.open()
    await h.agent.whenIdle()
    assert.equal(h.history.get().summary, '后台写的记录')
  })

  it('大脑停下时后台那份停掉：不换进去，也不落盘', async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    const { pen } = await startWriting(h, 'work')
    const file = path.join(h.dir, 'history.json')
    const onDisk = fs.readFileSync(file, 'utf8')
    const inMemory = structuredClone(h.history.get())
    await h.agent.stop()
    assert.equal(pen.signals[0]!.aborted, true)
    await sleep(50)
    assert.deepEqual(h.history.get(), inMemory)
    assert.equal(fs.readFileSync(file, 'utf8'), onDisk)
  })

  it('开关（limits.backgroundCompaction）默认开着；配置里写 false 就关，写别的当没写', () => {
    assert.equal(DEFAULT_LIMITS.backgroundCompaction, true)
    assert.equal(normalizeConfig({}).bot.limits.backgroundCompaction, true)
    assert.equal(normalizeConfig({ bot: { limits: { backgroundCompaction: false } } }).bot.limits.backgroundCompaction, false)
    assert.equal(normalizeConfig({ bot: { limits: { backgroundCompaction: 'no' } } }).bot.limits.backgroundCompaction, true)
  })
})
