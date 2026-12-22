// Feedback book: when something seems wrong, the model records an entry with report_problem; the brain attaches the
// context of that moment and stores it in the data directory; the owner views, marks and exports entries on the
// panel.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { BridgeError } from '../src/bridge/protocol.ts'
import { FEEDBACK_LIMITS, FeedbackStore } from '../src/store/feedback.ts'
import type { FeedbackContext, FeedbackInput } from '../src/store/feedback.ts'
import { chat, makeAgent, reply, taskEnded, sentToTalk, told } from './agent-harness.ts'
import { tmpDir } from './helpers.ts'

const NOW = 1_800_000_000_000
const HOUR = 60 * 60 * 1000

const REPORT: FeedbackInput = {
  title: 'No tool to see which enchantment an enchanted book in a chest has',
  category: 'missing_tool',
  goal: 'The owner asked me to bring the enchanted book with "Fortune"',
  problem: 'list_containers only gives minecraft:enchanted_book, so the enchantment cannot be seen',
  wish: 'Items in containers come with an NBT summary',
}
const CONTEXT: FeedbackContext = { bot: 'Alu', brainVersion: '0.1.0', modVersion: '0.3.1', turn: 7, instruction: '[12:00:00] Steve says: Alu give me the Fortune book', recentTools: [], tasks: [] }

function store(t: { onTestFinished(fn: () => void): void }, opts: { secrets?: string[] } = {}) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  const clock = { now: NOW }
  const open = () => new FeedbackStore(tmp.dir, { now: () => clock.now, secrets: () => opts.secrets ?? [] })
  return { tmp, clock, open, book: open(), file: path.join(tmp.dir, 'feedback.jsonl') }
}

describe('feedback book: submitting', () => {
  it('The model notes something down while working: what it filled in is kept as it is, and the brain attaches the instruction of this turn verbatim, the latest tool calls and results, related tasks with failure codes, and versions; then it goes on working as usual', async (t) => {
    const s = store(t)
    const h = makeAgent({ feedback: s.book })
    t.onTestFinished(h.cleanup)
    // A task failing with no_material wakes it; it looks up an item and the tool reports an error; it records an
    // entry and then tells the owner as usual
    h.game.handlers['item.search'] = () => {
      throw new BridgeError('internal', 'NullPointerException in ItemSearch')
    }
    h.llm.enqueue(
      reply('', [{ name: 'find_item', input: { query: 'stone bricks' } }]),
      reply('', [{ name: 'report_problem', input: REPORT }]),
      reply('Not enough stone bricks, and the item lookup failed too, so I stop for now'),
    )
    h.agent.handleEvent(told('Finish the wall', [chat('Steve', 'Alu finish the wall')]))
    h.agent.handleEvent(taskEnded('t9', 'failed', { error: { code: 'no_material', message: '15 blocks were left unplaced for want of material' } }))
    await h.agent.whenIdle()

    const [report] = s.book.list()
    assert.ok(report)
    assert.deepEqual(
      { title: report.title, category: report.category, goal: report.goal, problem: report.problem, wish: report.wish, count: report.count, status: report.status },
      { ...REPORT, count: 1, status: 'new' },
    )
    const c = report.context
    assert.deepEqual([c.bot, c.brainVersion, c.modVersion, typeof c.turn], ['Alu', 'brain-under-test', 'mod-under-test', 'number'])
    // What woke this turn: the owner's original words and the reason of the failed task are both there
    assert.match(c.instruction, /Steve says: Alu finish the wall/)
    assert.match(c.instruction, /Task t9 \(flatten\) failed: no_material — 15 blocks were left unplaced for want of material/)
    assert.deepEqual(c.tasks, [{ id: 't9', type: 'flatten', state: 'failed', error: 'no_material' }])
    // The tool call before this entry: what was called, arguments, result, whether it was an error
    assert.equal(c.recentTools.length, 1)
    assert.deepEqual([c.recentTools[0]!.tool, c.recentTools[0]!.input, c.recentTools[0]!.isError], ['find_item', '{"query":"stone bricks"}', true])
    assert.match(c.recentTools[0]!.result, /^internal: NullPointerException in ItemSearch/)

    // The model learns that it was noted and nobody will answer; it goes on and leaves what people should know to the
    // talk line; the owner sees in the conversation log that an entry was recorded
    assert.match(h.llm.lastUserText(2), /^Noted as f1\. Nobody will answer it: carry on with what you were doing/)
    assert.deepEqual(sentToTalk(h), ['Not enough stone bricks, and the item lookup failed too, so I stop for now'])
    assert.ok(h.log.recent(0, 100).some((e) => e.kind === 'info' && e.text === `It added an entry to the feedback book (f1): ${REPORT.title}`))
  })

  it('The core prompts of both lines tell it when to note something down; the talk line can do it too, with the words of its own turn attached', async (t) => {
    const s = store(t)
    const h = makeAgent({ feedback: s.book })
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply('', [{ name: 'report_problem', input: REPORT }]), reply('Noted'))
    h.agent.handleEvent(chat('Steve', 'Alu can you not look up stone bricks'))
    h.agent.handleEvent(told('Go to the storage'))
    await h.agent.whenIdle()
    assert.match(h.llm.requests[0]!.system, /Ordinary game difficulty is not a bug; only when something is still wrong after that, or what a tool reported contradicts what actually happened, record it with report_problem, with the evidence and what is still uncertain\./)
    assert.match(h.talk.requests[0]!.system, /When the tools fall short, a result is wrong, or a manual doesn't match reality: record it with report_problem\. It is for the maintainers to read; nobody replies there\./)
    const [report] = s.book.list()
    assert.match(report!.context.instruction, /Steve says: Alu can you not look up stone bricks/)
  })
})

