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

/** The newest EventSource the log store opened: entries are sent through it as the brain would. */
let stream: FakeEventSource | null = null
class FakeEventSource {
  static readonly CLOSED = 2
  readyState = 1
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  constructor(readonly url: string) {
    stream = this
  }
  close(): void {
    this.readyState = FakeEventSource.CLOSED
  }
}

/** The requests the page made (path without /api), and how the brain answers them. */
let requests: { method: string; path: string; body: unknown }[] = []
const scene = { size: { x: 1, y: 1, z: 1 } }
/** What the brain answers when the page asks for entries before its first. */
let earlier: LogEntry[] = []

beforeEach(() => {
  requests = []
  earlier = []
  localStorage.clear()
  vi.stubGlobal('EventSource', FakeEventSource)
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = url.replace(/^\/api/, '')
    const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
    requests.push({ method, path, body })
    if (path.startsWith('/pictures/model')) return Response.json(scene)
    if (path.startsWith('/items/names')) return Response.json({ names: {} })
    if (path === '/command') return Response.json({ ok: true })
    if (path.startsWith('/runs/records?file=routine-2-r5.jsonl&after=0')) {
      return Response.json({
        records: [
          { t: 'call', n: 1, tool: 'look_around', input: {}, text: 'You are at (1,64,-3)', ok: true, ms: 40 },
          { t: 'log', text: '第 1 眼' },
        ],
        next: 2,
        total: 2,
      })
    }
    if (path.startsWith('/runs/records')) return Response.json({ records: [], next: 2, total: 2 })
    if (path.startsWith('/log?before=')) return Response.json({ entries: earlier, more: false })
    return Response.json({ error: { code: 'not_found', message: 'no' } }, { status: 404 })
  })
})
afterEach(() => {
  panelStore.set((p) => ({ ...p, status: null, overview: null }))
  clearLog()
  stream = null
  vi.unstubAllGlobals()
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
  const source = stream
  assert.ok(source, 'the log store opened no stream')
  act(() => {
    for (const entry of entries()) source.onmessage?.({ data: JSON.stringify(entry) })
  })
  await waitFor(() => assert.ok(container.querySelector('.run')))
  const page = container.querySelector('section#page-chat')
  assert.ok(page instanceof HTMLElement)
  return page
}

const one = (root: ParentNode, selector: string): HTMLElement => {
  const el = root.querySelector(selector)
  assert.ok(el instanceof HTMLElement, `nothing matches ${selector}`)
  return el
}
const text = (root: ParentNode, selector: string): string => one(root, selector).textContent ?? ''
const texts = (root: ParentNode, selector: string): string[] => [...root.querySelectorAll(selector)].map((el) => el.textContent ?? '')
/** The work line's turn (the newest: open by default). */
const workTurn = (page: HTMLElement): HTMLElement => one(page, '.lane.work .turn')

describe('the Chat page in English', () => {
  beforeAll(() => useLanguage('eng'))

  it('labels where each line was said, the relay, the work turn open with its steps, and the run', async () => {
    const page = await chatPage()
    assert.equal(page.className, 'page page-chat')
    assert.deepEqual(texts(page, '.segmented button'), ['Talk only', "Plus the model's decisions", 'Everything'])
    assert.equal(one(page, '.segmented button[aria-checked="true"]').textContent, "Plus the model's decisions")
    assert.deepEqual(texts(page, '.lane-head'), ['What was said', 'What was done'])

    // A player in public chat; its whisper back, with its head
    const player = one(page, '.msg.from-player')
    assert.equal(player.className, 'msg from-player at-public')
    assert.equal(text(player, '.who'), '阿露')
    assert.equal(text(player, '.ch'), 'Public chat')
    const said = one(page, '.msg.from-bot')
    assert.equal(said.className, 'msg from-bot at-whisper whisper')
    assert.equal(text(said, '.ch.ch-whisper'), 'Whisper → 阿露')
    assert.equal(one(said, '.ch.ch-whisper').title, 'Whispered to 阿露 in the game: only they see it')
    assert.equal(one(said, 'canvas.head').getAttribute('aria-label'), "Alu's avatar")
    assert.equal(text(said, '.bubble'), '好，这就拆。')

    // The relay spans both sides
    const relay = one(page, '.trow.span .lane.both .rband')
    assert.equal(relay.className, 'rband k-tell to-work')
    assert.equal(text(relay, '.relay-route'), 'Talk line──→Work line')
    assert.equal(text(relay, '.chip'), 'Handed over')
    assert.equal(text(relay, '.relay-text'), '把他指着的那个箱子拆了')

    // The talk line's turn is collapsed (not running); the work line's newest is open
    const talk = one(page, '.lane.talk .turn')
    assert.equal(talk.className, 'turn quiet')
    assert.equal(text(talk, '.tag'), 'Talk line')
    assert.equal(text(talk, '.turn-n'), 'Turn 40')
    assert.equal(text(talk, '.stats'), '1 step · 4.0 s')
    assert.equal(one(talk, '.turn-head').getAttribute('aria-expanded'), 'false')
    const work = workTurn(page)
    assert.equal(work.className, 'turn open')
    assert.equal(one(work, '.turn-head').getAttribute('aria-expanded'), 'true')
    assert.equal(text(work, '.tag'), 'Work line')
    assert.equal(text(work, '.turn-n'), 'Turn 41')
    assert.equal(text(work, '.turn-trigger'), '对话线交代：把他指着的那个箱子拆了')
    assert.equal(text(work, '.turn-meta .stats'), '2 steps · 1 tool use · 6.0 s · in 2200 (cached 1900) · out 40')
    assert.deepEqual(texts(work, '.step-head'), ['Step 17.5 s·in 1000 (cached 900) · out 30', 'Step 22.5 s·in 1200 (cached 1000) · out 10·Finished writing'])
    assert.equal(text(work, '.model-text'), 'It wrote开始平了。')

    // A routine's run: one summary block
    const run = one(page, '.run')
    assert.equal(run.className, 'run done')
    assert.equal(text(run, '.tag'), 'Routine')
    assert.equal(text(run, '.run-name'), 'r3 整理抽屉')
    assert.equal(text(run, '.turn-meta .chip'), 'Finished · 2.5 s')
    assert.equal(text(run, '.stats'), '12 calls · started 2 tasks · no errors')
    assert.deepEqual(texts(run, 'details.fold > summary'), ['The program it wrote', 'Each step (12 calls)'])
  })

  it("the bot's own lines have its head drawn from its skin picture, loaded once for all of them", async () => {
    const asked: string[] = []
    vi.stubGlobal(
      'Image',
      class {
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        set src(value: string) {
          asked.push(value)
        }
      },
    )
    act(() => panelStore.set((p) => ({ ...p, overview: { bot: { name: 'Alu', skinPicture: 'a1' } } })))
    const page = await chatPage()
    assert.equal(page.querySelectorAll('.msg.from-bot canvas.head').length, 1)
    assert.equal(page.querySelectorAll('.msg.from-player canvas.head').length, 0)
    await waitFor(() => assert.deepEqual(asked, ['/api/bot/skin.png?v=a1']))
  })

  it('a tool call reads as one line collapsed, and shows its arguments and result expanded', async () => {
    const page = await chatPage()
    const tool = one(workTurn(page), 'details.tool')
    assert.equal(tool.className, 'tool ok')
    assert.equal(text(tool, '.tool-name'), 'flatten_area')
    assert.equal(text(tool, '.tool-args.said'), '(6,-8)–(13,-1) · y=64')
    assert.equal(text(tool, '.tool-result'), '→ Task t1 (flatten) started')
    assert.equal(text(tool, '.tool-body'), '')
    fireEvent.click(one(tool, 'summary'))
    await waitFor(() => assert.deepEqual(texts(tool, '.tool-body .label'), ['Arguments', 'Result']))
    assert.deepEqual(texts(tool, '.tool-body pre'), [JSON.stringify({ x1: 6, z1: -8, x2: 13, z2: -1, y: 64 }, null, 2), 'Task t1 (flatten) started'])
  })

  it('a collapsed turn opens on its head, and "Collapse all" closes every open one', async () => {
    const page = await chatPage()
    const talk = one(page, '.lane.talk .turn')
    fireEvent.click(one(talk, '.turn-head'))
    await waitFor(() => assert.equal(one(page, '.lane.talk .turn').className, 'turn open quiet'))
    const opened = one(page, '.lane.talk .turn')
    assert.equal(text(opened, '.turn-model'), 'Woken by:阿露 说：把箱子拆了')
    assert.equal(text(opened, '.step-head'), 'Step 1900 ms·in 500 · out 20')
    fireEvent.click(one(page, '.chat-bar button[title="Collapse every turn that is open"]'))
    await waitFor(() => assert.equal(page.querySelectorAll('.turn-head[aria-expanded="true"]').length, 0))
  })

  it('a picture from a tool result opens a 3D preview, one at a time; a picture cleaned up says so', async () => {
    const page = await chatPage()
    const box = one(page, '.tool-pictures .log-picture-box')
    const img = one(box, 'img.log-picture')
    assert.equal(img.getAttribute('src'), '/api/pictures/file?id=pic1')
    assert.equal(one(box, 'a').getAttribute('href'), '/api/pictures/file?id=pic1')
    const button = one(box, '.row button')
    assert.equal(button.textContent, '3D preview')
    fireEvent.click(button)
    await waitFor(() => assert.equal(one(box, '.row button').textContent, 'Close 3D preview'))
    assert.ok(requests.some((r) => r.path === '/pictures/model?id=pic1'))
    // jsdom has no WebGL: the viewer says so inside the preview
    assert.match(text(box, '.log-viewer'), /cannot run WebGL/)
    fireEvent.click(one(box, '.row button'))
    await waitFor(() => assert.equal(one(box, '.row button').textContent, '3D preview'))
    assert.equal(text(box, '.log-viewer'), '')
    fireEvent.error(img)
    await waitFor(() => assert.equal(text(box, 'span.muted'), '(this picture has been cleaned up)'))
  })

  it('talk only shows one column of what was said, with the relay in one line; the level is remembered', async () => {
    const page = await chatPage()
    fireEvent.click(one(page, '.segmented button[title="What players said, what it said, and what you said on the panel"]'))
    await waitFor(() => assert.equal(page.className, 'page page-chat talk-only'))
    assert.equal(one(page, '.timeline').className, 'timeline talk-only')
    assert.equal(page.querySelectorAll('.turn, .run').length, 0)
    const relay = one(page, '.rband')
    assert.equal(relay.className, 'rband k-tell to-work compact')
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
      stream?.onmessage?.({
        data: JSON.stringify({
          id: 9000,
          time: startedAt,
          kind: 'run',
          text: '例程 r5：在跑',
          source: 'routine',
          runId: 'r5',
          agent: 'work',
          run: { ...routine, waiting: 'look_around {}' },
        }),
      })
    })
    const run = (): HTMLElement => one(page, '.run.running')
    await waitFor(() => assert.equal(text(run(), '.stats'), '3 calls · started 0 tasks · no errors'))
    assert.match(text(run(), '.turn-meta .chip'), /^Running for \d+\.\d s$/)
    assert.equal(text(run(), '.run-wait'), 'Waiting forlook_around')
    assert.equal(text(run(), '.turn-meta button'), 'Stop this routine')
    // The same entry again, changed in place: the block follows
    act(() => {
      stream?.onmessage?.({
        data: JSON.stringify({
          id: 9000,
          time: startedAt,
          kind: 'run',
          text: '例程 r5：在跑',
          source: 'routine',
          runId: 'r5',
          agent: 'work',
          run: { ...routine, calls: 20, errors: 1 },
        }),
      })
    })
    await waitFor(() => assert.equal(text(run(), '.stats'), '20 calls · started 0 tasks · 1 failed'))
    fireEvent.click(one(run(), 'details.fold:last-of-type > summary'))
    await waitFor(() => assert.deepEqual(texts(run(), '.run-calls .tool-name'), ['look_around']))
    assert.equal(text(run(), '.run-calls .run-log'), 'log第 1 眼')
    assert.ok(requests.some((r) => r.path === '/runs/records?file=routine-2-r5.jsonl&after=0&limit=200'))
  })

  it('scrolling to the top fetches the entries before the first and puts them above; the start of the log says so', async () => {
    earlier = [{ id: firstId - 1, time: T0, kind: 'chat', text: '早上好', who: 'Steve' }]
    const page = await chatPage()
    assert.equal(text(page, '.older'), 'Show earlier')
    // jsdom lays nothing out: the log is at its top (and its bottom)
    fireEvent.scroll(one(page, '.log-scroll'))
    await waitFor(() => assert.equal(text(page, '.older'), "That's the start: older entries have expired and been deleted (they are kept for 14 days)."))
    const asked = requests.find((r) => r.path.startsWith('/log?before='))
    assert.equal(asked?.path, `/log?before=${firstId - 99}&limit=300`)
    assert.deepEqual(texts(page, '.msg .bubble').slice(0, 2), ['早上好', '把箱子拆了'])
  })

  it('away from the bottom, "Back to latest" shows and says when newer entries came; it takes the view back down', async () => {
    const page = await chatPage()
    const scroller = one(page, '.log-scroll')
    const jump = one(page, '.jump')
    assert.equal(jump.hidden, true)
    // jsdom lays nothing out: give the log a height and a place in it, halfway up
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, value: 1000 })
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, value: 300 })
    Object.defineProperty(scroller, 'scrollTop', { configurable: true, writable: true, value: 500 })
    fireEvent.scroll(scroller)
    await waitFor(() => assert.equal(jump.hidden, false))
    assert.equal(jump.textContent, 'Back to latest')
    act(() => stream?.onmessage?.({ data: JSON.stringify({ id: firstId + 50, time: Date.now(), kind: 'chat', text: '在吗', who: 'Steve' }) }))
    await waitFor(() => assert.equal(jump.textContent, 'Back to latest (new entries)'))
    // It stayed where the viewer left it
    assert.equal(scroller.scrollTop, 500)
    fireEvent.click(jump)
    await waitFor(() => assert.equal(jump.hidden, true))
    assert.equal(scroller.scrollTop, 1000)
  })

  it('Enter sends what is typed as the owner and empties the box', async () => {
    const page = await chatPage()
    const box = one(page, '.composer textarea') as HTMLTextAreaElement
    assert.equal(box.getAttribute('aria-label'), 'Give it an instruction')
    fireEvent.change(box, { target: { value: '  平一下  ' } })
    fireEvent.keyDown(box, { key: 'Enter' })
    await waitFor(() => assert.deepEqual(requests.find((r) => r.path === '/command')?.body, { text: '平一下' }))
    await waitFor(() => assert.equal(box.value, ''))
    // Shift+Enter is a new line, not a send
    fireEvent.change(box, { target: { value: 'two' } })
    fireEvent.keyDown(box, { key: 'Enter', shiftKey: true })
    assert.equal(requests.filter((r) => r.path === '/command').length, 1)
  })
})

