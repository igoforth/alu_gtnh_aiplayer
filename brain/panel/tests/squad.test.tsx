// The squad on its leader's panel: the bar with all of the bots, showing one of the members (?bot=<id>), and the page
// about all of them. The brain is a fake that says which bot each request was about.

import assert from 'node:assert/strict'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { apiUrl } from '@/lib/bot'
import { stopPolling } from '@/lib/data'
import { clearLog } from '@/lib/logstore'
import { type SquadView, squadStore, stopSquad } from '@/lib/squad'
import { Panel } from '@/shell/panel'

const NOW = Date.now()
const SQUAD: SquadView = {
  members: [
    { id: 'a-1', name: 'Alpha', role: 'leader', running: true, seenAt: NOW, doing: { state: 'thinking' } },
    { id: 'b-2', name: 'Beta', role: 'member', running: true, seenAt: NOW, doing: { state: 'routine', detail: 'Brick run' } },
    { id: 'c-3', name: 'Gamma', role: 'member', running: true, seenAt: NOW, doing: { state: 'offline' } },
    { id: 'd-4', name: 'Delta', role: 'member', running: false, seenAt: 0, doing: { state: 'idle' } },
  ],
  jobs: [
    {
      id: 3,
      codename: 'Ember Gate',
      to: 'Beta',
      text: 'Fetch 256 nether bricks',
      state: 'open',
      at: NOW - 300_000,
      last: { kind: 'question', text: 'Break the spawner?', at: NOW },
      waiting: true,
    },
  ],
  ended: [
    {
      id: 2,
      codename: 'Hollow Oak',
      to: 'Gamma',
      text: 'Fetch logs',
      state: 'failed',
      at: NOW - 900_000,
      last: { kind: 'failed', text: 'The forest is gone', at: NOW },
      waiting: false,
      endedAt: NOW - 600_000,
    },
  ],
  claims: [{ what: 'furnace 2', by: 'Beta', job: 3, at: NOW }],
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
  at('/')
  globalThis.fetch = realFetch
  localStorage.clear()
  vi.unstubAllGlobals()
})

describe('the bar with the bots', () => {
  it('has the leader first, what each does, and who has a question; each opens on the page shown now', async () => {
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
    assert.match(links[1]?.textContent ?? '', /Beta.*Has a question.*Brick run · Ember Gate/)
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

  it('shows each job with its latest word, what ended and what is in use', async () => {
    at('/#squad')
    render(<Panel />)
    const page = within((await screen.findByRole('region', { name: 'Squad' })) as HTMLElement)
    page.getByText('Waiting for Alpha to answer')
    page.getByText('Break the spawner?')
    page.getByText('5 min ago')
    page.getByText('Failed')
    page.getByText('The forest is gone')
    page.getByText('furnace 2')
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
