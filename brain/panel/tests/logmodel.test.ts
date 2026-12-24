// The step before the panel draws the activity log as a timeline (src/lib/logmodel.ts): entries → something said, each
// step of a turn, one run of a program… The log has an old shape and a new one (old logs are kept 14 days, and paging
// back reaches them): both must be read right, or the owner sees the wrong thing on the Chat page.
// Runs in Chinese, the language of the old logs; the last part is in English, still reading the log lines of either language.

import assert from 'node:assert/strict'
import { beforeAll, describe, it } from 'vitest'
import {
  type LogEntry,
  type ModelCall,
  type Row,
  type TimelineItem,
  type TimelineTurn,
  buildTimeline,
  closingNow,
  describeArgs,
  layoutRows,
  msgLabel,
  RELAY_LABELS,
  relayLabel,
  recentActivity,
  turnTag,
} from '@/lib/logmodel'
import { t } from '@/i18n'
import { useLanguage } from './catalog'

beforeAll(() => useLanguage('zho'))

let nextId = 1
let clock = 1_000_000
/** One log entry: ids and times go up by themselves. */
const e = (kind: string, text: string, extra: Partial<LogEntry> = {}): LogEntry => ({ id: nextId++, time: (clock += 1000), kind, text, ...extra })
const kinds = (items: TimelineItem[]): string[] => items.map((i) => i.type)
const toolNames = (turn: TimelineTurn): string[] => turn.parts.flatMap((p) => p.steps.flatMap((s) => s.tools.map((t) => t.name)))
const steps = (turn: TimelineTurn) => turn.parts.flatMap((p) => p.steps)

/** The item, which must be of this type. */
function as<T extends TimelineItem['type']>(item: TimelineItem | undefined, type: T): Extract<TimelineItem, { type: T }> {
  assert.equal(item?.type, type)
  return item as Extract<TimelineItem, { type: T }>
}
const ofType = <T extends TimelineItem['type']>(items: TimelineItem[], type: T): Extract<TimelineItem, { type: T }>[] =>
  items.filter((i): i is Extract<TimelineItem, { type: T }> => i.type === type)
const turnOf = (turns: Map<number | string, TimelineTurn>, id: number | string): TimelineTurn => {
  const turn = turns.get(id)
  assert.ok(turn, `no turn ${id}`)
  return turn
}
const everything = (rows: Row[]): TimelineItem[] => rows.flatMap((r) => [...r.left, ...r.right, ...(r.both ? [r.both] : [])])