describe("feedback book: the same problem doesn't flood it", () => {
  it('With the same kind and title, submitting again within a day only adds to the count; another title, a day later, or the earlier entry having been dealt with makes a new entry', async (t) => {
    const s = store(t)
    const first = s.book.submit(REPORT, CONTEXT)
    assert.deepEqual('full' in first ? null : [first.report.id, first.merged], ['f1', false])
    s.clock.now += 2 * HOUR
    // A title differing in case and whitespace counts as the same; the other text the model wrote this time doesn't
    // overwrite the first
    const again = s.book.submit({ ...REPORT, title: `  ${REPORT.title} `, problem: 'It happened again' }, { ...CONTEXT, turn: 9 })
    assert.deepEqual('full' in again ? null : [again.report.id, again.merged, again.report.count, again.report.problem], ['f1', true, 2, REPORT.problem])
    assert.deepEqual(s.book.list().map((r) => [r.id, r.count, r.time, r.lastTime]), [['f1', 2, NOW, NOW + 2 * HOUR]])

    const other = s.book.submit({ ...REPORT, title: 'Cannot find the way to the Nether' }, CONTEXT)
    assert.deepEqual('full' in other ? null : [other.report.id, other.merged], ['f2', false])
    const otherCategory = s.book.submit({ ...REPORT, category: 'tool_problem' }, CONTEXT)
    assert.deepEqual('full' in otherCategory ? null : otherCategory.report.id, 'f3')

    // More than a day after the last one: a new entry
    s.clock.now += 25 * HOUR
    const nextDay = s.book.submit(REPORT, CONTEXT)
    assert.deepEqual('full' in nextDay ? null : [nextDay.report.id, nextDay.merged], ['f4', false])
    // Appearing again after the owner marked it as handled: also a new entry (it wasn't fixed)
    s.book.setStatus('f4', 'handled')
    s.clock.now += HOUR
    const afterFix = s.book.submit(REPORT, CONTEXT)
    assert.deepEqual('full' in afterFix ? null : [afterFix.report.id, afterFix.merged], ['f5', false])
    // Newest first
    assert.deepEqual(s.book.list().map((r) => r.id), ['f5', 'f4', 'f2', 'f3', 'f1'])
  })

  it("The number of new entries per day is limited: more aren't noted, and the model is told", async (t) => {
    const s = store(t)
    for (let i = 0; i < FEEDBACK_LIMITS.perDay; i++) assert.equal('full' in s.book.submit({ ...REPORT, title: `Problem ${i}` }, CONTEXT), false)
    assert.deepEqual(s.book.submit({ ...REPORT, title: 'Yet another' }, CONTEXT), { full: true })
    // Problems already recorded can still go up in count
    assert.equal('full' in s.book.submit({ ...REPORT, title: 'Problem 3' }, CONTEXT), false)
    assert.equal(s.book.list().length, FEEDBACK_LIMITS.perDay)
    s.clock.now += 25 * HOUR
    assert.equal('full' in s.book.submit({ ...REPORT, title: 'From the next day' }, CONTEXT), false)
  })
})

