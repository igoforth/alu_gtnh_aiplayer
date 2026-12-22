import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { ActivityLog } from '../src/store/activity-log.ts'
import type { ActivityInput } from '../src/store/activity-log.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { LINE_TOOLS, runTool } from '../src/tools/index.ts'
import type { LineName } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/types.ts'
import { DEFAULT_MANUALS_DIR, FakeGame, chat, makeAgent, reply, taskEnded, told } from './agent-harness.ts'
import type { GenerateRequest } from '../src/llm/index.ts'
import { tmpDir } from './helpers.ts'

/** A moment in local time (months count from 1). */
const at = (month: number, day: number, hour: number, minute: number, second = 0): number => new Date(2026, month - 1, day, hour, minute, second).getTime()
const NOW = at(11, 11, 18, 0)

/**
 * An activity log of two days (on disk, with only the last few entries in memory): yesterday in turn 3 the owner
 * asked for something and a chest was looked up; today in turn 7 the talk line handed over a job,
 * and in turn 8 the work line looked something up with a very long result.
 */
function setup(t: { onTestFinished(fn: () => void): void }, opts: { line?: LineName; memoryLimit?: number; maxResultChars?: number } = {}) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  const log = new ActivityLog(tmp.dir, { memoryLimit: opts.memoryLimit ?? 4 })
  const add = (time: number, entry: ActivityInput) => log.add({ ...entry, time })
  // Yesterday
  add(at(11, 10, 9, 0, 0), { kind: 'chat', who: 'Steve', text: 'Alu put the steel plates into the second chest from the left, do not touch the red one' })
  add(at(11, 10, 9, 0, 1), { kind: 'turn', agent: 'work', turn: 3, text: 'Turn 3 started: Steve says: Alu put the steel plates into the second chest from the left…', detail: '[For you to handle]\n[09:00:00] Steve says: Alu put the steel plates into the second chest from the left, do not touch the red one\n\n[Current state]\nAlu: online at (10,64,-4)' })
  add(at(11, 10, 9, 0, 5), { kind: 'tool_call', agent: 'work', turn: 3, step: 1, source: 'model', who: 'list_containers', text: '{"radius":8}' })
  add(at(11, 10, 9, 0, 6), { kind: 'tool_result', agent: 'work', turn: 3, step: 1, source: 'model', who: 'list_containers', text: '2 containers within 8 blocks.', detail: '2 containers within 8 blocks.\nChest at (12,64,-4): 64× Steel Plate [gregtech:gt.metaitem.01/17305]\nChest at (13,64,-4): empty' })
  add(at(11, 10, 9, 0, 9), { kind: 'model_text', agent: 'work', turn: 3, step: 2, text: 'The steel plates are in the chest at (12,64,-4), I leave the red one alone.' })
  add(at(11, 10, 9, 0, 10), { kind: 'model_call', agent: 'work', turn: 3, step: 2, text: 'Step 2: thought for 3 s', call: { state: 'done', purpose: 'turn', startedAt: at(11, 10, 9, 0, 7), step: 2 } })
  // Today
  add(at(11, 11, 14, 30, 0), { kind: 'command', who: 'Panel', text: 'See what the blast furnace is missing' })
  add(at(11, 11, 14, 30, 2), { kind: 'say', agent: 'talk', turn: 7, step: 1, who: 'Alu', text: 'OK, I will have the body look at the blast furnace.' })
  add(at(11, 11, 14, 30, 3), { kind: 'relay', agent: 'talk', turn: 7, step: 1, text: 'Talk line → work line: See what the blast furnace is missing', relay: { type: 'tell', from: 'talk', to: 'work', quotes: 1 } })
  add(at(11, 11, 14, 30, 8), { kind: 'tool_call', agent: 'work', turn: 8, step: 1, source: 'model', who: 'inspect_block', text: '{"x":5,"y":64,"z":9,"detail":true}' })
  add(at(11, 11, 14, 30, 9), { kind: 'tool_result', agent: 'work', turn: 8, step: 1, source: 'model', who: 'inspect_block', text: 'Electric Blast Furnace at (5,64,9): incomplete structure.', detail: `Electric Blast Furnace at (5,64,9): incomplete structure.\n${'coil row. '.repeat(1200)}END OF RESULT` })
  add(at(11, 11, 14, 31, 0), { kind: 'error', agent: 'work', turn: 8, text: 'The model call failed: timeout. Trying again in 30 s.' })
  const ctx: ToolContext = {
    botName: 'Alu',
    line: opts.line ?? 'work',
    bridge: new BridgeApi(new FakeGame()),
    memory: new MemoryStore(tmp.dir, () => 4000),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, `${tmp.dir}/manuals`),
    reminders: { add: (dueAt) => ({ id: 'r1', dueAt }) },
    activityLog: log,
    ...(opts.maxResultChars !== undefined ? { maxResultChars: () => opts.maxResultChars! } : {}),
    hooks: {},
    now: () => NOW,
  }
  const read = async (input: unknown) => {
    const res = await runTool(LINE_TOOLS[opts.line ?? 'work'], ctx, 'read_log', input)
    return { text: res.content, data: res.data as any, isError: res.isError === true }
  }
  return { log, read }
}