describe('the Chat timeline: old-shape logs', () => {
  it('the tools a routine called (text starting "[例程 r1]") are not spread over the timeline but gathered into the run: its calls, tasks started, failed steps', () => {
    const { items } = buildTimeline([
      e('info', '例程 r1（搬东西）开始在后台跑。', { detail: 'await tool(…)' }),
      e('tool_call', '[例程 r1] {"x":1}', { who: 'list_drawers' }),
      e('tool_result', '[例程 r1] 2 slots', { who: 'list_drawers' }),
      e('tool_call', '[例程 r1] {"from":1}', { who: 'haul_items' }),
      e('tool_result', '[例程 r1] t1 haul [done] result={"moved":4}', { who: 'haul_items' }),
      e('tool_call', '[例程 r1] {"from":2}', { who: 'haul_items' }),
      e('tool_result', '[例程 r1] t2 haul [failed] no_space', { who: 'haul_items', isError: true }),
      e('info', '例程 r1（搬东西）跑完了：the program finished', { detail: 'Routine r1 finished…' }),
    ])
    assert.deepEqual(kinds(items), ['run'])
    const run = as(items[0], 'run')
    assert.deepEqual([run.run.id, run.run.name, run.run.status, run.run.calls, run.run.tasks, run.run.errors], ['r1', '搬东西', 'done', 3, 2, 1])
    assert.equal(run.code, 'await tool(…)')
    assert.equal(run.summary, 'Routine r1 finished…')
    assert.deepEqual(
      run.failed.map((t) => [t.name, t.result]),
      [['haul_items', 't2 haul [failed] no_space']],
    )
    // Each step's text has its prefix taken off
    assert.equal(run.calls[0]?.args, '{"x":1}')
  })

  it('numbering starts over when the brain restarts: another r1 is another run, not mixed into the last one', () => {
    const { items } = buildTimeline([
      e('info', '例程 r1（头一个）开始在后台跑。'),
      e('tool_call', '[例程 r1] {}', { who: 'look_around' }),
      e('tool_result', '[例程 r1] ok', { who: 'look_around' }),
      e('error', '例程 r1（头一个）停了：stopped'),
      e('info', '例程 r1（第二个）开始在后台跑。'),
      e('tool_call', '[例程 r1] {}', { who: 'say' }),
    ])
    assert.deepEqual(
      items.map((i) => {
        const r = as(i, 'run')
        return [r.run.name, r.run.status, r.run.calls]
      }),
      [
        ['头一个', 'stopped', 1],
        ['第二个', 'running', 1],
      ],
    )
  })

  it('the tools a run_program\'s program called ("[程序]") hang under that run_program and are not counted as the model\'s own', () => {
    const { items, turns } = buildTimeline([
      e('turn', '第 7 轮开始（某模型）：主人说：查一下', { turn: 7, detail: '给模型看的' }),
      e('tool_call', '{"code":"…"}', { turn: 7, who: 'run_program' }),
      e('tool_call', '[程序] {"query":"钢"}', { who: 'find_item' }),
      e('tool_result', '[程序] 3 items', { who: 'find_item' }),
      e('tool_result', 'The program finished.', { turn: 7, who: 'run_program' }),
      e('turn', '第 7 轮结束（调了 2 次模型，某模型）', { turn: 7 }),
    ])
    assert.deepEqual(kinds(items), ['work'])
    const turn = turnOf(turns, 7)
    assert.deepEqual(toolNames(turn), ['run_program'])
    const nested = turn.parts[0]?.steps[0]?.tools[0]?.run
    assert.ok(nested)
    assert.deepEqual([nested.run.kind, nested.run.calls, nested.calls[0]?.name, nested.calls[0]?.result], ['program', 1, 'find_item', '3 items'])
  })

  it("a turn's head: what woke it, which model, how many model calls (old logs only say in the end line), what the model was shown", () => {
    const { turns } = buildTimeline([
      e('turn', '第 23 轮开始（codex / gpt-x）：主人通过控制面板对你说：做个背包', { turn: 23, detail: '[需要你处理的事]…' }),
      e('tool_call', '{"query":"背包"}', { turn: 23, who: 'find_item' }),
      e('tool_result', '17 items', { turn: 23, who: 'find_item' }),
      e('model_text', '材料都够。', { turn: 23 }),
      e('turn', '第 23 轮结束（调了 7 次模型，codex / gpt-x）', { turn: 23 }),
    ])
    const t = turnOf(turns, 23)
    assert.deepEqual(
      [t.trigger, t.model, t.calls, t.seen, t.open, t.tools],
      ['主人通过控制面板对你说：做个背包', 'codex / gpt-x', 7, '[需要你处理的事]…', false, 1],
    )
    // Old logs have no per-step accounts
    assert.equal(t.legacy, true)
  })

  it('it said something in the middle of a turn: that is its own line on the timeline, the turn is one stretch before it and one after, in order', () => {
    const { items, turns } = buildTimeline([
      e('command', '做个背包', { who: '面板' }),
      e('turn', '第 3 轮开始：主人说：做个背包', { turn: 3 }),
      e('tool_call', '{"message":"好"}', { turn: 3, who: 'say' }),
      e('say', '好', { who: 'Alu' }),
      e('tool_result', 'Said in public chat.', { turn: 3, who: 'say' }),
      e('tool_call', '{"query":"背包"}', { turn: 3, who: 'find_item' }),
      e('tool_result', '17 items', { turn: 3, who: 'find_item' }),
      e('turn', '第 3 轮结束（调了 2 次模型）', { turn: 3 }),
    ])
    assert.deepEqual(
      items.map((i) =>
        i.type === 'msg'
          ? `${i.role}:${i.text}`
          : `${i.type}:${as(i, 'work')
              .steps.flatMap((s) => s.tools.map((t) => t.name))
              .join(',')}`,
      ),
      ['owner:做个背包', 'work:say', 'bot:好', 'work:find_item'],
    )
    // Both stretches are the same turn
    assert.equal(turnOf(turns, 3).parts.length, 2)
    assert.equal(as(items[1], 'work').turn, as(items[3], 'work').turn)
  })

  it('chat that did not wake the model carries why; system messages and comings and goings in a row form one group', () => {
    const { items } = buildTimeline([
      e('chat', 'sethome x', { who: 'Scout', detail: '没有叫醒模型：这是另一个 bot 说的。' }),
      e('event', '系统消息：Welcome'),
      e('event', '系统消息：See what is new'),
      e('event', '任务 t1（goto）开始执行'),
    ])
    assert.deepEqual(kinds(items), ['msg', 'events'])
    assert.equal(as(items[0], 'msg').note, '没有叫醒模型：这是另一个 bot 说的。')
    assert.deepEqual(
      as(items[1], 'events').lines.map((l) => [l.system, l.text]),
      [
        [true, 'Welcome'],
        [true, 'See what is new'],
        [false, '任务 t1（goto）开始执行'],
      ],
    )
  })
})

