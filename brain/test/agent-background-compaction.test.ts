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
  writer: (req: GenerateRequest, n: number) => Promise<GenerateResult> = async () => reply('<summary>Note</summary>')

  constructor() {
    super()
    this.auto = () => reply(`Done.${'话'.repeat(this.pad)}`)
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
function held(text = '<summary>The note written in the background</summary>') {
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

const NAME: Record<LineName, string> = { talk: 'The talk line', work: 'The work line' }

/** Something that wakes this line: for the talk line Steve speaking, for the work line a job from the talk line. */
function event(line: LineName, n: number) {
  return line === 'talk' ? chat('Steve', `Alu message ${n}`) : told(`Do job ${n}`)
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

describe('writing the handoff note in the background', () => {
  for (const line of ['work', 'talk'] as const) {
    it(`${NAME[line]}: past the threshold it is written in the background while this line takes its next turn as usual; when it comes back it is swapped in: the note + the turns of the snapshot that weren't replaced + the turns new in the meantime (unchanged, in order, none twice and none missing)`, async (t) => {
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
      const begun = logOf(h, line).filter((text) => text.includes(': started writing'))
      assert.equal(begun.length, 1)
      assert.match(begun[0]!, new RegExp(`^The history is over the threshold \\(the context is about \\d+ tokens\\): started writing ${writing.turns} earlier turns \\(turns ${writing.from}–${writing.to}\\) into a handoff note in the background, and this line keeps running as usual\\. Once written, it is swapped in before the next turn, with the turns after turn ${upTo} following it unchanged\\.$`))

      // While it was writing, the line ran two more turns (no longer waiting for it to finish); a line writes only
      // one at a time
      llm.pad = 100
      await oneTurn(h, line, 7)
      await oneTurn(h, line, 8)
      assert.equal(llm.writes.length, 1)
      assert.ok(h.agent.state(line).compacting)
      assert.equal(h.agent.state(line).compacting!.waiting, undefined)
      // These two turns still saw the original history: no handoff note at the front
      for (const req of turnCalls(llm).slice(-2)) assert.equal(textOf(req.messages[0]).startsWith('[Handoff note for earlier history'), false)
      const newer = history.get().turns.filter((turn) => turn.id > upTo)
      assert.equal(newer.length, 2)
      const newerBytes = JSON.stringify(newer)

      pen.open()
      await h.agent.whenIdle()
      const after = history.get()
      assert.equal(after.summary, 'The note written in the background')
      assert.deepEqual(after.summaryOf, { from: writing.from, to: writing.to, turns: writing.turns })
      // The turns of the snapshot that weren't replaced, then the two new ones: in order, none repeated or missing
      const kept = snapshot.filter((id) => id > writing.to)
      assert.deepEqual(after.turns.map((turn) => turn.id), [...kept, ...newer.map((turn) => turn.id)])
      // Not a byte of the two new turns changed
      assert.equal(JSON.stringify(after.turns.slice(-2)), newerBytes)
      assertToolPairs(after.turns.flatMap((turn) => turn.messages))
      assert.equal(h.agent.state(line).compacting, undefined)
      const swapped = logOf(h, line).filter((text) => text.startsWith('This handoff note was written in the background'))
      assert.equal(swapped.length, 1)
      assert.match(swapped[0]!, new RegExp(`^This handoff note was written in the background, \\d+ s from start to swap-in\\. Turns this line ran meanwhile: 2; turns added to the history meanwhile and attached after it unchanged: 2 \\(turns ${newer[0]!.id}–${newer[1]!.id}\\)\\.$`))

      // What the next turn sends to the model: the note is at the front, opening with up to which turn it goes and
      // that the turns after it are newer
      h.agent.handleEvent(event(line, 9))
      await h.agent.whenIdle()
      const sent = turnCalls(llm).at(-1)!.messages
      assert.ok(
        textOf(sent[0]).startsWith(`[Handoff note for earlier history: what happened in turns ${writing.from} to ${writing.to} (${writing.turns} turns) was replaced by the note below, and the original text of those turns is no longer in your conversation history. This note covers events up to the end of turn ${writing.to}, and every turn that follows the note is newer.`),
        textOf(sent[0]).slice(0, 200),
      )
      assert.ok(textOf(sent[0]).endsWith('\nThe note written in the background'))
      assertToolPairs(sent)
    })
  }

  it("A turn of the work line is long, and the note comes back in the middle of it: within this turn the prefix and thinking blocks stay as they are (without breaking this turn's cache), it is swapped in at the end of the turn, and only the next turn uses the new history", async (t) => {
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
    }, reply('Had a look'))
    h.agent.handleEvent(told('Take a look at the state'))
    await h.agent.whenIdle()
    const [first, second] = turnCalls(h.llm).slice(-2)
    assert.equal(textOf(first!.messages[0]).startsWith('[Handoff note for earlier history'), false)
    assert.equal(textOf(second!.messages[0]).startsWith('[Handoff note for earlier history'), false)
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
      logOf(h, 'work').some((text) => new RegExp(`^This handoff note was written in the background, \\d+ s from start to swap-in\\. Turns this line ran meanwhile: 1; turns added to the history meanwhile and attached after it unchanged: 1 \\(turn ${thisTurn.id}\\)\\.$`).test(text)),
      logOf(h, 'work').join('\n'),
    )
    // Only the next turn sees the new handoff note
    h.agent.handleEvent(told('Take another look'))
    await h.agent.whenIdle()
    const nextReq = turnCalls(h.llm).at(-1)!
    assert.ok(textOf(nextReq.messages[0]).startsWith(`[Handoff note for earlier history: what happened in turns ${writing.from} to ${writing.to}`))
  })

  it('While it is written, the history is replaced entirely some other way (cleared on the panel): the note that comes back isn\'t used, the history stays as it is now, and the log says why; meanwhile "compact now" on the panel truthfully says that it is being written in the background', async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    const { pen } = await startWriting(h, 'work')
    // A line writes only one at a time: a real compaction from the panel answers busy
    assert.deepEqual(await h.agent.compactNow('work', {}), { ok: false, reason: 'busy', message: 'The work line is writing a handoff note in the background; wait for it before compacting (or pass dryRun to only try it without saving)' })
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
    assert.ok(logOf(h, 'work').some((text) => /^The handoff note written in the background was not used: in the \d+ s it took to write, this line's history was replaced wholesale by another path \(the history was cleared on the panel, or it was compacted elsewhere\), and this note was written from the history before that\. The history stays as it is now, untouched\.$/.test(text)))
    assert.equal(logOf(h, 'work').some((text) => text.startsWith('This handoff note was written in the background')), false)
  })

  it("The one in the background isn't back yet and the context is over 1.5 times the threshold: this line waits for it before taking the next turn, and the log says that it is waiting", async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    const { threshold, pen } = await startWriting(h, 'work')
    // This turn wrote a very long text: past 1.5 times the threshold at once
    h.llm.enqueue(reply(`Long.${'话'.repeat(Math.round(threshold * 1.4))}`))
    h.agent.handleEvent(told('Do job 7'))
    await waitFor('the line waits for the record', () => logOf(h, 'work').some((text) => text.endsWith(': this line waits for it before taking the next turn.')))
    const waiting = logOf(h, 'work').find((text) => text.endsWith(': this line waits for it before taking the next turn.'))!
    assert.match(waiting, new RegExp(`^The context is about \\d+ tokens, more than 1\\.5 times the threshold \\(${Math.round(threshold * 1.5)} tokens\\), and the handoff note being written in the background is not done yet: this line waits for it before taking the next turn\\.$`))
    assert.ok(Number(/The context is about (\d+) tokens/.exec(waiting)![1]) > threshold * 1.5)
    // In the state: no turn is running, but the background one is being written and this line is waiting for it
    assert.deepEqual([h.agent.state('work').turn, h.agent.state('work').compacting?.waiting], [null, true])
    // It still occupies the line: what arrives now queues, and no new turn starts
    const asked = turnCalls(h.llm).length
    h.agent.handleEvent(told('Do job 8'))
    await sleep(100)
    assert.deepEqual([h.agent.statusOf('work').busy, h.agent.statusOf('work').pending, turnCalls(h.llm).length], [true, 1, asked])
    pen.open()
    await h.agent.whenIdle()
    // Only once it has returned and been swapped in is the 8th job taken up
    assert.equal(h.history.get().summary, 'The note written in the background')
    assert.ok(turnCalls(h.llm).length > asked)
    assert.ok(textOf(turnCalls(h.llm)[asked]!.messages[0]).startsWith('[Handoff note for earlier history'))
    assert.ok(logOf(h, 'work').some((text) => text.startsWith('This handoff note was written in the background')))
  })

  it('Nothing is being written in the background and the context suddenly goes over 1.5 times the threshold: compacted in place, and the next turn is taken only once it is written', async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    for (let n = 1; n <= 5; n++) {
      h.agent.handleEvent(told(`Do job ${n}`))
      await h.agent.whenIdle()
    }
    const threshold = h.agent.contextTokens('work')
    h.settings.historyTokenThreshold = threshold
    const pen = held('<summary>The note written in place</summary>')
    h.llm.writer = pen.writer
    h.llm.enqueue(reply(`Long.${'话'.repeat(Math.round(threshold * 1.8))}`))
    h.agent.handleEvent(told('Do job 6'))
    await waitFor('the record is being written', () => h.llm.writes.length === 1)
    assert.ok(logOf(h, 'work').some((text) => new RegExp(`^The context is about \\d+ tokens, more than 1\\.5 times the threshold \\(${Math.round(threshold * 1.5)} tokens\\), and no handoff note is being written in the background: compacting in place, and taking the next turn once that is done\\.$`).test(text)))
    // The line is occupied: what arrives now queues; the state doesn't say "writing in the background"
    const asked = turnCalls(h.llm).length
    h.agent.handleEvent(told('Do job 7'))
    await sleep(100)
    assert.deepEqual([h.agent.statusOf('work').busy, h.agent.statusOf('work').pending, turnCalls(h.llm).length, h.agent.state('work').compacting], [true, 1, asked, undefined])
    pen.open()
    await h.agent.whenIdle()
    assert.equal(h.history.get().summary, 'The note written in place')
    assert.ok(textOf(turnCalls(h.llm)[asked]!.messages[0]).startsWith('[Handoff note for earlier history'))
  })

  it("Writing in the background failed: the history isn't touched at all and no turn is lost, and the log says in how many minutes it is tried again; at the end of turns before that it isn't tried, and at the end of a turn after that it is written in the background again", async (t) => {
    let later = 0
    const h = harness(() => Date.now() + later)
    t.onTestFinished(h.cleanup)
    const { pen } = await startWriting(h, 'work')
    const before = structuredClone(h.history.get())
    pen.open(new Error('model is down'))
    await h.agent.whenIdle()
    assert.deepEqual(h.history.get(), before)
    const failed = h.log.recent(0, 1000).filter((e) => e.agent === 'work' && e.kind === 'error' && e.text.startsWith('The handoff note written in the background failed'))
    assert.deepEqual(
      failed.map((e) => e.text.replace(/\d+ (characters|s\b)/g, 'N $1')),
      ['The handoff note written in the background failed: model is down (writing it took 1 model call, showing it N characters, waiting N s). The history is untouched and no turn was dropped; trying again in the background in 5 min, and until then it compacts in place if the context goes over 1.5 times the threshold.'],
    )
    // A turn four minutes later still ends above the threshold, but it isn't time to try again yet: nothing is
    // written
    h.llm.pad = 100
    later = 4 * 60_000
    h.agent.handleEvent(told('Do job 7'))
    await h.agent.whenIdle()
    assert.equal(h.llm.writes.length, 1)
    assert.equal(h.history.get().summary, '')
    // Five minutes have passed: at the end of this turn it writes in the background again, and this time it works
    later = 5 * 60_000 + 1000
    h.llm.writer = async () => reply('<summary>The note written the second time</summary>')
    h.agent.handleEvent(told('Do job 8'))
    await h.agent.whenIdle()
    assert.deepEqual([h.llm.writes.length, h.history.get().summary], [2, 'The note written the second time'])
  })

  it('The model says the context is too long: the one being written in the background is stopped first (its request is aborted and its result not used), it is compacted by force in place instead, and then this step is tried again', async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    const pen = held("<summary>The one in the background (which shouldn't be used)</summary>")
    await startWriting(h, 'work', pen)
    h.llm.writer = async (req, n) => (n === 1 ? pen.writer(req) : reply('<summary>The note from forced compacting</summary>'))
    h.llm.enqueue(new LlmError('context_length', 'prompt is too long', { status: 400 }), reply('OK'))
    h.agent.handleEvent(told('Do job 7'))
    await h.agent.whenIdle()
    assert.equal(pen.signals[0]!.aborted, true)
    assert.equal(h.llm.writes.length, 2)
    assert.equal(h.history.get().summary, 'The note from forced compacting')
    assert.equal(sentToTalk(h).at(-1), 'OK')
    const log = logOf(h, 'work')
    const at = log.indexOf('The model says the context is too long; compacting the history first, then trying again.')
    assert.ok(at >= 0 && log[at + 1] === 'Stopped the handoff note being written in the background: the model says the context is too long, so compacting in place instead.', log.join('\n'))
    assert.equal(log.some((text) => text.startsWith('This handoff note was written in the background')), false)
    // The aborted call is truthfully in the log
    assert.ok(h.log.recent(0, 1000).some((e) => e.kind === 'model_call' && e.call?.state === 'failed' && e.call.error === 'The handoff note being written in the background was stopped (the brain is stopping, or the model said the context was too long and it switched to compacting in place)'))
    // The background one finishes on its own and isn't swapped in any more
    await sleep(50)
    assert.equal(h.history.get().summary, 'The note from forced compacting')
  })

  it("Halting the work line doesn't affect the one in the background: it is still written and swapped in", async (t) => {
    const h = harness()
    t.onTestFinished(h.cleanup)
    const { pen } = await startWriting(h, 'work')
    await h.agent.stopWork('The owner halted it on the panel', 'panel')
    assert.equal(pen.signals[0]!.aborted, false)
    assert.ok(h.agent.state('work').compacting)
    pen.open()
    await h.agent.whenIdle()
    assert.equal(h.history.get().summary, 'The note written in the background')
  })

  it('When the brain stops, the one in the background is stopped: not swapped in and not stored on disk', async (t) => {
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

  it('The switch (limits.backgroundCompaction) is on by default; false in the config turns it off, and any other value counts as absent', () => {
    assert.equal(DEFAULT_LIMITS.backgroundCompaction, true)
    assert.equal(normalizeConfig({}).bot.limits.backgroundCompaction, true)
    assert.equal(normalizeConfig({ bot: { limits: { backgroundCompaction: false } } }).bot.limits.backgroundCompaction, false)
    assert.equal(normalizeConfig({ bot: { limits: { backgroundCompaction: 'no' } } }).bot.limits.backgroundCompaction, true)
  })
})