describe('read_log: paging through its own activity log', () => {
  it("Reading by turn number (a turn no longer in the conversation history nor in memory): the message at its start, every tool call and result and the text it wrote, in order from the beginning; the accounting of model calls isn't given unless asked for", async (t) => {
    const { read } = setup(t)
    const res = await read({ turn: 3 })
    assert.equal(
      res.text,
      [
        'Activity log, turn 3: 4 entries match; here are #2–#5 (4), oldest first.',
        '#2 [11-10 09:00:01] work turn 3 · turn: Turn 3 started: Steve says: Alu put the steel plates into the second chest from the left…',
        '    detail (172 chars): [For you to handle]',
        '    [09:00:00] Steve says: Alu put the steel plates into the second chest from the left, do not touch the red one',
        '    ',
        '    [Current state]',
        '    Alu: online at (10,64,-4)',
        '#3 [11-10 09:00:05] work turn 3 step 1 · tool_call list_containers: {"radius":8}',
        '#4 [11-10 09:00:06] work turn 3 step 1 · tool_result list_containers: 2 containers within 8 blocks.',
        '    detail (125 chars): 2 containers within 8 blocks.',
        '    Chest at (12,64,-4): 64× Steel Plate [gregtech:gt.metaitem.01/17305]',
        '    Chest at (13,64,-4): empty',
        '#5 [11-10 09:00:09] work turn 3 step 2 · model_text: The steel plates are in the chest at (12,64,-4), I leave the red one alone.',
        'The log goes back to 11-10 09:00:00; now is 11-11 18:00:00.',
      ].join('\n'),
    )
    // Programs get whole entries (with complete details)
    assert.deepEqual(res.data.entries.map((e: any) => [e.id, e.kind, e.turn]), [[2, 'turn', 3], [3, 'tool_call', 3], [4, 'tool_result', 3], [5, 'model_text', 3]])
    assert.deepEqual([res.data.matched, res.data.earlier, res.data.later], [4, 0, 0])
    // Model call accounts are given only when asked for
    const calls = await read({ turn: 3, kinds: ['calls'] })
    assert.match(calls.text, /1 entry matches; here is #6, oldest first\.\n#6 \[11-10 09:00:10\] work turn 3 step 2 · model_call: Step 2: thought for 3 s\n/)
  })

  it('Finding what the owner said by words: only the kind that others said; all the words have to be there', async (t) => {
    const { read } = setup(t)
    const res = await read({ query: 'steel red', kinds: ['heard'] })
    assert.equal(
      res.text,
      [
        'Activity log, containing "steel" and "red", kinds heard: 1 entry matches; here is #1, oldest first.',
        '#1 [11-10 09:00:00] · chat Steve: Alu put the steel plates into the second chest from the left, do not touch the red one',
        'The log goes back to 11-10 09:00:00; now is 11-11 18:00:00.',
      ].join('\n'),
    )
    // What came from the panel counts as "said by others" too; what it said itself is another kind
    assert.deepEqual((await read({ kinds: ['heard'] })).data.entries.map((e: any) => e.text), ['Alu put the steel plates into the second chest from the left, do not touch the red one', 'See what the blast furnace is missing'])
    assert.deepEqual((await read({ kinds: ['said'] })).data.entries.map((e: any) => e.text), ['OK, I will have the body look at the blast furnace.'])
    // Several words have to be in the same entry: "钢板" and "高炉" are each in one of their own, and together they find
    // nothing
    assert.equal((await read({ query: 'steel furnace', kinds: ['heard'] })).data.matched, 0)
    // A word that isn't there: says so truthfully and since when the log goes back
    assert.equal((await read({ query: 'diamond' })).text, 'No entries match (asked for: containing "diamond"). The log goes back to 11-10 09:00:00; now is 11-11 18:00:00.')
  })

  it("Both lines' entries are visible (what others say is noted under the talk line, and the work line finds it too), each stating whose it is; line shows only one line's, along with those of neither", async (t) => {
    const { read } = setup(t)
    const all = await read({ from: '11-11 14:00' })
    assert.deepEqual(all.data.entries.map((e: any) => `${e.agent ?? '-'}:${e.kind}`), ['-:command', 'talk:say', 'talk:relay', 'work:tool_call', 'work:tool_result', 'work:error'])
    assert.match(all.text, /\n#8 \[11-11 14:30:02\] talk turn 7 step 1 · say Alu: OK, I will have the body look at the blast furnace\.\n/)
    assert.match(all.text, /\n#12 \[11-11 14:31:00\] work turn 8 · error \(error\): The model call failed: timeout\. Trying again in 30 s\.\n|\n#12 \[11-11 14:31:00\] work turn 8 · error: The model call failed: timeout\. Trying again in 30 s\.\n/)
    const work = await read({ from: '11-11 14:00', line: 'work' })
    assert.deepEqual(work.data.entries.map((e: any) => `${e.agent ?? '-'}:${e.kind}`), ['-:command', 'work:tool_call', 'work:tool_result', 'work:error'])
    assert.match(work.text, /^Activity log, from 11-11 14:00:00, only the worker's entries and what belongs to no line: 4 entries match; /)
    const talk = await read({ from: '11-11 14:00', line: 'talk' })
    assert.deepEqual(talk.data.entries.map((e: any) => `${e.agent ?? '-'}:${e.kind}`), ['-:command', 'talk:say', 'talk:relay'])
  })

  it("Reading by time: from / to take local time (with or without the date), minutes is the last so many minutes; when it can't be understood it says truthfully how to write it", async (t) => {
    const { read } = setup(t)
    const ids = async (input: unknown) => (await read(input)).data.entries.map((e: any) => e.id)
    assert.deepEqual(await ids({ from: '2026-11-10 09:00:05', to: '2026-11-10 09:00:09' }), [3, 4, 5])
    // Only a time means today; a to given to the minute includes that whole minute
    assert.deepEqual(await ids({ from: '14:30', to: '14:30' }), [7, 8, 9, 10, 11])
    // Only a date: that whole day
    assert.deepEqual(await ids({ from: '11-10', to: '11-10' }), [1, 2, 3, 4, 5])
    // It is 18:00: the last 210 minutes are those since 14:30
    assert.deepEqual(await ids({ minutes: 210 }), [7, 8, 9, 10, 11, 12])
    const bad = await read({ from: 'yesterday' })
    assert.equal(bad.isError, true)
    assert.equal(bad.text, 'from: "yesterday" is not a time I can read. Write it like "2026-11-11 14:30", "11-11 14:30" or "14:30" (local time; now is 11-11 18:00:00).')
  })

  it('Not fitting on one page: with a start it reads on from there, stating how much follows and how to go on; without one it gives the latest, stating how much came before', async (t) => {
    const { read } = setup(t)
    const first = await read({ turn: 3, limit: 2 })
    assert.match(first.text, /4 entries match; here are #2–#3 \(2\), oldest first\./)
    assert.match(first.text, /\n2 later one\(s\) match: the same input with after: 3\. The log goes back to/)
    const next = await read({ turn: 3, limit: 2, after: 3 })
    assert.deepEqual(next.data.entries.map((e: any) => e.id), [4, 5])
    assert.match(next.text, /\n2 earlier one\(s\) match: the same input with before: 4\. id: <number> reads one entry whole\. The log goes back to|\n2 earlier one\(s\) match: the same input with before: 4\. The log goes back to/)
    // Without a start: the two latest, earlier first
    const latest = await read({ limit: 2 })
    assert.deepEqual(latest.data.entries.map((e: any) => e.id), [11, 12])
    assert.match(latest.text, /11 entries match; here are #11–#12 \(2\), oldest first\./)
    assert.match(latest.text, /\n9 earlier one\(s\) match: the same input with before: 11\. id: <number> reads one entry whole\. The log goes back to/)
    const earlier = await read({ limit: 3, before: 11 })
    assert.deepEqual(earlier.data.entries.map((e: any) => e.id), [8, 9, 10])
  })

  it("On a page each entry shows only the beginning of its detail; id reads the full text of one, and when it doesn't fit it states how much is left and how to go on; what was cut when the log was written is stated truthfully", async (t) => {
    const { read } = setup(t, { maxResultChars: 3000 })
    const page = await read({ turn: 8, kinds: ['tools'] })
    // The details have over 12,000 characters, of which the log keeps the first 8000; a page shows only the first 300
    assert.match(page.text, /#11 \[11-11 14:30:09\] work turn 8 step 1 · tool_result inspect_block: Electric Blast Furnace at \(5,64,9\): incomplete structure\.\n    detail \(8000 chars, the log kept that much of 12071; id: 11 shows it whole\): Electric Blast Furnace at \(5,64,9\): incomplete structure\.\n    (coil row\. ){24}co…\n/)
    const one = await read({ id: 11 })
    assert.match(one.text, /^#11 \[11-11 14:30:09\] work turn 8 step 1 · tool_result inspect_block: Electric Blast Furnace at \(5,64,9\): incomplete structure\.\ndetail, chars 0–2543 of 8000:\nElectric Blast Furnace at \(5,64,9\): incomplete structure\.\ncoil row\. /)
    assert.match(one.text, /\n5457 more chars of this detail: id: 11, offset: 2543\.\nThe log kept only the first 8000 of the 12071 chars this had \(it cuts a detail at 8000\); the rest is not stored anywhere\.$/)
    assert.ok(one.text.length <= 3000, `${one.text.length} chars`)
    // Reading on to the end
    const rest = await read({ id: 11, offset: 7000 })
    assert.match(rest.text, /\ndetail, chars 7000–8000 of 8000:\n/)
    assert.equal(rest.text.includes('more chars of this detail'), false)
    // A program gets everything that is stored at once
    assert.equal(one.data.entry.detail.length > 8000, true)
    // No such entry
    assert.equal((await read({ id: 999 })).text, 'There is no entry #999 in the log (it goes back to 11-10 09:00:00; older days are deleted).')
  })

  it("The text of a page doesn't exceed the limit for a single result: it gives as many entries as fit, and the start for reading on follows the last entry really given", async (t) => {
    const { read, log } = setup(t, { maxResultChars: 1500 })
    for (let n = 0; n < 12; n++) log.add({ time: at(11, 11, 15, n), kind: 'model_text', agent: 'work', turn: 9, text: `Thought number ${n}: ${'想'.repeat(300)}` })
    const res = await read({ turn: 9 })
    assert.ok(res.text.length <= 1500, `${res.text.length} chars`)
    // Of twelve entries two fit; a program gets the whole page
    assert.match(res.text, /12 entries match; here are #13–#14 \(2\), oldest first\./)
    assert.match(res.text, /\n10 later one\(s\) match: the same input with after: 14\. /)
    assert.deepEqual([res.data.entries.length, res.data.shown], [12, 2])
  })
})

describe('read_log: both lines can call it, and the original is found again after the history was replaced by a handoff note', () => {
  it('After the earlier turns were replaced by a handoff note, the work line finds the result of that tool call by turn number with read_log', async (t) => {
    const h = makeAgent({ settings: { historyTokenThreshold: 6000 } })
    t.onTestFinished(h.cleanup)
    h.game.handlers['world.scan'] = (p) => ({ x1: p.x1, z1: p.z1, x2: p.x2, z2: p.z2, heights: Array.from({ length: 20 }, () => Array.from({ length: 20 }, () => 64)) })
    const respond = (req: GenerateRequest) => {
      if (req.tools.length === 0) return reply('<summary>## Work done\nScanned the terrain a few times.</summary>')
      const last = req.messages[req.messages.length - 1]!
      const afterTool = last.role === 'user' && last.content.some((p) => p.type === 'tool_result')
      return afterTool ? reply('') : reply('', [{ name: 'scan_area', input: { x1: 0, z1: 0, x2: 19, z2: 19 } }])
    }
    h.llm.enqueue(...Array.from({ length: 17 }, () => respond))
    for (let i = 1; i <= 8; i++) {
      h.agent.handleEvent(i === 1 ? told('Flatten 0,0 to 19,19 to 64') : taskEnded(`t${i}`, 'done'))
      await h.agent.whenIdle()
    }
    const folded = h.history.get().summaryOf!
    assert.equal(folded.turns, 6)
    // The first turn isn't in the history any more: it calls read_log directly (a library function that isn't in the
    // list and still runs)
    h.llm.enqueue(reply('', [{ name: 'read_log', input: { turn: folded.from, kinds: ['tools'] } }]), reply('I see it'))
    h.agent.handleEvent(taskEnded('t9', 'done'))
    await h.agent.whenIdle()
    const result = h.llm.requests.at(-1)!.messages.at(-1)!.content[0]!
    assert.ok(result.type === 'tool_result' && !result.isError)
    const text = result.type === 'tool_result' ? result.content : ''
    assert.match(text, new RegExp(`^Activity log, turn ${folded.from}, kinds tools: 2 entries match; here are #\\d+–#\\d+ \\(2\\), oldest first\\.\\n#\\d+ \\[[\\d-]+ [\\d:]+\\] work turn ${folded.from} step 1 · tool_call scan_area: \\{"x1":0,"z1":0,"x2":19,"z2":19\\}\\n#\\d+ \\[[\\d-]+ [\\d:]+\\] work turn ${folded.from} step 1 · tool_result scan_area: `))
  })

  it('The talk line has it too: it is in its index of library functions, and calling it works as usual (only looking)', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply('', [{ name: 'read_log', input: { kinds: ['heard'] } }]), reply('Found it'))
    h.agent.handleEvent(chat('Steve', 'Alu do you remember what I said yesterday'))
    await h.agent.whenIdle()
    const run = h.talk.requests[0]!.tools.find((tool) => tool.name === 'run_program')!.description
    assert.match(run, /\n- read_log \{turn\?, turnTo\?, from\?, to\?, query\?, kinds\?, id\?, after\?, before\?\}: your activity log, which still holds turns that left your history -> entries\[\{id, time, kind, turn, who, text, detail\}\]\n/)
    const result = h.talk.requests.at(-1)!.messages.at(-1)!.content[0]!
    assert.ok(result.type === 'tool_result' && !result.isError)
    assert.match(result.type === 'tool_result' ? result.content : '', /^Activity log, kinds heard: 1 entry matches; here is #\d+, oldest first\.\n#\d+ \[[\d-]+ [\d:]+\] talk · chat Steve: Alu do you remember what I said yesterday\n/)
  })
})
