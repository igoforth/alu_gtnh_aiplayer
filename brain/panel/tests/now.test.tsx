// The "Now" page in its main states, in English and in Chinese: idle, thinking on step N (with the turn's last step
// from the log), a routine running, a question waiting for an answer; and what it does: the game view with a picked
// slot, the map asked for once in view, a helper's steps, the todo card, the command box.

import assert from 'node:assert/strict'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, it, vi } from 'vitest'
import { type PanelState, panelStore } from '@/lib/data'
import { clearLog, startLog } from '@/lib/logstore'
import type { AgentView, TodoItem } from '@/lib/types'
import { NowPage } from '@/views/now/page'
import { useLanguage } from './catalog'

const BASE: PanelState = {
  status: null,
  overview: { provider: { id: 'mock', modelId: 'deep' } },
  live: null,
  liveError: null,
  todo: null,
  error: null,
  lostAt: null,
  skew: 0,
}

/** One line of /api/status; the body line by default. */
const line = (extra: Partial<AgentView> = {}): AgentView => ({
  agent: 'main',
  model: { state: 'idle', provider: 'Mock', model: 'mock-deep' },
  turn: null,
  pending: 0,
  routine: null,
  body: { online: true, task: null, queue: [] },
  ...extra,
})
const status = (...agents: AgentView[]) => ({ time: Date.now(), source: 'status' as const, agents })
const show = (patch: Partial<PanelState>) => act(() => panelStore.set({ ...BASE, ...patch }))

/** The requests the page made (path without /api), and what the brain answers. */
let requests: { method: string; path: string; body: unknown }[] = []
let answers: Record<string, unknown> = {}
/** The map's observer: call it to bring the map into view. */
let seeMap: (() => void) | undefined

class FakeObserver {
  constructor(callback: (entries: { isIntersecting: boolean }[]) => void) {
    seeMap = () => callback([{ isIntersecting: true }])
  }
  observe() {}
  disconnect() {}
}

/** The log's live stream, fed by the test. */
class FakeSource {
  static last: FakeSource | undefined
  onopen: (() => void) | null = null
  onmessage: ((ev: { data: string }) => void) | null = null
  onerror: (() => void) | null = null
  readyState = 1
  constructor() {
    FakeSource.last = this
  }
  close() {}
}

beforeEach(() => {
  requests = []
  answers = {}
  seeMap = undefined
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const path = url.replace(/^\/api/, '')
    requests.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    const key = Object.keys(answers).find((k) => path.startsWith(k))
    return Response.json(key ? answers[key] : {})
  })
  vi.stubGlobal('IntersectionObserver', FakeObserver)
  vi.stubGlobal('EventSource', FakeSource)
  vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0))
  panelStore.set(BASE)
})
afterEach(() => {
  clearLog()
  vi.unstubAllGlobals()
})

const text = (selector: string): string => document.querySelector(selector)?.textContent ?? ''
const texts = (selector: string): string[] => [...document.querySelectorAll(selector)].map((el) => el.textContent ?? '')

/** Log entries, as the brain streams them. */
let nextId = 1
const feed = (...entries: Record<string, unknown>[]) =>
  act(() => {
    startLog()
    for (const e of entries) FakeSource.last?.onmessage?.({ data: JSON.stringify({ id: nextId++, time: Date.now(), ...e }) })
  })

const thinking = (since: number) =>
  status(
    line({
      model: { state: 'thinking', step: 3, since, provider: 'Mock', model: 'mock-deep' },
      turn: { id: 12, steps: 2, maxSteps: 20, about: 'Steve said: build a hut', startedAt: since - 20_000 },
    }),
  )

const routine = (now: number) =>
  status(
    line({
      routine: {
        id: 'r3',
        name: 'Chisel the dirt',
        startedAt: now - 64_000,
        limitMs: 7_200_000,
        calls: 312,
        tasks: 150,
        errors: 1,
        waiting: 'goto {"x":-519,"y":69,"z":85}',
        waitingSince: now - 4000,
      },
    }),
  )