describe('the Chat timeline: new-shape logs', () => {
  it("each model call is a step: its time and tokens are on the step, the tools it asked for hang under it; a turn's tokens add up its steps", () => {
    const { turns } = buildTimeline([
      e('turn', '第 12 轮开始（A / m）：阿露 说：不对', { turn: 12 }),
      e('model_call', '第 1 步：…', {
        turn: 12,
        step: 1,
        call: {
          state: 'done',
          purpose: 'turn',
          step: 1,
          startedAt: 1,
          ms: 7500,
          inputTokens: 1000,
          outputTokens: 30,
          cacheReadTokens: 900,
          stop: 'tool_calls',
          toolCalls: 2,
        },
      }),
      e('tool_call', '{}', { turn: 12, step: 1, source: 'model', who: 'look_around' }),
      e('tool_result', 'ok', { turn: 12, step: 1, source: 'model', who: 'look_around' }),
      e('tool_call', '{"x":1}', { turn: 12, step: 1, source: 'model', who: 'go_to' }),
      e('tool_result', 'Task t1 started', { turn: 12, step: 1, source: 'model', who: 'go_to' }),
      e('model_call', '第 2 步：…', {
        turn: 12,
        step: 2,
        call: {
          state: 'done',
          purpose: 'turn',
          step: 2,
          startedAt: 2,
          ms: 2500,
          inputTokens: 1200,
          outputTokens: 10,
          cacheReadTokens: 1000,
          stop: 'end',
          toolCalls: 0,
        },
      }),
      e('model_text', '走过去了。', { turn: 12, step: 2 }),
      e('turn', '第 12 轮结束（调了 2 次模型，A / m）', { turn: 12 }),
    ])
    const t = turnOf(turns, 12)
    assert.deepEqual(
      steps(t).map((s) => [s.n, s.call?.ms, s.tools.map((x) => x.name), s.texts.map((x) => x.text)]),
      [
        [1, 7500, ['look_around', 'go_to'], []],
        [2, 2500, [], ['走过去了。']],
      ],
    )
    assert.deepEqual([t.calls, t.inputTokens, t.outputTokens, t.cacheReadTokens, t.modelMs, t.legacy], [2, 2200, 40, 1900, 10000, false])
  })

  it("a turn's errors: a model call that really failed counts; one halted halfway (halted) or cut off as the brain stopped (failed + aborted) does not", () => {
    const { turns } = buildTimeline([
      e('turn', '第 6 轮开始', { turn: 6 }),
      e('model_call', '第 2 步：想到一半被叫停了（4.3 秒）', { turn: 6, step: 2, call: { state: 'halted', step: 2, stop: 'halted', ms: 4300 } }),
      e('turn', '第 7 轮开始', { turn: 7 }),
      e('model_call', '第 1 步：模型调用失败（aborted，4.3 秒）：…', {
        turn: 7,
        step: 1,
        isError: true,
        call: { state: 'failed', step: 1, stop: 'error', errorKind: 'aborted', error: '大脑在停，这次调用被中止了', ms: 4300 },
      }),
      e('turn', '第 8 轮开始', { turn: 8 }),
      e('model_call', '第 1 步：模型调用失败（http，1 秒）：502', {
        turn: 8,
        step: 1,
        isError: true,
        call: { state: 'failed', step: 1, stop: 'error', errorKind: 'http', error: '502', ms: 1000 },
      }),
    ])
    assert.deepEqual([turnOf(turns, 6).errors, turnOf(turns, 7).errors, turnOf(turns, 8).errors], [0, 0, 1])
  })

  it('a "thinking" entry that comes back is the same id in a new shape: it replaces the old one, and the step goes from thinking to its result', () => {
    const start = e('turn', '第 5 轮开始：提醒到点', { turn: 5 })
    const thinking = e('model_call', '第 1 步：模型在想…', { turn: 5, step: 1, call: { state: 'thinking', purpose: 'turn', step: 1, startedAt: 9 } })
    const before = turnOf(buildTimeline([start, thinking]).turns, 5)
    assert.equal(before.parts[0]?.steps[0]?.call?.state, 'thinking')
    assert.equal(before.open, true)

    const done: LogEntry = {
      ...thinking,
      text: '第 1 步：2 秒',
      isError: true,
      call: { state: 'failed', purpose: 'turn', step: 1, startedAt: 9, ms: 2000, stop: 'error', errorKind: 'timeout', error: 'timed out' },
    }
    const after = turnOf(buildTimeline([start, done]).turns, 5)
    assert.equal(steps(after).length, 1)
    assert.deepEqual([after.parts[0]?.steps[0]?.call?.state, after.parts[0]?.steps[0]?.call?.errorKind, after.errors], ['failed', 'timeout', 1])
  })

  it('a run of a program is one summary, shown with the numbers it carries; a failed step ("[例程 r3 #12]") hangs on the run; its start and end fold in', () => {
    const run = { id: 'r3', kind: 'routine', name: '整理抽屉', status: 'running', startedAt: 5, calls: 0, tasks: 0, errors: 0, file: 'routine-1-r3.jsonl' }
    const { items } = buildTimeline([
      e('info', '例程 r3（整理抽屉）开始在后台跑。', { detail: '程序全文', source: 'routine', runId: 'r3', run }),
      e('run', '例程 r3：在跑', { source: 'routine', runId: 'r3', run: { ...run, calls: 312, tasks: 150, errors: 1, waiting: 'withdraw_items {}' } }),
      e('tool_result', '[例程 r3 #12] No screen is open', { who: 'click_slot', isError: true, source: 'routine', runId: 'r3', detail: '参数…结果…' }),
      e('error', '例程 r3（整理抽屉）停了：stopped by owner', {
        detail: '给模型的总结',
        source: 'routine',
        runId: 'r3',
        run: { ...run, status: 'stopped', endedAt: 99, calls: 320, tasks: 151, errors: 1 },
      }),
    ])
    assert.deepEqual(kinds(items), ['run'])
    const item = as(items[0], 'run')
    assert.deepEqual(
      [item.run.status, item.run.calls, item.run.tasks, item.run.errors, item.run.endedAt, item.run.waiting],
      ['stopped', 320, 151, 1, 99, undefined],
    )
    assert.deepEqual([item.code, item.summary], ['程序全文', '给模型的总结'])
    assert.deepEqual(
      item.failed.map((t) => [t.name, t.result, t.resultDetail]),
      [['click_slot', 'No screen is open', '参数…结果…']],
    )
    // The step-by-step record is not in the log (it is in /api/runs/records)
    assert.equal(item.legacy, false)
  })

  it("two lines: what the talk line said and its own steps are in the talk lane, the work line's in the work lane; exchanges between the lines span both", () => {
    const { items } = buildTimeline([
      e('chat', '把箱子拆了', { who: '阿露' }),
      e('turn', '第 40 轮开始：阿露 说：把箱子拆了', { turn: 40, agent: 'talk' }),
      e('model_call', '第 1 步', { turn: 40, step: 1, agent: 'talk', call: { state: 'done', step: 1, ms: 900 } }),
      e('say', '好，这就拆。', { who: 'Alu', agent: 'talk', turn: 40, step: 1 }),
      e('relay', '对话线 → 干活线：把他指着的那个箱子拆了', {
        agent: 'talk',
        turn: 40,
        step: 1,
        detail: '全文',
        relay: { type: 'tell', from: 'talk', to: 'work', quotes: 1 },
      }),
      e('turn', '第 40 轮结束（调了 1 次模型）', { turn: 40, agent: 'talk' }),
      e('turn', '第 41 轮开始：对话线交来的事：把他指着的那个箱子拆了', { turn: 41, agent: 'work' }),
      e('relay', '干活线 → 对话线（提问）：箱子里还有东西，先搬到哪？', {
        agent: 'work',
        turn: 41,
        step: 1,
        relay: { type: 'question', from: 'work', to: 'talk' },
      }),
    ])
    assert.deepEqual(
      items.map((i) => [i.type, i.lane]),
      [
        ['msg', 'talk'],
        ['work', 'talk'],
        ['msg', 'talk'],
        ['relay', 'both'],
        ['work', 'work'],
        ['relay', 'both'],
      ],
    )
    const [tell, question] = ofType(items, 'relay')
    assert.ok(tell && question)
    assert.deepEqual([tell.kind, tell.to, tell.text, tell.quotes, tell.detail, tell.background], ['tell', 'work', '把他指着的那个箱子拆了', 1, '全文', false])
    assert.deepEqual([question.kind, question.to, question.text], ['question', 'talk', '箱子里还有东西，先搬到哪？'])
  })

  it('what the work line leaves while still waiting on its own task (progress) is an exchange, with what it is waiting on', () => {
    const { items } = buildTimeline([
      e('relay', '干活线 → 对话线（只作背景，没有叫醒它）：先取了一组钢锭，还在取', {
        agent: 'work',
        turn: 9,
        relay: { type: 'progress', from: 'work', to: 'talk', waiting: '在等它开的任务结束：t5（withdraw）' },
      }),
    ])
    assert.deepEqual(
      items.map((i) => {
        const r = as(i, 'relay')
        return [r.type, r.kind, r.to, r.text, r.waiting]
      }),
      [['relay', 'progress', 'talk', '先取了一组钢锭，还在取', '在等它开的任务结束：t5（withdraw）']],
    )
  })

  it('an exchange while both lines idle ("只作背景，没有叫醒它" at the start) is still an exchange, marked as not waking the other; a halt from the panel has no agent', () => {
    const { items } = buildTimeline([
      e('relay', '干活线 → 对话线（只作背景，没有叫醒它）：还在等你回答', { agent: 'work', relay: { type: 'report', from: 'work', to: 'talk' } }),
      e('relay', '面板 → 干活线：停（主人在面板上点了“全部停下”）。', { relay: { type: 'stop', from: 'panel', to: 'work' } }),
    ])
    assert.deepEqual(
      items.map((i) => {
        const r = as(i, 'relay')
        return [r.type, r.kind, r.from, r.to, r.background, r.text]
      }),
      [
        ['relay', 'report', 'work', 'talk', true, '还在等你回答'],
        ['relay', 'stop', 'panel', 'work', false, '停（主人在面板上点了“全部停下”）。'],
      ],
    )
  })
})

