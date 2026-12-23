// The squad on its leader's panel: the bar with all of the bots, showing one of the members (?bot=<id>), and the page
// about all of them. The brain is a fake that says which bot each request was about.

import assert from 'node:assert/strict'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { api } from '@/lib/api'
import { apiUrl, showBot } from '@/lib/bot'
import { panelStore, stopPolling } from '@/lib/data'
import { clearLog } from '@/lib/logstore'
import { type SquadView, refreshSquad, squadStore, stopSquad } from '@/lib/squad'
import { aboutBot, createStore } from '@/lib/store'
import { Panel } from '@/shell/panel'

const NOW = Date.now()
const SQUAD: SquadView = {
  members: [
    { id: 'a-1', name: 'Alpha', role: 'leader', running: true, seenAt: NOW, doing: { state: 'thinking' } },
    { id: 'b-2', name: 'Beta', role: 'member', running: true, seenAt: NOW, doing: { state: 'routine', detail: 'Brick run' } },
    { id: 'c-3', name: 'Gamma', role: 'member', running: true, seenAt: NOW, doing: { state: 'offline' } },
    { id: 'd-4', name: 'Delta', role: 'member', running: false, seenAt: 0, doing: { state: 'idle' } },
  ],
}

let squad: SquadView | null = SQUAD
let calls: string[] = []
let failing = ''
const realFetch = globalThis.fetch
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

function fakeBrain(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = String(input)
  calls.push(`${init?.method ?? 'GET'} ${url}`)
  const [, id, path = ''] = /^(?:\/bots\/([^/]+))?\/api([^?]*)/.exec(url) ?? []
  const name = SQUAD.members.find((m) => m.id === id)?.name ?? 'Alpha'
  if (failing && url === failing) return Promise.resolve(json({ error: { code: 'x', message: 'no' } }, 503))
  if (path === '/session') return Promise.resolve(json({ authenticated: true }))
  if (path === '/squad') return Promise.resolve(json({ squad }))
  if (path === '/status') return Promise.resolve(json({ time: Date.now(), agents: [{ agent: 'work', model: { state: 'idle' }, turn: null, pending: 0 }] }))
  if (path === '/overview') return Promise.resolve(json({ time: Date.now(), bridge: { state: 'connected' }, bot: { name, status: { online: true } } }))
  if (init?.method === 'POST') return Promise.resolve(json({ ok: true }))
  return Promise.resolve(json({}))
}

const streams: string[] = []
class FakeEventSource {
  static readonly CLOSED = 2
  readyState = 0
  constructor(url: string) {
    streams.push(url)
  }
  close(): void {}
}

const at = (address: string) => window.history.replaceState(null, '', address)
const bar = () => screen.findByRole('navigation', { name: 'The squad' })

