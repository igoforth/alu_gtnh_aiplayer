// The Chat page drawn from a few log entries, in English and in Chinese: something a player said, the talk line's turn
// with a whisper, the relay handing work over, the work line's turn (a model step with its time and tokens, a tool call
// with a picture), and a routine's run. The labels in both languages, what is open by default, expanding a tool call
// (its arguments) and a turn, the 3D preview, the levels, and sending a line.

import assert from 'node:assert/strict'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, it, vi } from 'vitest'
import type { LogEntry } from '@/lib/logmodel'
import { panelStore } from '@/lib/data'
import { clearLog, startLog } from '@/lib/logstore'
import { ChatPage } from '@/views/chat/page'
import { useLanguage } from './catalog'
import { FakeEventSource, mockBrain, notFound, one, stubImage, text, texts, type } from './harness'

const scene = { size: { x: 1, y: 1, z: 1 } }
const brain = mockBrain({ otherwise: notFound })

beforeEach(() => {
  localStorage.clear()
  vi.stubGlobal('EventSource', FakeEventSource)
  brain.answers = {
    '/pictures/model': scene,
    '/items/names': { names: {} },
    '/command': { ok: true },
    '/runs/records?file=routine-2-r5.jsonl&after=0&limit=200': {
      records: [
        { t: 'call', n: 1, tool: 'look_around', input: {}, text: 'You are at (1,64,-3)', ok: true, ms: 40 },
        { t: 'log', text: '第 1 眼' },
      ],
      next: 2,
      total: 2,
    },
    '/runs/records': { records: [], next: 2, total: 2 },
    '/log': { entries: [], more: false },
  }
})
afterEach(() => {
  panelStore.set((p) => ({ ...p, status: null, overview: null }))
  clearLog()
})

const T0 = Date.now() - 120_000
/**
 * Each page gets entries with ids of their own: what was opened or closed is remembered by key (built from the ids) for
 * the page's whole life, as it is in the browser, so one test's expanded tool call is not the next one's.
 */
let firstId = 0
function entries(): LogEntry[] {
  const base = firstId
  firstId += 100
  let n = 0
  const e = (kind: string, text: string, extra: Partial<LogEntry> = {}): LogEntry => {
    n++
    return { id: base + n, time: T0 + n * 1000, kind, text, ...extra }
  }
  const run = {
    id: 'r3',
    kind: 'routine',
    name: '整理抽屉',
    status: 'running',
    startedAt: T0 + 14_000,
    calls: 0,
    tasks: 0,
    errors: 0,
    file: 'routine-1-r3.jsonl',
  }
  return [
    e('chat', '把箱子拆了', { who: '阿露' }),
    e('turn', '第 40 轮开始：阿露 说：把箱子拆了', { turn: 40, agent: 'talk' }),
    e('model_call', '第 1 步', { turn: 40, step: 1, agent: 'talk', call: { state: 'done', step: 1, ms: 900, inputTokens: 500, outputTokens: 20 } }),
    e('say', '好，这就拆。', { who: 'Alu', agent: 'talk', turn: 40, step: 1, channel: 'whisper', to: '阿露' }),
    e('relay', '对话线 → 干活线：把他指着的那个箱子拆了', { agent: 'talk', turn: 40, relay: { type: 'tell', from: 'talk', to: 'work' } }),
    e('turn', '第 40 轮结束（调了 1 次模型）', { turn: 40, agent: 'talk' }),
    e('turn', '第 41 轮开始：对话线交代：把他指着的那个箱子拆了', { turn: 41, agent: 'work' }),
    e('model_call', '第 1 步', {
      turn: 41,
      step: 1,
      agent: 'work',
      call: { state: 'done', step: 1, ms: 7500, inputTokens: 1000, outputTokens: 30, cacheReadTokens: 900, stop: 'tool_calls', toolCalls: 1 },
    }),
    e('tool_call', '{"x1":6,"z1":-8,"x2":13,"z2":-1,"y":64}', { turn: 41, step: 1, agent: 'work', source: 'model', who: 'flatten_area' }),
    e('tool_result', 'Task t1 (flatten) started', {
      turn: 41,
      step: 1,
      agent: 'work',
      source: 'model',
      who: 'flatten_area',
      pictures: ['pic1'],
      scenes: ['pic1'],
    }),
    e('model_call', '第 2 步', {
      turn: 41,
      step: 2,
      agent: 'work',
      call: { state: 'done', step: 2, ms: 2500, inputTokens: 1200, outputTokens: 10, cacheReadTokens: 1000, stop: 'end', toolCalls: 0 },
    }),
    e('model_text', '开始平了。', { turn: 41, step: 2, agent: 'work' }),
    e('turn', '第 41 轮结束（调了 2 次模型）', { turn: 41, agent: 'work' }),
    e('info', '例程 r3（整理抽屉）开始在后台跑。', { detail: 'await tool(…)', source: 'routine', runId: 'r3', agent: 'work', run }),
    e('run', '例程 r3：跑完了', {
      source: 'routine',
      runId: 'r3',
      agent: 'work',
      run: { ...run, status: 'done', endedAt: T0 + 16_500, calls: 12, tasks: 2, errors: 0 },
    }),
  ]
}