describe('the Chat timeline: laid out in two lanes', () => {
  const entries = [
    e('command', '平一下地', { who: '面板' }),
    e('turn', '第 1 轮开始：主人说：平一下地', { turn: 1 }),
    e('tool_call', '{}', { turn: 1, who: 'flatten_area' }),
    e('tool_result', 'Task t1 started', { turn: 1, who: 'flatten_area' }),
    e('turn', '第 1 轮结束（调了 1 次模型）', { turn: 1 }),
    e('event', '任务 t1（flatten）完成了。'),
    e('say', '搞定了。', { who: 'Alu' }),
    e('relay', '干活线 → 对话线：做完了', { agent: 'work', relay: { type: 'result', from: 'work', to: 'talk' } }),
  ]
  const items = (): TimelineItem[] => buildTimeline(entries).items

  it('something said on the left, the work right after it on the right, in one row; someone speaking again starts a new row; an exchange between the lines has a row of its own', () => {
    const rows = layoutRows(items(), 3)
    assert.deepEqual(
      rows.map((r) => [r.left.map((i) => i.type), r.right.map((i) => i.type), r.both?.type]),
      [
        [['msg'], ['work', 'events'], undefined],
        [['msg'], [], undefined],
        [[], [], 'relay'],
      ],
    )
  })

  it('"Talk only": only what was said and the exchanges between the lines; "Plus the model\'s decisions": every turn too, without game events', () => {
    assert.deepEqual(
      everything(layoutRows(items(), 1)).map((i) => i.type),
      ['msg', 'msg', 'relay'],
    )
    assert.deepEqual(
      everything(layoutRows(items(), 2)).map((i) => i.type),
      ['msg', 'work', 'msg', 'relay'],
    )
  })

  it('the same error several times in a row (with only notes this level hides in between) is one, saying how many times and when the last came', () => {
    const items = buildTimeline([
      e('error', '和游戏服务器的连接断了，正在重连。'),
      e('info', '已连上游戏服务器。'),
      e('error', '和游戏服务器的连接断了，正在重连。'),
      e('info', '已连上游戏服务器。'),
      e('error', '和游戏服务器的连接断了，正在重连。'),
      e('error', '模型调用失败：超时'),
    ]).items
    const shown = layoutRows(items, 2).flatMap((r) => r.right)
    assert.deepEqual(
      shown.map((i) => {
        const note = as(i, 'note')
        return [note.text, note.times ?? 1]
      }),
      [
        ['和游戏服务器的连接断了，正在重连。', 3],
        ['模型调用失败：超时', 1],
      ],
    )
    assert.equal(as(shown[0], 'note').lastTime, items[4]?.time)
    // At "Everything" the notes in between show, so nothing is merged
    assert.equal(layoutRows(items, 3).flatMap((r) => r.right).length, 6)
  })

  it("the Now page's recent steps: one row per thing, in time order; what it said shows once (the say tool call is not listed again)", () => {
    const rows = recentActivity(
      buildTimeline([
        e('turn', '第 2 轮开始：主人说：在吗', { turn: 2 }),
        e('tool_call', '{}', { turn: 2, who: 'get_status' }),
        e('tool_result', 'online', { turn: 2, who: 'get_status' }),
        e('tool_call', '{"message":"在"}', { turn: 2, who: 'say' }),
        e('say', '在', { who: 'Alu' }),
        e('tool_result', 'Said in public chat.', { turn: 2, who: 'say' }),
      ]).items,
    )
    assert.deepEqual(
      rows.map((r) => [r.kind, r.label, r.text]),
      [
        ['tool', 'get_status', 'online'],
        ['say', '它·公屏', '在'],
      ],
    )
  })
})