describe('feedback book: the scene attached', () => {
  it('What is too long is cut, stating how much was cut: the instruction and the parameters and results of tools each have a limit, and only the latest tool calls are kept', (t) => {
    const s = store(t)
    const calls = Array.from({ length: 10 }, (_, i) => ({ tool: `tool_${i}`, input: `{"n":${i},"pad":"${'p'.repeat(1000)}"}`, result: `result ${i} ${'r'.repeat(3000)}`, ...(i === 9 ? { isError: true } : {}) }))
    const res = s.book.submit({ ...REPORT, problem: 'x'.repeat(5000) }, { ...CONTEXT, instruction: `Your owner says:${' a long sentence'.repeat(400)}`, recentTools: calls, tasks: Array.from({ length: 30 }, (_, i) => ({ id: `t${i}` })) })
    assert.ok(!('full' in res))
    const { report } = res
    const cut = (text: string, max: number, original: number) => {
      assert.equal(text.slice(max), `…[${original - max} more characters]`)
      assert.equal(text.slice(0, 4), text.slice(0, 4).trim())
    }
    cut(report.problem, FEEDBACK_LIMITS.problem, 5000)
    cut(report.context.instruction, FEEDBACK_LIMITS.instruction, 'Your owner says:'.length + ' a long sentence'.length * 400)
    assert.ok(report.context.instruction.startsWith('Your owner says: a long sentence'))
    // The 6 nearest to the problem: the 4th to the 9th
    assert.deepEqual(report.context.recentTools.map((c) => c.tool), ['tool_4', 'tool_5', 'tool_6', 'tool_7', 'tool_8', 'tool_9'])
    const last = report.context.recentTools.at(-1)!
    assert.equal(last.isError, true)
    assert.ok(last.input.startsWith('{"n":9,"pad":"ppp'))
    cut(last.input, FEEDBACK_LIMITS.toolInput, calls[9]!.input.length)
    cut(last.result, FEEDBACK_LIMITS.toolResult, calls[9]!.result.length)
    assert.deepEqual(report.context.tasks.map((x) => x.id), Array.from({ length: 10 }, (_, i) => `t${20 + i}`))
    // An entry's size is limited: the limits of all fields together, plus a little for the frame
    const L = FEEDBACK_LIMITS
    const budget = L.title + L.goal + L.problem + L.wish + L.instruction + L.tools * (L.toolInput + L.toolResult) + 1500
    assert.ok(JSON.stringify(report).length < budget, `one report stays within ${budget} characters (${JSON.stringify(report).length})`)
  })

  it("No secrets: this brain's real keys and passwords, and strings that look like keys, are removed before saving", (t) => {
    const s = store(t, { secrets: ['panel-password-123', 'bridge-token-abcdef', 'my-api-key-0001'] })
    const res = s.book.submit(
      { ...REPORT, problem: 'The owner sent me the password panel-password-123' },
      {
        ...CONTEXT,
        instruction: 'Your owner says to you from the panel: the key is my-api-key-0001, and also sk-live-ABCDEFGHIJKLMNOP-9876',
        recentTools: [{ tool: 'say', input: '{"message":"Authorization: Bearer abcdefghijklmnop123456"}', result: 'token bridge-token-abcdef' }],
      },
    )
    assert.ok(!('full' in res))
    const saved = fs.readFileSync(s.file, 'utf8')
    for (const secret of ['panel-password-123', 'bridge-token-abcdef', 'my-api-key-0001', 'sk-live-ABCDEFGHIJKLMNOP-9876', 'abcdefghijklmnop123456']) {
      assert.equal(saved.includes(secret), false, secret)
    }
    assert.equal(res.report.problem, 'The owner sent me the password [redacted]')
    assert.equal(res.report.context.instruction, 'Your owner says to you from the panel: the key is [redacted], and also [redacted]')
  })
})

describe('feedback book: saving', () => {
  it("Entries, counts added and statuses set are all there after the brain restarts; the file is only appended to, and one broken line doesn't affect the others", (t) => {
    const s = store(t)
    s.book.submit(REPORT, { ...CONTEXT, recentTools: [{ tool: 'find_item', input: '{}', result: 'ok' }], tasks: [{ id: 't1', error: 'stuck' }] })
    const afterFirst = fs.readFileSync(s.file, 'utf8')
    s.clock.now += HOUR
    s.book.submit(REPORT, CONTEXT)
    s.book.submit({ ...REPORT, title: 'Another problem', category: 'cannot_do' }, CONTEXT)
    s.book.setStatus('f1', 'seen')
    s.book.setStatus('f2', 'handled')
    // What was written before wasn't changed by a single character
    assert.ok(fs.readFileSync(s.file, 'utf8').startsWith(afterFirst))
    fs.appendFileSync(s.file, '{"t":"report","id":"f9","report":{"title":"cut off\n')

    const reopened = s.open()
    assert.deepEqual(reopened.list().map((r) => [r.id, r.title, r.category, r.count, r.status, r.time, r.lastTime]), [
      ['f2', 'Another problem', 'cannot_do', 1, 'handled', NOW + HOUR, NOW + HOUR],
      ['f1', REPORT.title, 'missing_tool', 2, 'seen', NOW, NOW + HOUR],
    ])
    assert.deepEqual(reopened.get('f1')!.context, { ...CONTEXT, recentTools: [{ tool: 'find_item', input: '{}', result: 'ok' }], tasks: [{ id: 't1', error: 'stuck' }] })
    assert.equal(reopened.unread(), 0)
    // Further entries continue the numbering
    const next = reopened.submit({ ...REPORT, title: 'A third problem' }, CONTEXT)
    assert.equal('full' in next ? '' : next.report.id, 'f3')
    assert.equal(reopened.unread(), 1)
  })
})