describe('the Chat page in Chinese', () => {
  beforeAll(() => useLanguage('zho'))

  it('the same entries in Chinese', async () => {
    const page = await chatPage()
    assert.deepEqual(texts(page, '.segmented button'), ['只看对话', '加上模型的决策', '全部'])
    assert.deepEqual(texts(page, '.lane-head'), ['说了什么', '干了什么'])
    assert.equal(text(page, '.msg.from-player .ch'), '公屏')
    assert.equal(text(page, '.msg.from-bot .ch'), '私聊 → 阿露')
    const relay = one(page, '.rband')
    assert.equal(text(relay, '.relay-route'), '对话线──→干活线')
    assert.equal(text(relay, '.chip'), '交事')
    const talk = one(page, '.lane.talk .turn')
    assert.equal(text(talk, '.turn-n'), '第 40 轮')
    assert.equal(text(talk, '.stats'), '1 步 · 4.0 秒')
    const work = workTurn(page)
    assert.equal(text(work, '.tag'), '干活线')
    assert.equal(text(work, '.turn-n'), '第 41 轮')
    assert.equal(texts(work, '.step-head')[0], '第 1 步7.5 秒·入 1000（缓存 900） · 出 30')
    assert.equal(text(work, '.model-text'), '它写道开始平了。')
    const run = one(page, '.run')
    assert.equal(text(run, '.tag'), '例程')
    assert.equal(text(run, '.turn-meta .chip'), '跑完了 · 2.5 秒')
    assert.equal(text(run, '.stats'), '12 次调用 · 开了 2 个任务 · 没有出错')
    assert.equal(text(page, '.composer button[type="submit"]'), '发送')
  })

  it('expanding a tool call shows its arguments', async () => {
    const page = await chatPage()
    const tool = one(workTurn(page), 'details.tool')
    fireEvent.click(one(tool, 'summary'))
    await waitFor(() => assert.deepEqual(texts(tool, '.tool-body .label'), ['参数', '结果']))
    assert.equal(texts(tool, '.tool-body pre')[0], JSON.stringify({ x1: 6, z1: -8, x2: 13, z2: -1, y: 64 }, null, 2))
    assert.equal(text(one(page, '.tool-pictures'), '.row button'), '三维预览')
  })
})