describe('tool arguments read as a sentence', () => {
  const names: Record<string, string> = { 'chisel:dirt/0': '泥土', 'chisel:diamondChisel/0': '钻石凿子' }
  const nameOf = (id: string, meta: number): string | undefined => names[`${id}/${meta}`]

  it('items by name and count (the id when the name is unknown), positions as (x,y,z), what is said in quotes, a program as its lines', () => {
    assert.equal(describeArgs('{"container":{"x":-519,"y":69,"z":85},"items":[{"id":"chisel:dirt","meta":0,"count":64}]}', nameOf), '(-519,69,85) · 泥土 ×64')
    assert.equal(describeArgs('{"item":{"id":"chisel:diamondChisel"}}', nameOf), '钻石凿子')
    assert.equal(describeArgs('{"id":"Backpack:backpack","meta":0}', nameOf), 'Backpack:backpack')
    assert.equal(describeArgs('{"message":"好，我查一下。"}'), '“好，我查一下。”')
    assert.equal(describeArgs('{"x1":6,"z1":-8,"x2":13,"z2":-1,"y":64}'), '(6,-8)–(13,-1) · y=64')
    assert.equal(describeArgs('{"from":{"x":1,"y":2,"z":3,"slot":2},"to":{"x":4,"y":5,"z":6}}'), '从 (1,2,3) 第 2 格 · 到 (4,5,6)')
    assert.equal(describeArgs('{"code":"const a = 1\\nreturn a","name":"整理"}'), '程序（2 行） · 整理')
    assert.equal(describeArgs('{"slot":71,"shift":true}'), 'slot=71 · shift')
  })

  it('no arguments is empty; JSON cut short that does not parse is not guessed at (the page shows it as it is)', () => {
    assert.equal(describeArgs('{}'), '')
    assert.equal(describeArgs('{"item":{"id":"chisel:diamondChi…'), undefined)
    assert.equal(describeArgs(undefined), undefined)
  })
})

describe('the Chat page: how the two lanes line up', () => {
  it('a work-line turn that came half an hour after several things said on the left goes below them, not beside the first', () => {
    const t = clock
    const items = buildTimeline([
      e('chat', 'Alu 你在哪', { who: '阿露', time: t + 1000 }),
      e('chat', '在吗', { who: '阿露', time: t + 30 * 60_000 }),
      e('turn', '第 9 轮开始', { agent: 'work', turn: 9, time: t + 31 * 60_000 }),
    ]).items
    const rows = layoutRows(items)
    assert.deepEqual(
      rows.map((r) => [r.left.map((i) => as(i, 'msg').text), r.right.map((i) => i.type)]),
      [
        [['Alu 你在哪', '在吗'], []],
        [[], ['work']],
      ],
    )
  })

  it('things at about the same time (within two minutes) still go on the two sides of one row', () => {
    const t = clock
    const items = buildTimeline([
      e('chat', 'Alu 过来', { who: '阿露', time: t + 1000 }),
      e('turn', '第 10 轮开始', { agent: 'work', turn: 10, time: t + 20_000 }),
    ]).items
    const rows = layoutRows(items)
    assert.deepEqual(
      rows.map((r) => [r.left.length, r.right.length]),
      [[1, 1]],
    )
  })

  /** What each side of each row is: something said by its text, a turn by its number (a helper by its id), an exchange as relay. */
  const sides = (rows: Row[]): string[][][] =>
    rows.map((r) => {
      const name = (i: TimelineItem): string => (i.type === 'msg' ? `说：${i.text}` : i.type === 'work' ? `轮：${i.turn.helper ?? i.turn.id}` : i.type)
      return r.both ? [[name(r.both)]] : [r.left.map(name), r.right.map(name)]
    })
  const helperStarts = (id: string, time: number): LogEntry[] => [
    e('turn', `子思维 ${id} 开始：设计两层小屋`, { agent: 'helper', helper: id, detail: '设计两层小屋', time }),
    e('model_call', '第 1 步', {
      agent: 'helper',
      helper: id,
      step: 1,
      call: { state: 'done', purpose: 'helper', step: 1, startedAt: time, ms: 900, stop: 'tool_calls', toolCalls: 1 },
      time: time + 900,
    }),
  ]

  it('the owner said several things with no band in between, and the talk line sent off a helper in the later turn: the helper goes below that turn, not beside the first thing said (it would look earlier than what sent it)', () => {
    const t = clock
    const items = buildTimeline([
      e('chat', 'Alu 帮我设计一间小屋', { who: '阿露', time: t + 1000 }),
      e('turn', '第 20 轮开始：阿露 说：Alu 帮我设计一间小屋', { agent: 'talk', turn: 20, time: t + 2000 }),
      e('turn', '第 20 轮结束（调了 1 次模型）', { agent: 'talk', turn: 20, time: t + 4000 }),
      e('chat', '要两层的', { who: '阿露', time: t + 20_000 }),
      e('turn', '第 21 轮开始：阿露 说：要两层的', { agent: 'talk', turn: 21, time: t + 21_000 }),
      e('tool_call', '{"task":"设计两层小屋"}', { agent: 'talk', turn: 21, step: 1, source: 'model', who: 'start_helper', time: t + 23_000 }),
      e('tool_result', 'Helper h3 is thinking about it now', { agent: 'talk', turn: 21, step: 1, source: 'model', who: 'start_helper', time: t + 23_100 }),
      ...helperStarts('h3', t + 23_200),
      e('turn', '第 21 轮结束（调了 2 次模型）', { agent: 'talk', turn: 21, time: t + 25_000 }),
    ]).items
    assert.deepEqual(sides(layoutRows(items)), [
      [['说：Alu 帮我设计一间小屋', '轮：20', '说：要两层的', '轮：21'], []],
      [[], ['轮：h3']],
    ])
    // At "Talk only" turns and helpers are hidden: the two things said are still one row
    assert.deepEqual(sides(layoutRows(items, 1)), [[['说：Alu 帮我设计一间小屋', '说：要两层的'], []]])
  })

  it('with only one thing on the left as before: the talk-line turn after a band and the helper it sent off are on the two sides of one row', () => {
    const t = clock
    const items = buildTimeline([
      e('relay', '干活线 → 对话线：平好了', { agent: 'work', relay: { type: 'result', from: 'work', to: 'talk' }, time: t + 1000 }),
      e('turn', '第 30 轮开始：干活线停下来了', { agent: 'talk', turn: 30, time: t + 2000 }),
      e('tool_call', '{"task":"设计两层小屋"}', { agent: 'talk', turn: 30, step: 1, source: 'model', who: 'start_helper', time: t + 3000 }),
      ...helperStarts('h4', t + 3200),
    ]).items
    assert.deepEqual(sides(layoutRows(items)), [[['relay']], [['轮：30'], ['轮：h4']]])
  })
})

