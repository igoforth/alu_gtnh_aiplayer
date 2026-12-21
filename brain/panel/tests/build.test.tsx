// The Build page's main states, with the brain's answers stood in for fetch: the drafts list empty and with a draft
// (and its viewer), schematics that are large, too wide or unreadable, the game not connected, and images.

import assert from 'node:assert/strict'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, beforeAll, beforeEach, describe, it, vi } from 'vitest'
import { BuildPage } from '@/views/build/page'
import { useLanguage } from './catalog'

/** An answer with a status other than 200. */
class Status {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {}
}

/** The answers a test gives: "METHOD /path" or "/path" (without /api, query left off) → JSON. */
let answers: Record<string, unknown> = {}
let requests: { method: string; path: string; body: unknown }[] = []

async function answer(input: string, init?: RequestInit): Promise<Response> {
  const method = init?.method ?? 'GET'
  const path = input.replace(/^\/api/, '')
  requests.push({ method, path, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
  const bare = path.split('?')[0] ?? path
  const given = answers[`${method} ${path}`] ?? answers[`${method} ${bare}`] ?? (method === 'GET' ? (answers[path] ?? answers[bare]) : undefined)
  if (given === undefined) return new Response(JSON.stringify({ error: { code: 'not_found', message: 'no' } }), { status: 404 })
  if (given instanceof Status) return new Response(JSON.stringify(given.body), { status: given.status })
  return new Response(JSON.stringify(given))
}

const notConnected = new Status(503, { error: { code: 'disconnected', message: 'The game side did not do it: not connected (disconnected)' } })

const savedAt = new Date(2026, 11, 20, 9, 5, 7).getTime()
const hut = { name: '小木屋', size: { x: 9, y: 7, z: 7 }, blocks: 292, kinds: 5, savedAt }
const hutView = {
  name: '小木屋',
  size: hut.size,
  savedAt,
  blocks: 292,
  kinds: [
    { key: 'minecraft:planks', name: '橡木木板', count: 96, color: [160, 130, 80], colorKnown: true },
    { key: 'minecraft:cobblestone', name: '圆石', count: 63, color: [120, 120, 120], colorKnown: true },
    { key: 'mod:odd', name: null, count: 2, color: [10, 200, 30], colorKnown: false },
  ],
  runs: [],
  program: "const b = blueprint(9, 7, 7)\nb.save('小木屋')",
}
const scene = { size: hut.size, origin: { x: 0, y: 0, z: 0 }, kinds: [null], runs: [0, 441] }

beforeAll(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
  vi.stubGlobal('fetch', vi.fn(answer))
  vi.stubGlobal('confirm', () => true)
})
afterAll(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})
beforeEach(() => {
  answers = {}
  requests = []
})

const section = () => document.getElementById('page-build')!
const pane = (id: string) => section().querySelector<HTMLElement>(`[data-tab="${id}"]`)!

