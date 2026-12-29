// The shell end to end in jsdom, against a fake brain: the language comes from this browser and its catalog from the
// brain, the login, the status area and the navigation in that language, every API request saying the language
// (X-Panel-Lang), and a lost session bringing the login back.

import assert from 'node:assert/strict'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { clearLog } from '@/lib/logstore'
import { stopPolling } from '@/lib/data'
import { Panel } from '@/shell/panel'
import { panelCatalog } from './catalog'
import { FakeEventSource, notFound, refusal, stubImage, submit, type } from './harness'

interface Call {
  method: string
  path: string
  lang: string | null
}

let calls: Call[] = []
let loggedIn = false
let statusAnswers401 = false

const denied = () => refusal(401, 'no', 'unauthorized')

const STATUS = {
  time: Date.now(),
  environment: { name: '测试服' },
  agents: [
    { agent: 'talk', model: { state: 'idle', provider: 'Mock', model: 'm1' }, turn: null, pending: 0 },
    {
      agent: 'work',
      model: { state: 'thinking', step: 3, since: Date.now() - 4000 },
      turn: { id: 12, steps: 3, maxSteps: 20 },
      pending: 1,
      routine: null,
      body: { online: true, task: null, queue: [] },
    },
  ],
}
const OVERVIEW = {
  time: Date.now(),
  bridge: { state: 'connected', address: '127.0.0.1:1' },
  bot: { name: 'Alu', wantOnline: true, status: { online: true, dim: 0, block: { x: 1, y: 64, z: -3 } } },
  provider: { id: 'p', modelId: 'm1', label: 'Mock', modelLabel: 'm1' },
  models: [{ providerId: 'p', modelId: 'm1', providerLabel: 'Mock', label: 'm1' }],
  usage: { today: { calls: 3, inputTokens: 5000, cacheReadTokens: 4000, outputTokens: 200 }, dailyTokenLimit: 2000 },
  feedback: { unread: 2 },
  server: { tps: 20 },
}
/** What /api/status answers, besides the time. */
let status: Record<string, unknown> = STATUS
/** What /api/overview answers. */
let overview: Record<string, unknown> = OVERVIEW

async function fakeBrain(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input)
  if (url === '/locales/panel.zho.json') return Response.json(panelCatalog('zho'))
  const headers = new Headers(init?.headers)
  const path = url.replace(/^\/api/, '').split('?')[0] ?? ''
  calls.push({ method: init?.method ?? 'GET', path, lang: headers.get('x-panel-lang') })
  if (path === '/session') return Response.json({ authenticated: loggedIn, server: '测试服' })
  if (path === '/login') {
    const { password } = JSON.parse(String(init?.body)) as { password: string }
    if (password !== 'right') return refusal(401, '口令不对', 'wrong_password')
    loggedIn = true
    return Response.json({ ok: true })
  }
  if (!loggedIn || (path === '/status' && statusAnswers401)) return denied()
  if (path === '/logout') loggedIn = false
  const answers: Record<string, unknown> = {
    '/status': { ...status, time: Date.now() },
    '/overview': overview,
    '/live': { online: true, name: 'Alu', dim: 0, block: { x: 1, y: 64, z: -3 }, health: 18, maxHealth: 20, food: 17 },
    '/todo': { available: true, counts: { open: 2, waiting: 1, done: 0 }, items: [] },
    '/logout': { ok: true },
  }
  return answers[path] ? Response.json(answers[path]) : notFound()
}

beforeEach(() => {
  calls = []
  loggedIn = false
  statusAnswers401 = false
  overview = OVERVIEW
  status = STATUS
  localStorage.setItem('panel.lang', 'zho')
  vi.stubGlobal('fetch', fakeBrain)
  vi.stubGlobal('EventSource', FakeEventSource)
})