describe("the Chat page: which line a turn's head names, and how it ended", () => {
  it("which line is read only from the entry's own agent, never /api/status (a row drawn before the status arrives is not redrawn when it does): talk line, work line, helper; entries from before the two lines say “模型”", () => {
    const { items } = buildTimeline([
      e('turn', '第 1 轮开始：主人说：平地', { turn: 1 }),
      e('turn', '第 2 轮开始：Steve 说：在吗', { agent: 'talk', turn: 2 }),
      e('turn', '第 3 轮开始：对话线交给你的：平地', { agent: 'work', turn: 3 }),
      e('turn', '子思维 h1 开始：查钢锭', { agent: 'helper', helper: 'h1' }),
    ])
    assert.deepEqual(
      ofType(items, 'work').map((i) => turnTag(i)),
      ['模型', '对话线', '干活线', '子思维'],
    )
  })

  it("a turn at its step limit whose last step wraps up: what follows the colon of its end line is the turn's ending (drawn at its head), the wrap-up call is marked final; a turn that ended as usual has none; a model name with parentheses still reads right", () => {
    const call = (step: number, extra: ModelCall = {}): ModelCall => ({
      state: 'done',
      purpose: 'turn',
      step,
      startedAt: clock,
      ms: 800,
      stop: 'tool_calls',
      toolCalls: 1,
      ...extra,
    })
    const { turns } = buildTimeline([
      e('turn', '第 5 轮开始：Steve 说：设计一间小屋', { agent: 'talk', turn: 5 }),
      e('model_call', '第 1 步：0.8 秒', { agent: 'talk', turn: 5, step: 1, call: call(1) }),
      e('error', '到了每轮 1 步的上限，这一轮被截断。再给它一步收尾（…），之后这一轮结束。', { agent: 'talk', turn: 5 }),
      e('model_call', '第 2 步（收尾）：0.8 秒', { agent: 'talk', turn: 5, step: 2, call: call(2, { final: true }) }),
      e('turn', '第 5 轮结束（调了 2 次模型，官方（新） / gpt-x）：到了每轮 1 步的上限，第 2 步是收尾', { agent: 'talk', turn: 5 }),
      e('turn', '第 6 轮开始：Steve 说：好', { agent: 'talk', turn: 6 }),
      e('turn', '第 6 轮结束（调了 1 次模型）', { agent: 'talk', turn: 6 }),
    ])
    const cut = turnOf(turns, 5)
    assert.deepEqual([cut.ending, cut.calls, cut.model, cut.errors, cut.open], ['到了每轮 1 步的上限，第 2 步是收尾', 2, '官方（新） / gpt-x', 1, false])
    assert.deepEqual(
      cut.parts.flatMap((p) => p.steps.map((s) => [s.n, s.call?.final === true])),
      [
        [1, false],
        [2, true],
      ],
    )
    assert.equal(turnOf(turns, 6).ending, undefined)
  })

  it('whether the turn running now is wrapping up: the steps taken reached the limit and the turn has not ended (the status area and the Now page)', () => {
    assert.deepEqual(
      [closingNow({ steps: 20, maxSteps: 20 }), closingNow({ steps: 19, maxSteps: 20 }), closingNow({ steps: 3 }), closingNow(undefined)],
      [true, false, false, false],
    )
  })
})