/** The Chat page with the entries sent through the log's stream. */
async function chatPage(): Promise<HTMLElement> {
  const { container } = render(<ChatPage sub={undefined} />)
  act(() => startLog())
  act(() => {
    for (const entry of entries()) FakeEventSource.send(entry)
  })
  await waitFor(() => assert.ok(container.querySelector('.run')))
  const page = container.querySelector('section#page-chat')
  assert.ok(page instanceof HTMLElement)
  return page
}

/** The work line's turn (the newest: open by default). */
const workTurn = (page: HTMLElement): HTMLElement => one('.lane.work .turn', page)

describe('the Chat page in English', () => {
  beforeAll(() => useLanguage('eng'))

  it('labels where each line was said, the relay, the work turn open with its steps, and the run', async () => {
    const page = await chatPage()
    assert.equal(page.className, 'page page-chat')
    assert.deepEqual(texts('.segmented button', page), ['Talk only', "Plus the model's decisions", 'Everything'])
    assert.equal(one('.segmented button[aria-checked="true"]', page).textContent, "Plus the model's decisions")
    assert.deepEqual(texts('.lane-head', page), ['What was said', 'What was done'])

    // A player in public chat; its whisper back, with its head
    const player = one('.msg.from-player', page)
    assert.ok(player.matches('.msg.from-player.at-public:not(.whisper)'))
    assert.equal(text('.who', player), '阿露')
    assert.equal(text('.ch', player), 'Public chat')
    const said = one('.msg.from-bot', page)
    assert.ok(said.matches('.msg.from-bot.at-whisper.whisper'))
    assert.equal(text('.ch.ch-whisper', said), 'Whisper → 阿露')
    assert.equal(one('.ch.ch-whisper', said).title, 'Whispered to 阿露 in the game: only they see it')
    assert.equal(one('canvas.head', said).getAttribute('aria-label'), "Alu's avatar")
    assert.equal(text('.bubble', said), '好，这就拆。')

    // The relay spans both sides
    const relay = one('.trow.span .lane.both .rband', page)
    assert.equal(relay.className, 'rband k-tell')
    assert.equal(text('.relay-route', relay), 'Talk line──→Work line')
    assert.equal(text('.chip', relay), 'Handed over')
    assert.equal(text('.relay-text', relay), '把他指着的那个箱子拆了')

    // The talk line's turn is collapsed (not running); the work line's newest is open
    const talk = one('.lane.talk .turn', page)
    assert.ok(talk.matches('.turn.quiet:not(.open)'))
    assert.equal(text('.tag', talk), 'Talk line')
    assert.equal(text('.turn-n', talk), 'Turn 40')
    assert.equal(text('.stats', talk), '1 step · 4.0 s')
    assert.equal(one('.turn-head', talk).getAttribute('aria-expanded'), 'false')
    const work = workTurn(page)
    assert.ok(work.matches('.turn.open:not(.quiet)'))
    assert.equal(one('.turn-head', work).getAttribute('aria-expanded'), 'true')
    assert.equal(text('.tag', work), 'Work line')
    assert.equal(text('.turn-n', work), 'Turn 41')
    assert.equal(text('.turn-trigger', work), '对话线交代：把他指着的那个箱子拆了')
    assert.equal(text('.turn-meta .stats', work), '2 steps · 1 tool use · 6.0 s · in 2200 (cached 1900) · out 40')
    assert.deepEqual(texts('.step-head', work), ['Step 17.5 s·in 1000 (cached 900) · out 30', 'Step 22.5 s·in 1200 (cached 1000) · out 10·Finished writing'])
    assert.equal(text('.model-text', work), 'It wrote开始平了。')

    // A routine's run: one summary block
    const run = one('.run', page)
    assert.equal(run.className, 'run done')
    assert.equal(text('.tag', run), 'Routine')
    assert.equal(text('.run-name', run), 'r3 整理抽屉')
    assert.equal(text('.turn-meta .chip', run), 'Finished · 2.5 s')
    assert.equal(text('.stats', run), '12 calls · started 2 tasks · no errors')
    assert.deepEqual(texts('details.fold > summary', run), ['The program it wrote', 'Each step (12 calls)'])
  })

  it("the bot's own lines have its head drawn from its skin picture, loaded once for all of them", async () => {
    const asked = stubImage()
    act(() => panelStore.set((p) => ({ ...p, overview: { bot: { name: 'Alu', skinPicture: 'a1' } } })))
    const page = await chatPage()
    assert.equal(page.querySelectorAll('.msg.from-bot canvas.head').length, 1)
    assert.equal(page.querySelectorAll('.msg.from-player canvas.head').length, 0)
    await waitFor(() => assert.deepEqual(asked, ['/api/bot/skin.png?v=a1']))
  })

  it('a tool call reads as one line collapsed, and shows its arguments and result expanded', async () => {
    const page = await chatPage()
    const tool = one('details.tool', workTurn(page))
    assert.equal(tool.className, 'tool ok')
    assert.equal(text('.tool-name', tool), 'flatten_area')
    assert.equal(text('.tool-args.said', tool), '(6,-8)–(13,-1) · y=64')
    assert.equal(text('.tool-result', tool), '→ Task t1 (flatten) started')
    assert.equal(text('.tool-body', tool), '')
    fireEvent.click(one('summary', tool))
    await waitFor(() => assert.deepEqual(texts('.tool-body .label', tool), ['Arguments', 'Result']))
    assert.deepEqual(texts('.tool-body pre', tool), [JSON.stringify({ x1: 6, z1: -8, x2: 13, z2: -1, y: 64 }, null, 2), 'Task t1 (flatten) started'])
  })

  it('a collapsed turn opens on its head, and "Collapse all" closes every open one', async () => {
    const page = await chatPage()
    const talk = one('.lane.talk .turn', page)
    fireEvent.click(one('.turn-head', talk))
    await waitFor(() => assert.ok(one('.lane.talk .turn', page).matches('.open.quiet')))
    const opened = one('.lane.talk .turn', page)
    assert.equal(text('.turn-model', opened), 'Woken by:阿露 说：把箱子拆了')
    assert.equal(text('.step-head', opened), 'Step 1900 ms·in 500 · out 20')
    fireEvent.click(one('.chat-bar button[title="Collapse every turn that is open"]', page))
    await waitFor(() => assert.equal(page.querySelectorAll('.turn-head[aria-expanded="true"]').length, 0))
  })

  it('a picture from a tool result opens a 3D preview, one at a time; a picture cleaned up says so', async () => {
    const page = await chatPage()
    const box = one('.tool-pictures .log-picture-box', page)
    const img = one('img.log-picture', box)
    assert.equal(img.getAttribute('src'), '/api/pictures/file?id=pic1')
    assert.equal(one('a', box).getAttribute('href'), '/api/pictures/file?id=pic1')
    const button = one('.row button', box)
    assert.equal(button.textContent, '3D preview')
    fireEvent.click(button)
    await waitFor(() => assert.equal(one('.row button', box).textContent, 'Close 3D preview'))
    assert.ok(brain.requests.some((r) => r.path === '/pictures/model?id=pic1'))
    // jsdom has no WebGL: the viewer says so inside the preview
    assert.match(text('.log-viewer', box), /cannot run WebGL/)
    fireEvent.click(one('.row button', box))
    await waitFor(() => assert.equal(one('.row button', box).textContent, '3D preview'))
    assert.equal(text('.log-viewer', box), '')
    fireEvent.error(img)
    await waitFor(() => assert.equal(text('span.muted', box), '(this picture has been cleaned up)'))
  })

  it('talk only shows one column of what was said, with the relay in one line; the level is remembered', async () => {
    const page = await chatPage()
    fireEvent.click(one('.segmented button[title="What players said, what it said, and what you said on the panel"]', page))
    await waitFor(() => assert.equal(page.className, 'page page-chat talk-only'))
    assert.equal(one('.timeline', page).className, 'timeline talk-only')
    assert.equal(page.querySelectorAll('.turn, .run').length, 0)
    const relay = one('.rband', page)
    assert.equal(relay.className, 'rband k-tell compact')
    assert.equal(relay.title, '把他指着的那个箱子拆了')
    assert.equal(localStorage.getItem('aiplayer.chat.level'), '1')
  })

  it('a routine still running ticks, can be stopped, follows its run entry as it changes, and lists its steps from the brain', async () => {
    const page = await chatPage()
    const startedAt = Date.now() - 5000
    const routine = { id: 'r5', kind: 'routine', name: '转一圈', status: 'running', startedAt, calls: 3, tasks: 0, errors: 0, file: 'routine-2-r5.jsonl' }
    act(() => {
      panelStore.set((p) => ({
        ...p,
        status: {
          time: Date.now(),
          source: 'status',
          agents: [{ agent: 'work', model: { state: 'idle' }, turn: null, pending: 0, routine: { ...routine, waiting: 'look_around {}' } }],
        },
      }))
      FakeEventSource.send({
        id: 9000,
        time: startedAt,
        kind: 'run',
        text: '例程 r5：在跑',
        source: 'routine',
        runId: 'r5',
        agent: 'work',
        run: { ...routine, waiting: 'look_around {}' },
      })
    })
    const run = (): HTMLElement => one('.run.running', page)
    await waitFor(() => assert.equal(text('.stats', run()), '3 calls · started 0 tasks · no errors'))
    assert.match(text('.turn-meta .chip', run()), /^Running for \d+\.\d s$/)
    assert.equal(text('.run-wait', run()), 'Waiting forlook_around')
    assert.equal(text('.turn-meta button', run()), 'Stop this routine')
    // The same entry again, changed in place: the block follows
    act(() => {
      FakeEventSource.send({
        id: 9000,
        time: startedAt,
        kind: 'run',
        text: '例程 r5：在跑',
        source: 'routine',
        runId: 'r5',
        agent: 'work',
        run: { ...routine, calls: 20, errors: 1 },
      })
    })
    await waitFor(() => assert.equal(text('.stats', run()), '20 calls · started 0 tasks · 1 failed'))
    fireEvent.click(one('details.fold:last-of-type > summary', run()))
    await waitFor(() => assert.deepEqual(texts('.run-calls .tool-name', run()), ['look_around']))
    assert.equal(text('.run-calls .run-log', run()), 'log第 1 眼')
    assert.ok(brain.requests.some((r) => r.path === '/runs/records?file=routine-2-r5.jsonl&after=0&limit=200'))
  })

  it('scrolling to the top fetches the entries before the first and puts them above; the start of the log says so', async () => {
    brain.answers['/log'] = { entries: [{ id: firstId - 1, time: T0, kind: 'chat', text: '早上好', who: 'Steve' }], more: false }
    const page = await chatPage()
    assert.equal(text('.older', page), 'Show earlier')
    // jsdom lays nothing out: the log is at its top (and its bottom)
    fireEvent.scroll(one('.log-scroll', page))
    await waitFor(() => assert.equal(text('.older', page), "That's the start: older entries have expired and been deleted (they are kept for 14 days)."))
    const asked = brain.requests.find((r) => r.path.startsWith('/log?before='))
    assert.equal(asked?.path, `/log?before=${firstId - 99}&limit=300`)
    assert.deepEqual(texts('.msg .bubble', page).slice(0, 2), ['早上好', '把箱子拆了'])
  })

  it('away from the bottom, "Back to latest" shows and says when newer entries came; it takes the view back down', async () => {
    const page = await chatPage()
    const scroller = one('.log-scroll', page)
    const jump = one('.jump', page)
    assert.equal(jump.hidden, true)
    // jsdom lays nothing out: give the log a height and a place in it, halfway up
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 500 })
    fireEvent.scroll(scroller)
    await waitFor(() => assert.equal(jump.hidden, false))
    assert.equal(jump.textContent, 'Back to latest')
    act(() => FakeEventSource.send({ id: firstId + 50, time: Date.now(), kind: 'chat', text: '在吗', who: 'Steve' }))
    await waitFor(() => assert.equal(jump.textContent, 'Back to latest (new entries)'))
    // It stayed where the viewer left it
    assert.equal(scroller.scrollTop, 500)
    fireEvent.click(jump)
    await waitFor(() => assert.equal(jump.hidden, true))
    assert.equal(scroller.scrollTop, 1000)
  })

  it('Enter sends what is typed as the owner and empties the box', async () => {
    const page = await chatPage()
    const box = one('.composer textarea', page) as HTMLTextAreaElement
    assert.equal(box.getAttribute('aria-label'), 'Give it an instruction')
    type(box, '  平一下  ')
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => assert.deepEqual(brain.requests.find((r) => r.path === '/command')?.body, { text: '平一下' }))
    await waitFor(() => assert.equal(box.value, ''))
    // Shift+Enter is a new line, not a send
    type(box, 'two')
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    assert.equal(brain.requests.filter((r) => r.path === '/command').length, 1)
  })
})