describe('feedback book: one for a squad', () => {
  it('Two brains write the same file: each sees what the other noted and marked, numbers never repeat, the same problem from another bot adds to the count, and the daily limit is per bot', (t) => {
    const s = store(t)
    const alpha = s.book
    const beta = s.open()
    const a = alpha.submit(REPORT, CONTEXT)
    assert.ok('report' in a)
    const b = beta.submit({ ...REPORT, title: 'Another thing' }, { ...CONTEXT, bot: 'Beta' })
    assert.ok('report' in b)
    assert.deepEqual([a.report.id, b.report.id], ['f1', 'f2'])
    assert.deepEqual(alpha.list().map((r) => [r.id, r.context.bot]).sort(), [['f1', 'Alu'], ['f2', 'Beta']])

    // The same problem, met by the other bot
    const again = beta.submit(REPORT, { ...CONTEXT, bot: 'Beta' })
    assert.ok('report' in again && again.merged)
    assert.equal(alpha.get('f1')?.count, 2)

    // Marked on one brain's panel, seen on the other's
    alpha.setStatus('f2', 'handled')
    assert.equal(beta.get('f2')?.status, 'handled')
    assert.equal(beta.unread(), 1)

    // One bot filling its day leaves room for the other
    for (let i = 0; i < FEEDBACK_LIMITS.perDay; i++) beta.submit({ ...REPORT, title: `Loop ${i}` }, { ...CONTEXT, bot: 'Beta' })
    assert.ok('full' in beta.submit({ ...REPORT, title: 'One more' }, { ...CONTEXT, bot: 'Beta' }))
    assert.ok('report' in alpha.submit({ ...REPORT, title: 'One more' }, CONTEXT))
    assert.equal(fs.existsSync(`${s.file}.lock`), false)
  })

  it("A lock left by a brain that died doesn't stop the others for long", (t) => {
    const s = store(t)
    fs.writeFileSync(`${s.file}.lock`, '')
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(`${s.file}.lock`, old, old)
    assert.ok('report' in s.book.submit(REPORT, CONTEXT))
  })

  it("A bot's own book goes into the squad's once: entries keep their number where it is free and get a new one where it isn't, with their counts and statuses", (t) => {
    const squad = store(t)
    const leader = store(t)
    const member = store(t)
    leader.book.submit(REPORT, CONTEXT)
    leader.book.submit({ ...REPORT, title: 'Second' }, CONTEXT)
    leader.book.setStatus('f2', 'handled')
    member.book.submit({ ...REPORT, title: 'From the member' }, { ...CONTEXT, bot: 'Beta' })
    member.clock.now += HOUR
    member.book.submit({ ...REPORT, title: 'From the member' }, { ...CONTEXT, bot: 'Beta' })
    member.book.setStatus('f1', 'seen')

    assert.equal(squad.book.adopt(leader.tmp.dir), 2)
    assert.equal(squad.book.adopt(member.tmp.dir), 1)
    assert.deepEqual(
      squad.open().list().map((r) => [r.id, r.title, r.context.bot, r.count, r.status]).sort(),
      [
        ['f1', REPORT.title, 'Alu', 1, 'new'],
        ['f2', 'Second', 'Alu', 1, 'handled'],
        ['f3', 'From the member', 'Beta', 2, 'seen'],
      ],
    )
    // Taken in once: the old file has another name now
    assert.equal(fs.existsSync(member.file), false)
    assert.equal(fs.existsSync(`${member.file}.moved`), true)
    assert.equal(squad.book.adopt(member.tmp.dir), 0)
    // A bot in no squad: its book is where it always was
    assert.equal(leader.open().adopt(leader.tmp.dir), 0)
    const next = squad.book.submit({ ...REPORT, title: 'After' }, CONTEXT)
    assert.ok('report' in next && next.report.id === 'f4')
  })
})