afterEach(() => {
  stopPolling()
  clearLog()
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('the shell in Chinese', () => {
  it('logs in, shows the status area and the pages in Chinese, and says the language on every request', async () => {
    render(<Panel />)
    const password = (await screen.findByLabelText('访问口令')) as HTMLInputElement
    assert.equal(document.documentElement.lang, 'zh-CN')
    assert.ok(screen.getByRole('heading', { name: 'AI 玩家 · 面板' }))
    // The server's name from /api/session is on the login card
    assert.equal(document.getElementById('login-env')?.textContent, '测试服')
    await waitFor(() => assert.equal(document.title, '测试服 · 登录 · AI 玩家'))

    type(password, 'wrong')
    submit(password)
    await waitFor(() => assert.equal(document.getElementById('login-error')?.textContent, '口令不对'))
    assert.equal(document.getElementById('login-error')?.hidden, false)

    type(password, 'right')
    submit(password)
    await screen.findByRole('navigation', { name: '页面' })
    for (const name of ['现在', '对话', '清单', '知识', '建造', '设置']) assert.ok(screen.getByRole('button', { name: new RegExp(`^${name}`) }), name)
    // The status area (the Now page names the lines too, in its fold)
    const side = within(document.getElementById('side-status') as HTMLElement)
    await side.findByText('对话线')
    await side.findByText('干活线')
    await side.findByText('Alu')
    await waitFor(() => assert.equal(document.getElementById('nav-todo-count')?.textContent, '3'))
    assert.equal(document.getElementById('nav-feedback-count')?.textContent, '2')
    assert.equal(document.title, '测试服 · 现在 · Alu')
    // Sidebar daily usage excludes cache reads (5000 - 4000 + 200 = 1200 = 1.2k, under the 2k limit) while showing cached reads in tooltip
    const usedRow = screen.getByText('今日').parentElement
    assert.ok(usedRow?.textContent?.includes('3 次调用 · 1200 token'), usedRow?.textContent ?? '')
    assert.ok(usedRow?.textContent?.includes('/ 2000'), usedRow?.textContent ?? '')
    assert.equal(usedRow?.getAttribute('title'), '今天调了 3 次模型，新输入 1,000（另读缓存 4,000）、输出 200 token；每日上限 2,000')
    // The test server is green in the tab and on the side
    assert.equal(document.getElementById('app')?.dataset.env, 'test')

    const api = calls.filter((c) => c.path !== '')
    assert.ok(api.length >= 6)
    for (const c of api) assert.equal(c.lang, 'zho', `${c.method} ${c.path}`)
  })

  it('a request answered 401 brings the login back', async () => {
    loggedIn = true
    render(<Panel />)
    await screen.findByRole('navigation', { name: '页面' })
    statusAnswers401 = true
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1300))
    })
    await screen.findByLabelText('访问口令')
    assert.equal(document.getElementById('app'), null)
  })

  it("the player card's head is drawn from the bot's skin picture once the overview says it wears one", async () => {
    overview = { ...OVERVIEW, bot: { ...OVERVIEW.bot, skinPicture: 'a1' } }
    const asked = stubImage()
    loggedIn = true
    render(<Panel />)
    const card = await waitFor(() => {
      const found = document.querySelector('#side-status .pcard')
      assert.ok(found instanceof HTMLElement)
      return found
    })
    await waitFor(() => assert.deepEqual(asked, ['/api/bot/skin.png?v=a1']))
    assert.equal(card.querySelector('canvas.head')?.getAttribute('aria-label'), 'Alu 的头像')
  })

  it('switches pages by the address, old addresses included', async () => {
    loggedIn = true
    render(<Panel />)
    await screen.findByRole('navigation', { name: '页面' })
    act(() => {
      location.hash = '#models'
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitFor(() => assert.equal(screen.getByRole('button', { name: /^设置/ }).getAttribute('aria-current'), 'page'))
    assert.ok(document.getElementById('page-settings'))
    act(() => {
      location.hash = '#nothing-here'
      window.dispatchEvent(new HashChangeEvent('hashchange'))
    })
    await waitFor(() => assert.equal(screen.getByRole('button', { name: /^现在/ }).getAttribute('aria-current'), 'page'))
    location.hash = ''
  })
})

describe('the shell on a narrow screen', () => {
  const bar = () => document.querySelector('.status-bar') as HTMLElement
  const sheet = () => document.getElementById('side-status') as HTMLElement

  async function open(): Promise<void> {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }))
    loggedIn = true
    render(<Panel />)
    await waitFor(() => assert.ok(bar()?.textContent?.includes('Alu')))
  }

  it('one line says who, which server and what it is doing; the full status opens under it and closes again', async () => {
    await open()
    await waitFor(() => assert.match(bar().textContent ?? '', /测试服.*正在想第 3 步/))
    assert.equal(sheet().hidden, true)
    assert.equal(document.querySelectorAll('.pcard').length, 0)
    const toggle = within(bar()).getByRole('button', { name: /展开完整状态/ })
    fireEvent.click(toggle)
    assert.equal(toggle.getAttribute('aria-expanded'), 'true')
    assert.equal(sheet().hidden, false)
    within(sheet()).getByText('干活线')
    // What the side bar has at its bottom is in the sheet; stopping stays on the bar alone
    within(sheet()).getByRole('button', { name: '退出登录' })
    assert.equal(screen.getAllByRole('button', { name: /全部停下/ }).length, 1)
    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => assert.equal(sheet().hidden, true))
    fireEvent.click(toggle)
    fireEvent.pointerDown(document.getElementById('main') as HTMLElement)
    await waitFor(() => assert.equal(sheet().hidden, true))
    fireEvent.click(toggle)
    fireEvent.click(screen.getByRole('button', { name: /^对话/ }))
    await waitFor(() => assert.equal(sheet().hidden, true))
    location.hash = ''
  })

  it('a question for the owner comes before the routine that is running', async () => {
    const work = { ...STATUS.agents[1], routine: { id: 'r1', name: '造焦炉', startedAt: Date.now() - 5000, calls: 1, errors: 0 } }
    status = { ...STATUS, agents: [STATUS.agents[0], work] }
    await open()
    await waitFor(() => assert.match(bar().textContent ?? '', /造焦炉/))
    status = { ...STATUS, agents: [STATUS.agents[0], { ...work, waitingAnswer: { text: '要几个？', since: Date.now() } }] }
    await waitFor(() => assert.match(bar().textContent ?? '', /在等回答/), { timeout: 3000 })
  })

  it('makes room for the on-screen keyboard, and takes the room back', async () => {
    const view = Object.assign(new EventTarget(), { height: 700, scale: 1 })
    vi.stubGlobal('visualViewport', view)
    vi.stubGlobal('scrollTo', () => {})
    const root = document.documentElement
    Object.defineProperty(root, 'clientHeight', { configurable: true, value: 700 })
    try {
      await open()
      const resize = (height: number, scale = 1) => {
        Object.assign(view, { height, scale })
        view.dispatchEvent(new Event('resize'))
      }
      resize(640)
      assert.equal(root.hasAttribute('data-keyboard'), false)
      resize(400)
      assert.equal(root.hasAttribute('data-keyboard'), true)
      assert.equal(root.style.getPropertyValue('--visible-height'), '400px')
      resize(350, 2)
      assert.equal(root.hasAttribute('data-keyboard'), false)
      resize(400)
      resize(700)
      assert.equal(root.style.getPropertyValue('--visible-height'), '')
    } finally {
      Reflect.deleteProperty(root, 'clientHeight')
    }
  })
})