const waiting = (now: number) =>
  status(
    line({ agent: 'talk', body: null }),
    line({ agent: 'work', waitingAnswer: { since: now - 95_000, text: '桨叶做好了。钢螺丝只剩 13 个，要不要补一些？' } }),
  )

describe('the Now page in English', () => {
  beforeAll(() => useLanguage('eng'))

  it('idle: the headline, when the model was last called, and what is quiet', async () => {
    await show({ status: status(line()) })
    render(<NowPage sub={undefined} />)
    assert.equal(document.querySelector('.now-head')?.className, 'now-head idle')
    assert.equal(text('.now-text'), 'Idle')
    assert.equal(text('.now-sub'), 'The model has not been called yet.')
    assert.equal(text('.now-quiet'), 'No routine running; the body has no task.')
    assert.equal(text('.now-more > summary'), 'Models, last routine, recently finished tasks')
    assert.equal(text('.now-game'), 'Looking at it in the game…')
    assert.equal(screen.getByRole('region', { name: 'Now' }).id, 'page-now')
  })

  it('thinking on step 3: how long, the turn, its trigger, the step before and the one now', async () => {
    const since = Date.now() - 5000
    await show({ status: thinking(since) })
    render(<NowPage sub={undefined} />)
    await feed(
      { kind: 'turn', text: 'Turn 12 started: Steve said: build a hut', agent: 'main', turn: 12 },
      { kind: 'tool_call', text: '{"x":1,"y":64,"z":2}', agent: 'main', turn: 12, step: 2, who: 'goto' },
      { kind: 'tool_result', text: 'Arrived at (1, 64, 2)', agent: 'main', turn: 12, step: 2, who: 'goto' },
    )
    assert.equal(document.querySelector('.now-head')?.className, 'now-head think')
    assert.equal(text('.now-text'), 'Thinking (step 3)')
    assert.match(text('.now-since'), /^for 5\.\d s$/)
    const card = document.querySelector('.now-card') as HTMLElement
    assert.deepEqual(
      [...card.querySelectorAll('.now-card-head > *')].map((el) => el.textContent?.replace(/\d+(\.\d)? s$/, 'N s')),
      ['Model', 'Turn 12', '2 / 20 steps so far', 'This turn has run for N s'],
    )
    await waitFor(() => assert.ok(card.querySelector('.now-tool')))
    assert.deepEqual(
      [...card.querySelectorAll('.now-row')].map((row) => row.textContent?.replace(/\d+\.\d s$/, 'N s')),
      ['TriggerSteve said: build a hut', 'Step 2goto(1,64,2)→ Arrived at (1, 64, 2)', 'NowThinking (step 3) N s'],
    )
    assert.ok(texts('.feed-row').some((row) => /goto/.test(row)))
  })

  it('a routine: its live counts, the step it waits on, and stopping it', async () => {
    await show({ status: routine(Date.now()) })
    render(<NowPage sub={undefined} />)
    assert.equal(text('.now-text'), 'Routine r3 is running in the background')
    assert.equal(text('.now-sub'), 'Chisel the dirt')
    assert.deepEqual(texts('.counter'), ['312tool calls', '150tasks', '1error'])
    assert.equal(document.querySelectorAll('.counter')[2]?.className, 'counter bad')
    const head = text('.now-card .now-card-head')
    assert.match(head, /^Routiner3 Chisel the dirtRunning for 1 min 0\d sUp to 2 h 00 minStop the routine$/)
    assert.match(text('.now-card .now-row'), /^Waiting ongoto\(-519,69,85\)for 4\.\d s$/)
    assert.equal(text('.now-quiet'), 'The body has no task.')
    fireEvent.click(screen.getByRole('button', { name: 'Stop the routine' }))
    await waitFor(() => assert.ok(requests.some((r) => r.method === 'POST' && r.path === '/routine/stop')))
  })

  it('a question waiting for an answer: the work line says what it asks, and "Answer it" goes to the chat', async () => {
    await show({ status: waiting(Date.now()) })
    render(<NowPage sub={undefined} />)
    assert.equal(document.querySelector('.now-head')?.className, 'now-head warn')
    assert.equal(text('.now-text'), 'Work line is waiting for an answer')
    assert.match(text('.now-since'), /^for 1 min 3\d s$/)
    const card = document.querySelector('.waiting-card') as HTMLElement
    assert.equal(card.getAttribute('role'), 'status')
    assert.match(card.querySelector('.now-card-head')?.textContent ?? '', /^Work lineIt is askingwaiting for 1 min 3\d s$/)
    assert.equal(card.querySelector('.waiting-question')?.textContent, '桨叶做好了。钢螺丝只剩 13 个，要不要补一些？')
    fireEvent.click(screen.getByRole('button', { name: 'Answer it' }))
    assert.equal(location.hash, '#chat')
    // Each line in the fold, by name
    assert.deepEqual(texts('.now-more h4'), ['Talk line', 'Work line'])
  })

  it('the game view: a picked slot shows what it is, and the map is asked for once it is in view', async () => {
    answers['/minimap'] = {
      available: true,
      x1: 0,
      z1: 0,
      width: 3,
      depth: 3,
      palette: [{ id: 'minecraft:grass', name: 'Grass', color: [90, 160, 60], known: true }],
      tops: [0, 0, 0, 0, 0, 0, 0, 0, 0],
      heights: [64, 64, 64, 64, 64, 64, 64, 64, 64],
      unloaded: 2,
      self: { x: 1.5, z: 1.5, yaw: 0 },
      players: [],
    }
    await show({
      status: status(line()),
      live: {
        online: true,
        connected: true,
        name: 'Alu',
        dim: 0,
        block: { x: 1, y: 64, z: 1 },
        yaw: 180,
        pitch: 45,
        onGround: true,
        health: 17,
        maxHealth: 20,
        food: 15,
        xpLevel: 7,
        heldSlot: 0,
        freeSlots: 35,
        settings: { invulnerable: true },
        inventory: [{ slot: 0, item: { id: 'minecraft:stone', meta: 0, count: 12, name: '石头', en: 'Stone', look: { color: [128, 128, 128] } } }],
        armor: [null, null, null, null],
        players: [{ name: 'Steve', isBot: false, dim: 0, dist: 6.4, dx: 4, dy: 0, dz: -5 }],
        world: { dayTime: 3000, isDay: true, raining: false, tps: 20 },
      },
    })
    render(<NowPage sub={undefined} />)
    assert.match(text('.hud-facts'), /^HP 17\/20Food 15\/20Level 7Invulnerable$/)
    assert.deepEqual(texts('.hud dd'), ['1, 64, 1 · Overworld', 'North, looking down', 'Day 09:00 · TPS 20'])
    assert.equal(text('.inv-held-name'), 'Stone')
    assert.equal(text('.near li'), 'Steve6.4 blocks · Northeast')
    assert.equal(text('.slot-detail'), 'Click a slot to see what it is.')
    fireEvent.click(screen.getByRole('button', { name: 'Stone, 12 items, held' }))
    assert.equal(text('.slot-detail'), 'Stone ×12  minecraft:stone')
    assert.equal(text('.card.map p'), 'Looking…')
    assert.ok(!requests.some((r) => r.path === '/minimap'))
    await act(async () => seeMap?.())
    await waitFor(() => assert.equal(text('.card.map .card-head'), 'Top-down map3×3 blocks, north up'))
    assert.deepEqual(texts('.card.map .hint'), [
      'The white arrow is it (pointing the way it faces); yellow dots are players. Hover to see what block is there.',
      '2 columns are in unloaded chunks and are drawn dark.',
    ])
  })

  it('a helper: thinking which step, and its steps shown on asking', async () => {
    const now = Date.now()
    answers['/helpers/view'] = {
      id: 'h3',
      task: 'Compare two recipes',
      status: 'running',
      model: 'mock-deep',
      transcript: [
        {
          n: 1,
          ms: 1200,
          inputTokens: 1000,
          outputTokens: 50,
          text: 'Looking up both',
          calls: [{ name: 'recipe', input: '{"q":"plate"}', result: 'Two recipes' }],
        },
      ],
    }
    await show({
      status: {
        ...status(line()),
        helpers: {
          max: 3,
          maxSteps: 40,
          model: { provider: 'Mock', model: 'mock-deep', own: false },
          running: [
            { id: 'h3', task: 'Compare two recipes\nin detail', status: 'running', steps: 1, maxSteps: 40, startedAt: now - 3000, thinkingSince: now - 1000 },
          ],
          recent: [],
        },
      },
    })
    render(<NowPage sub={undefined} />)
    const block = document.querySelector('.helpers-card') as HTMLElement
    assert.match(
      block.querySelector('.now-card-head')?.textContent ?? '',
      /^Helper1 thinkingUp to 3 at once · up to 40 steps eachModel: Same as the talk line \(Mock \/ mock-deep\)$/,
    )
    assert.match(block.querySelector('.helper-sub')?.textContent ?? '', /^Thinking about step 2 · for 3\.\d sAt most 40 steps$/)
    assert.equal(block.querySelector('.helper-what')?.textContent, 'Compare two recipes')
    fireEvent.click(screen.getByRole('button', { name: 'Show steps' }))
    assert.equal(text('.helper-process'), 'Loading…')
    await waitFor(() => assert.ok(document.querySelector('.helper-step')))
    assert.match(text('.helper-step .step-head'), /^Step 11\.2 sin 1000 \/ out 50$/)
    assert.equal(text('.helper-step .model-text'), 'It wroteLooking up both')
    assert.equal(text('.helper-call > summary'), 'recipeq=plate→ Two recipes')
    assert.equal(screen.getByRole('button', { name: 'Hide' }).getAttribute('aria-expanded'), 'true')
    assert.ok(requests.some((r) => r.path === '/helpers/view?id=h3'))
  })

  it('the todo card lists at most 8 open items, each can be checked off, and the rest are on the Todo page', async () => {
    const items: TodoItem[] = Array.from({ length: 10 }, (_unused, n) => ({ id: n + 1, text: `Item ${n + 1}`, state: n === 0 ? 'done' : 'open', by: 'owner' }))
    await show({ status: status(line()), todo: { available: true, counts: { open: 9, waiting: 0, done: 1 }, items } })
    render(<NowPage sub={undefined} />)
    const card = document.querySelector('.now-todo') as HTMLElement
    assert.equal(card.querySelector('h3')?.textContent, 'Todo list 9 open · 0 waiting on someone')
    assert.equal(card.querySelector('a.more')?.textContent, 'Open the todo list (1 done)')
    assert.equal(card.querySelectorAll('li.todo.compact').length, 8)
    assert.equal(card.querySelector('p.hint')?.textContent, '1 more: see the todo list')
    answers['/todo'] = { counts: { open: 8, waiting: 0, done: 2 }, items: items.map((i) => (i.id === 2 ? { ...i, state: 'done' } : i)) }
    fireEvent.click(screen.getByRole('button', { name: 'Mark item 2 as done' }))
    await waitFor(() => assert.equal(card.querySelector('a.more')?.textContent, 'Open the todo list (2 done)'))
    assert.deepEqual(requests.find((r) => r.path === '/todo')?.body, { change: [{ id: 2, state: 'done' }] })
  })

  it('the command box sends what is typed and empties itself', async () => {
    await show({ status: status(line()) })
    render(<NowPage sub={undefined} />)
    const input = screen.getByRole('textbox', { name: 'Give it an instruction' }) as HTMLInputElement
    fireEvent.change(input, { target: { value: '  come here ' } })
    fireEvent.submit(input.closest('form') as HTMLFormElement)
    await waitFor(() => assert.equal(input.value, ''))
    assert.deepEqual(
      requests.filter((r) => r.path === '/command'),
      [{ method: 'POST', path: '/command', body: { text: 'come here' } }],
    )
  })
})