describe('the Chat page: where each thing was said', () => {
  const msgs = (entries: LogEntry[]) => ofType(buildTimeline(entries).items, 'msg')
  const where = (items: ReturnType<typeof msgs>): string[][] => items.map((i) => [i.role, i.channel, i.to ?? '', i.text, i.program ? '程序' : ''])

  it('new logs: say carries its channel, public and whispered (with to) apart; reply is only on the panel', () => {
    const items = msgs([
      e('say', '好，等我过去', { agent: 'talk', who: 'Alu', channel: 'public' }),
      e('say', '主人没说能借', { agent: 'talk', who: 'Alu', channel: 'whisper', to: 'Steve' }),
      e('reply', '南边的地平完了', { agent: 'talk', who: 'Alu', turn: 4, step: 1 }),
    ])
    assert.deepEqual(where(items), [
      ['bot', 'public', '', '好，等我过去', ''],
      ['bot', 'whisper', 'Steve', '主人没说能借', ''],
      ['bot', 'panel', '', '南边的地平完了', ''],
    ])
  })

  it('old logs: say has no channel; text starting "（私聊 someone）" was whispered to them (that part taken off), the rest is public chat', () => {
    const items = msgs([e('say', '（私聊 阿露）我在你家门口了', { who: 'Alu' }), e('say', '在基地南边平地呢', { who: 'Alu' })])
    assert.deepEqual(where(items), [
      ['bot', 'whisper', '阿露', '我在你家门口了', ''],
      ['bot', 'public', '', '在基地南边平地呢', ''],
    ])
  })

  it('said by a program for it (its detail says so): where it was said is told apart as usual, and it is marked; the note saying only that is not repeated', () => {
    const [say, reply] = msgs([
      e('say', '先停一下', { who: 'Alu', channel: 'public', detail: '这句话是程序替它说的，不是模型说的' }),
      e('reply', '接口连着失败 3 次', { who: 'Alu', detail: '这句话是程序替它说的，不是模型说的' }),
    ])
    assert.ok(say && reply)
    assert.deepEqual([say.channel, say.program, say.note, reply.channel, reply.program], ['public', true, undefined, 'panel', true])
  })

  it('said by others: a player in public chat, a player whispering to it, the owner on the panel', () => {
    const items = msgs([
      e('chat', 'Alu 你在哪', { who: '阿露' }),
      e('whisper', '借我两组铁锭', { who: 'Steve' }),
      e('command', '今天进度怎么样？', { who: '面板' }),
    ])
    assert.deepEqual(where(items), [
      ['player', 'public', '', 'Alu 你在哪', ''],
      ['player', 'whisper', '', '借我两组铁锭', ''],
      ['owner', 'panel', '', '今天进度怎么样？', ''],
    ])
  })
})

describe('the Chat timeline: helpers', () => {
  it("a helper's steps (agent: helper, with its id, no turn number) are its own stretch in the work lane, apart from a work-line turn running at the same time; its program hangs under its own step; its hand-back to the talk line spans both sides", () => {
    const helper = (kind: string, text: string, extra: Partial<LogEntry> = {}): LogEntry => e(kind, text, { agent: 'helper', helper: 'h3', ...extra })
    const call = (state: string, step: number, purpose = 'helper'): ModelCall => ({
      state,
      purpose,
      step,
      startedAt: clock,
      ...(state === 'done' ? { ms: 900, inputTokens: 1200, outputTokens: 40, stop: 'tool_calls', toolCalls: 1 } : {}),
    })
    const { items, turns } = buildTimeline([
      helper('turn', '子思维 h3 开始（子思维的模型）：算算钢板要多少钢锭', { detail: '算算钢板要多少钢锭\n主人要 64 块' }),
      helper('model_call', '第 1 步', { step: 1, call: call('done', 1) }),
      // Meanwhile the work line runs its own turn 7
      e('turn', '第 7 轮开始：对话线交给你的：去挖土', { agent: 'work', turn: 7 }),
      e('model_call', '第 1 步', { agent: 'work', turn: 7, step: 1, call: call('done', 1, 'turn') }),
      e('tool_call', '{"x":1}', { agent: 'work', turn: 7, step: 1, source: 'model', who: 'dig_blocks' }),
      helper('tool_call', '{"code":"…"}', { step: 1, source: 'model', who: 'run_program' }),
      helper('run', '程序 p4：已调 1 次工具', {
        source: 'program',
        runId: 'p4',
        run: {
          id: 'p4',
          kind: 'program',
          name: '',
          status: 'running',
          startedAt: clock,
          calls: 1,
          tasks: 0,
          errors: 0,
          file: 'program-20261112-120000-p4.jsonl',
        },
      }),
      e('tool_result', 'Task t1 started', { agent: 'work', turn: 7, step: 1, source: 'model', who: 'dig_blocks' }),
      helper('tool_result', 'The program finished in 0.2 s.', { step: 1, source: 'model', who: 'run_program' }),
      helper('model_call', '第 2 步', { step: 2, call: { ...call('done', 2), stop: 'end', toolCalls: 0 } }),
      helper('model_text', '要 96 个钢锭', { step: 2 }),
      helper('turn', '子思维 h3 结束（调了 2 次模型，12 秒）：想完了'),
      helper('relay', '子思维 h3 → 对话线（想完了）：要 96 个钢锭', { detail: '要 96 个钢锭', relay: { type: 'helper', from: 'helper', to: 'talk' } }),
    ])
    const mine = turnOf(turns, 'h:h3')
    assert.deepEqual(
      [mine.helper, mine.trigger, mine.task, mine.open, mine.calls, mine.ending, mine.inputTokens],
      ['h3', '算算钢板要多少钢锭', '算算钢板要多少钢锭\n主人要 64 块', false, 2, '想完了', 2400],
    )
    assert.deepEqual(toolNames(mine), ['run_program'])
    assert.equal(
      steps(mine)
        .flatMap((s) => s.tools)
        .find((t) => t.name === 'run_program')?.run?.run.id,
      'p4',
    )
    assert.deepEqual(toolNames(turnOf(turns, 7)), ['dig_blocks'])
    const work = ofType(items, 'work')
    assert.deepEqual([...new Set(work.map((i) => i.lane))], ['work'])
    const relay = ofType(items, 'relay')[0]
    assert.ok(relay)
    assert.deepEqual([relay.kind, relay.helper, relay.ending, relay.lane, relay.text], ['helper', 'h3', '想完了', 'both', '要 96 个钢锭'])
    assert.equal(recentActivity(items, 20).find((r) => r.kind === 'relay')?.label, '子思维交回')
  })
})