beforeEach(() => {
  squad = SQUAD
  calls = []
  failing = ''
  streams.length = 0
  localStorage.setItem('panel.lang', 'eng')
  globalThis.fetch = fakeBrain as typeof fetch
  ;(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource
})

afterEach(() => {
  stopPolling()
  stopSquad()
  clearLog()
  showBot(null, '', 'replace')
  at('/')
  globalThis.fetch = realFetch
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('the bar with the bots', () => {
  it('has the leader first and what each does; each opens on the page shown now', async () => {
    at('/#settings/panel')
    render(<Panel />)
    const links = within(await bar()).getAllByRole('link')
    assert.deepEqual(
      links.map((a) => a.getAttribute('href')),
      ['#squad', '/?bot=b-2#settings/panel', '/?bot=c-3#settings/panel', '/?bot=d-4#settings/panel'],
    )
    assert.deepEqual(
      links.map((a) => a.getAttribute('aria-current')),
      [null, null, null, null],
    )
    // The one shown is no link: its card stands in the list, and nowhere else
    const shown = [...document.querySelectorAll('.roster .shown')]
    assert.equal(shown.length, 1)
    assert.match(shown[0]?.textContent ?? '', /Alpha.*Stop Alpha.*Leader.*Thinking now/)
    assert.equal(document.querySelectorAll('.side .pcard').length, 1)
    assert.match(links[1]?.textContent ?? '', /Beta.*Brick run$/)
    assert.match(links[2]?.textContent ?? '', /Gamma.*Not in the game/)
    assert.match(links[3]?.textContent ?? '', /Delta.*Its brain is not running/)
    await screen.findByRole('button', { name: 'Stop Alpha' })
  })

  it('a bot that leads no squad has none of it, and is asked only once', async () => {
    squad = null
    render(<Panel />)
    await screen.findByRole('navigation', { name: 'Pages' })
    await screen.findByRole('button', { name: 'Stop everything' })
    await waitFor(() => assert.equal(calls.filter((c) => c === 'GET /api/squad').length, 1))
    assert.equal(squadStore.get(), null)
    assert.equal(document.querySelector('.roster'), null)
  })
})

describe('showing a member', () => {
  it('asks everything of that member, except the login and the squad', async () => {
    at('/?bot=b-2#now')
    render(<Panel />)
    await screen.findByRole('button', { name: 'Stop Beta' })
    await waitFor(() => assert.match(document.querySelector('.roster .shown')?.textContent ?? '', /Beta/))
    const others = within(await bar()).getAllByRole('link')
    assert.equal(others[1]?.getAttribute('href'), '/#now')
    const shared = calls.filter((c) => c.startsWith('GET /api'))
    assert.deepEqual([...new Set(shared)].sort(), ['GET /api/session', 'GET /api/squad'])
    assert.ok(calls.includes('GET /bots/b-2/api/overview'))
    assert.match(streams[0] ?? '', /^\/bots\/b-2\/api\/events\?/)
    assert.equal(apiUrl('/pictures/file?id=1'), '/bots/b-2/api/pictures/file?id=1')
    assert.equal(apiUrl('/settings/password'), '/api/settings/password')
    assert.equal(apiUrl('/squad/start'), '/api/squad/start')
  })
})

describe('going from one bot to another', () => {
  it('stays on the page: the login, the squad and the catalog are not asked again, and everything else is about the new bot', async () => {
    at('/#now')
    render(<Panel />)
    await screen.findByRole('button', { name: 'Stop Alpha' })
    await waitFor(() => assert.equal(panelStore.get().overview?.bot?.name, 'Alpha'))
    calls = []
    const beta = within(await bar()).getAllByRole('link')[1] as HTMLAnchorElement
    assert.equal(fireEvent.click(beta), false, 'the click is the panel\'s: the browser does not follow the link')
    assert.equal(`${location.pathname}${location.search}${location.hash}`, '/?bot=b-2#now')
    // At once nothing of Alpha is left under Beta
    assert.equal(panelStore.get().overview, null)
    await screen.findByRole('button', { name: 'Stop Beta' })
    await waitFor(() => assert.match(document.querySelector('.roster .shown')?.textContent ?? '', /Beta/))
    assert.ok(calls.includes('GET /bots/b-2/api/overview'))
    assert.ok(!calls.includes('GET /api/session'))
    assert.ok(!calls.some((c) => /^GET \/api\/(overview|status|live|todo)/.test(c)), calls.join('\n'))
    assert.match(streams[streams.length - 1] ?? '', /^\/bots\/b-2\/api\/events\?after=0$/)

    // Back in the browser: the leader again
    window.history.back()
    await screen.findByRole('button', { name: 'Stop Alpha' })
    assert.equal(location.search, '')
    assert.match(streams[streams.length - 1] ?? '', /^\/api\/events\?after=0$/)
  })

  it('Back to a bot that has left the squad shows the leader', async () => {
    at('/#now')
    render(<Panel />)
    fireEvent.click(within(await bar()).getAllByRole('link')[1] as HTMLAnchorElement)
    await screen.findByRole('button', { name: 'Stop Beta' })
    showBot(null, '#now')
    await screen.findByRole('button', { name: 'Stop Alpha' })
    // Beta leaves while the leader is shown; the address before still names it
    squad = { members: SQUAD.members.filter((m) => m.id !== 'b-2') }
    await refreshSquad()
    window.history.back()
    await waitFor(() => assert.equal(location.search, '?bot=b-2'))
    await refreshSquad()
    assert.equal(location.search, '')
    await screen.findByRole('button', { name: 'Stop Alpha' })
  })

  it('a click meant for a new tab is left to the browser', async () => {
    at('/#now')
    render(<Panel />)
    const beta = within(await bar()).getAllByRole('link')[1] as HTMLAnchorElement
    assert.equal(fireEvent.click(beta, { ctrlKey: true }), true)
    assert.equal(location.search, '')
  })

  it('an answer about the bot shown before never arrives, and one about the squad still does', async () => {
    at('/#now')
    const answers: Record<string, (r: Response) => void> = {}
    globalThis.fetch = ((input: RequestInfo | URL) => new Promise<Response>((resolve) => void (answers[String(input)] = resolve))) as typeof fetch
    let settled = ''
    void api('GET', '/overview').then(
      () => void (settled += ' overview'),
      () => void (settled += ' overview failed'),
    )
    void api('GET', '/squad').then(() => void (settled += ' squad'))
    void api('GET', '/overview', undefined, 'c-3').then(() => void (settled += ' named'))
    showBot('b-2', '#now')
    answers['/api/overview']?.(json({ bot: { name: 'Alpha' } }))
    answers['/api/squad']?.(json({ squad: null }))
    answers['/bots/c-3/api/overview']?.(json({}))
    await waitFor(() => assert.match(settled, /squad/))
    await new Promise((r) => setTimeout(r, 20))
    assert.equal(settled.trim().split(' ').sort().join(' '), 'named squad')
  })

  it('what a module keeps about the bot besides its stores is forgotten too', async () => {
    at('/')
    const pages = createStore<string[]>([])
    const forever = createStore(1, 'shared')
    let forgotten = 0
    aboutBot(() => void forgotten++)
    pages.set(['kept'])
    forever.set(2)
    showBot('b-2', '#chat')
    assert.deepEqual([pages.get(), forever.get(), forgotten], [[], 2, 1])
    // The same bot on another page: only the page changes
    showBot('b-2', '#todo')
    assert.deepEqual([location.hash, forgotten], ['#todo', 1])
  })
})

describe('the Squad page', () => {
  const card = (name: string) => within(screen.getByRole('region', { name }))

  it('stops, brings in and orders the right bot', async () => {
    at('/#squad')
    render(<Panel />)
    await screen.findByRole('button', { name: 'Stop everyone' })
    fireEvent.click(card('Beta').getByRole('button', { name: 'Stop' }))
    await waitFor(() => assert.ok(calls.includes('POST /bots/b-2/api/work/stop')))
    fireEvent.click(card('Gamma').getByRole('button', { name: 'Bring online' }))
    await waitFor(() => assert.ok(calls.includes('POST /bots/c-3/api/bot/spawn')))
    assert.equal((card('Delta').getByRole('button', { name: 'Take offline' }) as HTMLButtonElement).disabled, true)
    const order = screen.getByLabelText('An order for Alpha') as HTMLInputElement
    fireEvent.change(order, { target: { value: 'get glass' } })
    fireEvent.submit(order.form as HTMLFormElement)
    await waitFor(() => assert.ok(calls.includes('POST /api/command')))
    await waitFor(() => assert.equal(order.value, ''))
    // From here a bot opens on "Now"
    assert.equal(
      within(await bar())
        .getAllByRole('link')[1]
        ?.getAttribute('href'),
      '/?bot=b-2#now',
    )
  })

  it('stopping everyone names those it could not stop', async () => {
    failing = '/bots/b-2/api/work/stop'
    at('/#squad')
    render(<Panel />)
    fireEvent.click(await screen.findByRole('button', { name: 'Stop everyone' }))
    await screen.findByText('Could not stop Beta; the others stopped')
    assert.ok(calls.includes('POST /api/work/stop'))
    assert.ok(!calls.some((c) => c.includes('c-3') && c.includes('stop')))
  })
})