describe('the Chat page in Chinese', () => {
  beforeAll(() => useLanguage('zho'))

  it('the same entries in Chinese', async () => {
    const page = await chatPage()
    assert.deepEqual(texts('.segmented button', page), ['只看对话', '加上模型的决策', '全部'])
    assert.deepEqual(texts('.lane-head', page), ['说了什么', '干了什么'])
    assert.equal(text('.msg.from-player .ch', page), '公屏')
    assert.equal(text('.msg.from-bot .ch', page), '私聊 → 阿露')
    const relay = one('.rband', page)
    assert.equal(text('.relay-route', relay), '对话线──→干活线')
    assert.equal(text('.chip', relay), '交事')
    const talk = one('.lane.talk .turn', page)
    assert.equal(text('.turn-n', talk), '第 40 轮')
    assert.equal(text('.stats', talk), '1 步 · 4.0 秒')
    const work = workTurn(page)
    assert.equal(text('.tag', work), '干活线')
    assert.equal(text('.turn-n', work), '第 41 轮')
    assert.equal(texts('.step-head', work)[0], '第 1 步7.5 秒·入 1000（缓存 900） · 出 30')
    assert.equal(text('.model-text', work), '它写道开始平了。')
    const run = one('.run', page)
    assert.equal(text('.tag', run), '例程')
    assert.equal(text('.turn-meta .chip', run), '跑完了 · 2.5 秒')
    assert.equal(text('.stats', run), '12 次调用 · 开了 2 个任务 · 没有出错')
    assert.equal(text('.composer button[type="submit"]', page), '发送')
  })

  it('expanding a tool call shows its arguments', async () => {
    const page = await chatPage()
    const tool = one('details.tool', workTurn(page))
    fireEvent.click(one('summary', tool))
    await waitFor(() => assert.deepEqual(texts('.tool-body .label', tool), ['参数', '结果']))
    assert.equal(texts('.tool-body pre', tool)[0], JSON.stringify({ x1: 6, z1: -8, x2: 13, z2: -1, y: 64 }, null, 2))
    assert.equal(text('.row button', one('.tool-pictures', page)), '三维预览')
  })
})