describe('the Build page in English', () => {
  beforeAll(() => useLanguage('eng'))

  it('shows its four sub-tabs, the chosen one selected, and an empty drafts list', async () => {
    answers['/drafts'] = { drafts: [], max: 40 }
    render(<BuildPage sub="drafts" />)
    assert.equal(section().querySelector('h1.page-title')?.textContent, 'Build')
    const tabs = [...section().querySelectorAll('.subtabs button')]
    assert.deepEqual(
      tabs.map((b) => [b.textContent, b.getAttribute('aria-selected')]),
      [
        ['Drafts', 'true'],
        ['Schematics', 'false'],
        ['Images', 'false'],
        ['Multiblock structures', 'false'],
      ],
    )
    // Before the answer: a line saying it is loading; the other sub-tabs are hidden and empty
    assert.equal(pane('drafts').querySelector('p.muted.loading')?.textContent, 'Loading…')
    assert.ok(pane('blueprints').hidden && pane('blueprints').childElementCount === 0)
    await screen.findByText('No drafts yet')
    const card = pane('drafts').querySelector('.card')!
    assert.equal(card.querySelector('h2')?.textContent, 'Drafts (0)')
    assert.match(card.textContent ?? '', /You can ask it to "design a cute little hut", or upload an image for it to make pixel art from\./)
    assert.match(card.textContent ?? '', /Up to 40 are kept\. A draft stays after it is published/)
    assert.ok(pane('drafts').querySelector('#draft-viewer'))
  })

  it('a draft row opens the viewer: 3D first, then the sketches the brain draws', async () => {
    answers['/drafts'] = { drafts: [hut], max: 40 }
    answers['/drafts/view'] = hutView
    answers['/drafts/model'] = scene
    render(<BuildPage sub="drafts" />)
    const row = (await screen.findByText('小木屋')).closest('li')!
    assert.equal(row.className, 'with-thumb')
    assert.match(row.textContent ?? '', /9×7×7, 292 blocks, (\d\d:\d\d:\d\d|Dec 20 09:05:07)/)
    assert.deepEqual(
      [...row.querySelectorAll('button')].map((b) => b.textContent),
      ['View', 'Publish to game', 'Delete'],
    )
    assert.equal(
      row.querySelector('img.draft-thumb')?.getAttribute('src'),
      `/api/drafts/picture?name=${encodeURIComponent('小木屋')}&t=${savedAt}&plain=1&size=96`,
    )

    fireEvent.click(within(row).getByText('View'))
    const card = (await screen.findByText('Draft: 小木屋')).closest('.card') as HTMLElement
    assert.ok(card.parentElement?.id === 'draft-viewer')
    assert.equal(row.className, 'with-thumb current')
    assert.match(card.textContent ?? '', /9 east–west × 7 high × 7 north–south, 292 blocks, 3 kinds\. Saved /)
    assert.equal(card.querySelector('h4')?.textContent, 'Materials needed')
    // Most first; a block not in the color table says so
    assert.deepEqual(
      [...card.querySelectorAll('.items > .item')].map((i) => i.textContent),
      [' 橡木木板 × 96', ' 圆石 × 63', ' mod:odd × 2'],
    )
    assert.match(card.textContent ?? '', /1 kind of block is not in the color table/)
    assert.equal(card.querySelector('details.fold pre.code')?.textContent, hutView.program)
    // The 3D preview: jsdom cannot run WebGL, which the viewer says in the page's language
    await within(card).findByText("This browser cannot run WebGL, so the 3D preview is unavailable; see the brain's pictures below.")
    const picture = card.querySelector('img.draft-picture') as HTMLImageElement
    assert.ok(picture.hidden)
    assert.equal(picture.getAttribute('src'), null)

    // Isometric, then turned to the next corner
    fireEvent.change(within(card).getByLabelText('How to view'), { target: { value: 'iso' } })
    assert.ok(!picture.hidden)
    assert.match(picture.getAttribute('src') ?? '', /^\/api\/drafts\/picture\?name=.*&t=\d+&view=iso&from=southeast$/)
    assert.match(card.textContent ?? '', /From the southeast corner/)
    fireEvent.click(within(card).getByText('Rotate'))
    assert.match(picture.getAttribute('src') ?? '', /view=iso&from=southwest$/)
    assert.match(card.textContent ?? '', /This is a sketch drawn by block color/)
    // Layer by layer: the label follows the slider, the picture follows when it is let go
    fireEvent.change(within(card).getByLabelText('How to view'), { target: { value: 'layer' } })
    assert.match(picture.getAttribute('src') ?? '', /view=layer&layer=0$/)
    const slider = within(card).getByLabelText('Which layer to view') as HTMLInputElement
    fireEvent.input(slider, { target: { value: '3' } })
    assert.match(card.textContent ?? '', /Layer 4 of 7 \(counting from the bottom\)\./)
    assert.match(picture.getAttribute('src') ?? '', /layer=0$/)
    act(() => {
      slider.dispatchEvent(new Event('change'))
    })
    assert.match(picture.getAttribute('src') ?? '', /layer=3$/)

    fireEvent.click(within(card).getByText('Close'))
    assert.equal(pane('drafts').querySelector('#draft-viewer')?.childElementCount, 0)
    assert.equal(row.className, 'with-thumb')
  })

  it('deleting a draft shows the list the brain answers with and closes its viewer', async () => {
    answers['/drafts'] = { drafts: [hut], max: 40 }
    answers['/drafts/view'] = hutView
    answers['/drafts/model'] = scene
    answers['DELETE /drafts'] = { removed: true, drafts: [], max: 40 }
    render(<BuildPage sub="drafts" />)
    const row = (await screen.findByText('小木屋')).closest('li')!
    fireEvent.click(within(row).getByText('View'))
    await screen.findByText('Draft: 小木屋')
    fireEvent.click(within(row).getByText('Delete'))
    await screen.findByText('No drafts yet')
    assert.deepEqual(requests.at(-1), { method: 'DELETE', path: '/drafts', body: { name: '小木屋' } })
    assert.equal(screen.queryByText('Draft: 小木屋'), null)
  })

  it('schematics: thumbnails only for ones read in one go; large, too wide and unreadable ones say so', async () => {
    answers['/blueprints'] = {
      blueprints: [
        { name: 'big-tower', size: { x: 70, y: 60, z: 70 }, blocks: 21184 },
        { name: 'broken', error: 'not a .schematic file' },
        { name: 'hut', size: { x: 5, y: 5, z: 5 }, blocks: 99 },
        { name: 'long-wall', size: { x: 300, y: 4, z: 20 }, blocks: 6900 },
      ],
      folder: 'config/aiplayer/schematics',
      maxBytes: 2 * 1024 * 1024,
    }
    render(<BuildPage sub="blueprints" />)
    await screen.findByText('Schematics on the server (4)')
    const rows = [...pane('blueprints').querySelectorAll('ul.plain > li')] as HTMLElement[]
    const [big, broken, small, wide] = rows as [HTMLElement, HTMLElement, HTMLElement, HTMLElement]
    assert.match(big.textContent ?? '', /Large schematic, read only when you click "View"70×60×70, 21,184 blocks/)
    assert.equal(big.querySelector('.hint')?.getAttribute('title'), '294,000 cells; the game reads at most 262,144 at a time')
    assert.match(broken.textContent ?? '', /Cannot be read: not a \.schematic fileUnreadableDelete/)
    assert.match(wide.textContent ?? '', /Wider than 256 cells; click "View" to see it part by part300×4×20, 6,900 blocks/)
    assert.deepEqual(
      rows.map((r) => r.querySelector('img.draft-thumb')?.getAttribute('src') ?? null),
      [null, null, '/api/blueprints/picture?name=hut&plain=1&size=96&t=5%C3%975%C3%975-99', null],
    )
    assert.deepEqual(
      [...small.querySelectorAll('button')].map((b) => b.textContent),
      ['View', 'View materials', 'Delete'],
    )
    assert.match(pane('blueprints').textContent ?? '', /The files are in config\/aiplayer\/schematics on the game server/)
    assert.equal(pane('blueprints').querySelector('form.card h2')?.textContent, 'Upload a schematic')
  })

  it('schematics without the game: the list says why, and so does a View that cannot read', async () => {
    answers['/blueprints'] = notConnected
    const { unmount } = render(<BuildPage sub="blueprints" />)
    await screen.findByText('Could not get the list of schematics: The game side did not do it: not connected (disconnected)')
    assert.match(
      pane('blueprints').textContent ?? '',
      /Schematics are stored on the game server, so viewing and uploading them needs a game connection\. Drafts and images are on the brain side and do not\./,
    )
    unmount()

    answers['/blueprints'] = { blueprints: [{ name: 'hut', size: { x: 5, y: 5, z: 5 }, blocks: 99 }], folder: '', maxBytes: 2097152 }
    answers['/blueprints/view'] = notConnected
    render(<BuildPage sub="blueprints" />)
    const row = (await screen.findByText('hut')).closest('li')!
    fireEvent.click(within(row).getByText('View'))
    const box = pane('blueprints').querySelector('#bp-viewer') as HTMLElement
    await within(box).findByText(
      'Not connected to the game; schematics are stored on the game server, so it cannot be read now. (The game side did not do it: not connected (disconnected))',
    )
    assert.equal(box.querySelector('h2')?.textContent, 'Schematic: hut')
    assert.equal(box.querySelector('.empty.bad button')?.textContent, 'Retry')
  })

  it('images: the list, and deleting one', async () => {
    const image = { name: 'cat', width: 64, height: 48, bytes: 3000, uploadedAt: savedAt }
    answers['/images'] = { images: [image], max: 30, maxSide: 256 }
    answers['DELETE /images'] = { removed: true, images: [], max: 30, maxSide: 256 }
    render(<BuildPage sub="images" />)
    const row = (await screen.findByText('cat')).closest('li')!
    assert.equal(row.querySelector('img.thumb')?.getAttribute('src'), `/api/images/file?name=cat&t=${savedAt}`)
    assert.match(row.textContent ?? '', /64×48 pixels, 3 KiB, /)
    assert.match(pane('images').textContent ?? '', /Up to 30 are kept, in the brain's data directory\./)
    assert.match(pane('images').textContent ?? '', /at most 256 pixels on the longest side/)
    fireEvent.click(within(row).getByText('Delete'))
    await screen.findByText('No images yet')
    assert.deepEqual(requests.at(-1), { method: 'DELETE', path: '/images', body: { name: 'cat' } })
  })

  it('multiblock structures without packdata say the brain does not have the data', async () => {
    answers['/structures'] = { available: false, total: 0, machines: [] }
    render(<BuildPage sub="structures" />)
    await screen.findByText('The brain does not have this data (packdata/structures.jsonl).')
    assert.equal(pane('structures').querySelector('.card h2')?.textContent, 'Multiblock structures')
    assert.equal(pane('structures').querySelector('input[type="search"]'), null)
  })

  it('switching sub-tabs shows the other one and loads it, keeping the first mounted', async () => {
    answers['/drafts'] = { drafts: [], max: 40 }
    answers['/images'] = { images: [], max: 30, maxSide: 256 }
    const { rerender } = render(<BuildPage sub="drafts" />)
    await screen.findByText('No drafts yet')
    rerender(<BuildPage sub="images" />)
    await screen.findByText('No images yet')
    assert.ok(pane('drafts').hidden && !pane('images').hidden)
    assert.ok(pane('drafts').querySelector('.card'))
    await waitFor(() => assert.ok(requests.some((r) => r.path === '/images')))
  })
})

describe('the Build page in Chinese', () => {
  beforeAll(() => useLanguage('zho'))

  it('reads as before', async () => {
    answers['/drafts'] = { drafts: [], max: 40 }
    answers['/blueprints'] = notConnected
    const { rerender } = render(<BuildPage sub="drafts" />)
    await screen.findByText('还没有草稿')
    assert.equal(pane('drafts').querySelector('h2')?.textContent, '草稿（0）')
    rerender(<BuildPage sub="blueprints" />)
    await screen.findByText('拿不到图纸列表：The game side did not do it: not connected (disconnected)')
    assert.match(pane('blueprints').textContent ?? '', /图纸存在游戏服务器上，要先连上游戏才能看和上传。/)
  })
})