describe('what changed, for redrawing', () => {
  it("an item's rev changes when an entry in it changes in place (the log store stamps _seq), and stays when nothing did", () => {
    const start = e('turn', '第 50 轮开始：提醒到点', { turn: 50, _seq: 1 })
    const thinking = e('model_call', '第 1 步：模型在想…', { turn: 50, step: 1, call: { state: 'thinking', purpose: 'turn', step: 1 }, _seq: 2 })
    const say = e('say', '好', { who: 'Alu', _seq: 3 })
    const first = buildTimeline([start, thinking, say]).items
    const again = buildTimeline([start, thinking, say]).items
    assert.deepEqual(
      first.map((i) => i.rev),
      again.map((i) => i.rev),
    )
    const done: LogEntry = { ...thinking, text: '第 1 步：2 秒', call: { state: 'done', purpose: 'turn', step: 1, ms: 2000 }, _seq: 4 }
    const after = buildTimeline([start, done, say]).items
    assert.notEqual(after[0]?.rev, first[0]?.rev)
    assert.equal(after[1]?.rev, first[1]?.rev)
  })
})

describe('the log model in English', () => {
  beforeAll(() => useLanguage('eng'))

  it('labels the lines, the speakers and the relays in English', () => {
    const { items } = buildTimeline([
      e('turn', 'Turn 1 started: the owner said: flatten', { turn: 1 }),
      e('turn', 'Turn 2 started: Steve said: hi', { agent: 'talk', turn: 2 }),
      e('turn', 'Turn 3 started: from the talk line: flatten', { agent: 'work', turn: 3 }),
      e('turn', 'Helper h1 started: look up steel', { agent: 'helper', helper: 'h1' }),
    ])
    assert.deepEqual(
      ofType(items, 'work').map((i) => turnTag(i)),
      ['Model', 'Talk line', 'Work line', 'Helper'],
    )
    assert.equal(msgLabel({ role: 'bot', channel: 'whisper', to: 'Steve' }), 'It · whisper to Steve')
    assert.equal(msgLabel({ role: 'player', channel: 'public', who: 'Steve' }), 'Steve · public chat')
    // The table holds keys; relayLabel() translates them
    assert.equal(t(RELAY_LABELS.question), 'Work line question')
    assert.equal(relayLabel('question'), 'Work line question')
    assert.equal(relayLabel('constructor'), 'constructor')
  })

  it('reads English log lines: turn start and end with a model name in parentheses, relays, helper endings', () => {
    const { items, turns } = buildTimeline([
      e('turn', 'Turn 5 started (Official (new) / gpt-x): Steve said: design a hut', { agent: 'talk', turn: 5 }),
      e('turn', 'Turn 5 ended (2 model calls, Official (new) / gpt-x): Reached the 1-step limit per turn; step 2 was the closing step', {
        agent: 'talk',
        turn: 5,
      }),
      e('turn', 'Turn 6 started: Steve said: ok', { agent: 'talk', turn: 6 }),
      e('turn', 'Turn 6 ended (1 model call)', { agent: 'talk', turn: 6 }),
      e('relay', 'Work line → talk line (progress note, background only, did not wake it): Still hauling', {
        agent: 'work',
        relay: { type: 'progress', from: 'work', to: 'talk' },
      }),
      e('turn', 'Helper h2 started (gpt-x): compare two recipes', { agent: 'helper', helper: 'h2' }),
      e('turn', 'Helper h2 ended (3 model calls, 2 min 05 s): finished thinking', { agent: 'helper', helper: 'h2' }),
      e('relay', 'Helper h2 → talk line (finished thinking): The cheaper one is the first', {
        agent: 'helper',
        helper: 'h2',
        relay: { type: 'helper', from: 'helper', to: 'talk' },
      }),
    ])
    const cut = turns.get(5)
    assert.ok(cut)
    assert.deepEqual(
      [cut.model, cut.trigger, cut.calls, cut.ending],
      ['Official (new) / gpt-x', 'Steve said: design a hut', 2, 'Reached the 1-step limit per turn; step 2 was the closing step'],
    )
    assert.deepEqual([turns.get(6)?.calls, turns.get(6)?.ending], [1, undefined])
    assert.deepEqual(
      ofType(items, 'relay').map((r) => [r.text, r.background, r.ending]),
      [
        ['Still hauling', true, undefined],
        ['The cheaper one is the first', false, 'finished thinking'],
      ],
    )
    const helper = turns.get('h:h2')
    assert.ok(helper)
    assert.deepEqual([helper.model, helper.trigger, helper.calls, helper.ending], ['gpt-x', 'compare two recipes', 3, 'finished thinking'])
  })

  it('still reads the Chinese log lines that old logs and Chinese-speaking bots write', () => {
    const { turns } = buildTimeline([
      e('turn', '第 7 轮开始（官方 / gpt-x）：Steve 说：在吗', { agent: 'talk', turn: 7 }),
      e('turn', '第 7 轮结束（调了 4 次模型，官方 / gpt-x）', { agent: 'talk', turn: 7 }),
    ])
    assert.deepEqual([turns.get(7)?.model, turns.get(7)?.calls], ['官方 / gpt-x', 4])
  })

  it('describes tool arguments and recent activity in English', () => {
    assert.equal(describeArgs('{"from":{"x":1,"y":2,"z":3,"slot":2},"to":{"x":4,"y":5,"z":6}}'), 'from (1,2,3) slot 2 · to (4,5,6)')
    assert.equal(describeArgs('{"code":"const a = 1\\nreturn a","dry":false}'), 'Program (2 lines) · dry=no')
    assert.equal(
      describeArgs('{"items":[{"id":"a:b"},{"id":"a:c"},{"id":"a:d"},{"id":"a:e"}],"spots":[{"x":1,"y":2,"z":3}]}'),
      'a:b, a:c, a:d, etc. (4 in all) · 1 position',
    )
    const { items } = buildTimeline([
      e('run', '', {
        agent: 'work',
        source: 'routine',
        runId: 'r1',
        run: { id: 'r1', kind: 'routine', name: '', status: 'done', startedAt: clock, endedAt: clock + 10, calls: 1 },
      }),
    ])
    assert.deepEqual(
      recentActivity(items).map((r) => [r.label, r.text]),
      [['Routine r1', '(no name): 1 call']],
    )
  })
})