describe('the Now page in Chinese', () => {
  beforeAll(() => useLanguage('zho'))

  it('idle', async () => {
    await show({ status: status(line()) })
    render(<NowPage sub={undefined} />)
    assert.equal(text('.now-text'), '空闲')
    assert.equal(text('.now-sub'), '还没调用过模型。')
    assert.equal(text('.now-quiet'), '没有在跑的例程；身体没有任务。')
    assert.equal(screen.getByRole('region', { name: '现在' }).id, 'page-now')
  })

  it('thinking on step 3', async () => {
    await show({ status: thinking(Date.now() - 5000) })
    render(<NowPage sub={undefined} />)
    assert.equal(text('.now-text'), '正在想第 3 步')
    assert.match(text('.now-since'), /^已经 5\.\d 秒$/)
    assert.deepEqual(
      [...document.querySelectorAll('.now-card .now-card-head > *')].slice(0, 3).map((el) => el.textContent),
      ['模型', '第 12 轮', '已经 2 / 20 步'],
    )
    assert.match(texts('.now-card .now-row').join('|'), /^起因Steve said: build a hut\|现在正在想第 3 步 5\.\d 秒$/)
  })

  it('a routine', async () => {
    await show({ status: routine(Date.now()) })
    render(<NowPage sub={undefined} />)
    assert.equal(text('.now-text'), '例程 r3 在后台跑')
    assert.deepEqual(texts('.counter'), ['312次工具调用', '150个任务', '1次出错'])
    assert.ok(screen.getByRole('button', { name: '停止例程' }))
    assert.match(text('.now-card .now-row'), /^正在等goto/)
  })

  it('a question waiting for an answer', async () => {
    await show({ status: waiting(Date.now()) })
    render(<NowPage sub={undefined} />)
    assert.equal(text('.now-text'), '干活线在等回答')
    const card = document.querySelector('.waiting-card') as HTMLElement
    assert.match(card.querySelector('.now-card-head')?.textContent ?? '', /^干活线它在问已经等了 /)
    assert.ok(screen.getByRole('button', { name: '去回答' }))
  })

  it('shows active and disabled condition watchers and hides pure time reminders', async () => {
    await show({
      status: status(line()),
      overview: {
        provider: { id: 'mock', modelId: 'deep' },
        watchers: [
          {
            id: 'w1',
            line: 'work',
            note: 'EBF done',
            mode: 'once',
            trigger: { kind: 'machine', at: { x: 10, y: 64, z: -20 }, state: 'idle' },
            intervalMs: 30_000,
            enabled: true,
            lastState: 'false',
            createdAt: Date.now() - 60_000,
          },
          {
            id: 'w2',
            line: 'talk',
            note: 'Broken chest watch',
            mode: 'edge',
            trigger: { kind: 'item_count', at: { x: 1, y: 64, z: 2 }, id: 'minecraft:iron_ingot', op: 'lt', count: 64 },
            intervalMs: 15_000,
            enabled: false,
            lastError: 'bad response',
            createdAt: Date.now() - 120_000,
          },
          {
            id: 'r1',
            line: 'talk',
            note: 'Pure timer',
            mode: 'once',
            trigger: { kind: 'time', dueAt: Date.now() + 60_000 },
            intervalMs: 30_000,
            enabled: true,
            createdAt: Date.now(),
          },
        ],
      },
    })
    render(<NowPage sub={undefined} />)
    const card = document.querySelector('.now-watchers') as HTMLElement
    assert.ok(card)
    assert.match(card.textContent ?? '', /1 个运行中/)
    assert.match(card.textContent ?? '', /1 个已停用/)
    assert.match(card.textContent ?? '', /EBF done/)
    assert.match(card.textContent ?? '', /10, 64, -20 空闲/)
    assert.match(card.textContent ?? '', /Broken chest watch/)
    assert.match(card.textContent ?? '', /上次出错：bad response/)
    assert.doesNotMatch(card.textContent ?? '', /Pure timer/)
  })
})
