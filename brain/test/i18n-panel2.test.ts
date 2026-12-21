// The panel's todo list, items, base methods, guide and 3D viewer in English, and the same views still in Chinese.
// The panel's scripts run in a browser; here they load under Node with the few browser pieces they touch stood in:
// a small DOM (elements, text, attributes), localStorage holding the language, and fetch serving the language's
// catalog and the API answers each test gives. The panel language is the fallback language, so
// setFallbackLanguage('eng') switches these views to English.

import assert from 'node:assert/strict'
import { afterEach, beforeEach, describe, it, vi } from 'vitest'
import { defaultLanguage, panelCatalog, setFallbackLanguage } from '../src/i18n/index.ts'

// i18n.js imports the i18next build the panel server serves; give each load its own instance of the package
vi.mock('/vendor/i18next.js', async () => ({ default: (await import('i18next')).default.createInstance() }))

class FakeNode {
  parent: FakeElement | null = null
  get textContent(): string {
    return ''
  }
}

class FakeText extends FakeNode {
  data: string
  constructor(data: string) {
    super()
    this.data = data
  }
  override get textContent(): string {
    return this.data
  }
}

class FakeElement extends FakeNode {
  childNodes: FakeNode[] = []
  attributes = new Map<string, string>()
  style: Record<string, string> = {}
  className = ''
  classList = { add: (...names: string[]) => (this.className = [this.className, ...names].filter(Boolean).join(' ')), remove: () => {} }
  tagName: string
  constructor(tagName: string) {
    super()
    this.tagName = tagName
  }
  override get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('')
  }
  override set textContent(text: string) {
    this.childNodes = [new FakeText(String(text))]
  }
  get firstChild(): FakeNode | undefined {
    return this.childNodes[0]
  }
  get children(): FakeElement[] {
    return this.childNodes.filter((c): c is FakeElement => c instanceof FakeElement)
  }
  get childElementCount(): number {
    return this.children.length
  }
  get isConnected(): boolean {
    return true
  }
  append(...nodes: (FakeNode | string)[]): void {
    for (const n of nodes) {
      const node = typeof n === 'string' ? new FakeText(n) : n
      node.parent = this
      this.childNodes.push(node)
    }
  }
  replaceChildren(...nodes: (FakeNode | string)[]): void {
    this.childNodes = []
    this.append(...nodes)
  }
  setAttribute(name: string, value: string): void {
    this.attributes.set(name, String(value))
  }
  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null
  }
  addEventListener(): void {}
  getContext(): null {
    return null
  }
  getBoundingClientRect() {
    return { top: 0, left: 0, right: 0, bottom: 0 }
  }
  querySelector(): null {
    return null
  }
  querySelectorAll(): FakeElement[] {
    return []
  }
  contains(): boolean {
    return false
  }
  /** Every element under this one, this one first. */
  all(): FakeElement[] {
    return [this, ...this.children.flatMap((c) => c.all())]
  }
}

/** The API answers a test gives: path (without /api) → JSON. Requests are recorded. */
let answers: Record<string, unknown> = {}
const requests: string[] = []

const g = globalThis as Record<string, unknown>
const saved = {
  document: Object.getOwnPropertyDescriptor(globalThis, 'document'),
  localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage'),
  Node: Object.getOwnPropertyDescriptor(globalThis, 'Node'),
  fetch: g.fetch,
}

beforeEach(() => {
  const lang = () => defaultLanguage()
  const body = new FakeElement('body')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    writable: true,
    value: { documentElement: {}, body, activeElement: null, hidden: false, addEventListener() {}, createElement: (tag: string) => new FakeElement(tag), createTextNode: (text: string) => new FakeText(text) },
  })
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: () => lang(), setItem: () => {} } })
  Object.defineProperty(globalThis, 'Node', { configurable: true, writable: true, value: FakeNode })
  g.fetch = async (input: string) => {
    if (input === `/locales/panel.${lang()}.json`) return new Response(JSON.stringify(panelCatalog(lang())))
    requests.push(input)
    const path = input.replace(/^\/api/, '')
    const answer = answers[path] ?? answers[path.split('?')[0]!]
    return answer === undefined ? new Response(JSON.stringify({ error: { code: 'not_found', message: 'no' } }), { status: 404 }) : new Response(JSON.stringify(answer))
  }
  answers = {}
  requests.length = 0
  // Each test loads the panel's modules afresh, in the language it set
  vi.resetModules()
})

afterEach(() => {
  setFallbackLanguage('zho')
  for (const key of ['document', 'localStorage', 'Node'] as const) {
    const descriptor = saved[key]
    if (descriptor) Object.defineProperty(globalThis, key, descriptor)
    else delete g[key]
  }
  g.fetch = saved.fetch
})

const panel = async <T>(name: string): Promise<T> => (await import(new URL(`../src/panel/public/${name}`, import.meta.url).href)) as T
const viewer = async (): Promise<Viewer> => (await import(new URL('../src/render/viewer3d.js', import.meta.url).href)) as Viewer

interface Todo {
  todoRow(item: Record<string, unknown>, opts?: { compact?: boolean }): FakeElement
}
interface Items {
  slotEl(slot: Record<string, unknown>, looks: unknown, onPick?: unknown): FakeElement
  slotDetail(slot: Record<string, unknown>): FakeElement
  screenTitle(name: string | undefined): string
}
interface Viewer {
  createViewer(root: FakeElement, scene: unknown, translate?: unknown): unknown
}
interface I18n {
  _: (key: string, vars?: Record<string, unknown>) => string
}

const steelPlate = { id: 'gregtech:gt.metaitem.01', meta: 11305, name: '钢板', en: 'Steel Plate', count: 64, durability: 0.5, look: { color: [120, 120, 130], known: true } }
const waitingTodo = { id: 3, text: '做 64 块钢板', state: 'waiting', waitingFor: 'Steve', note: '给高炉用', by: 'work', at: Date.now() }
const methods = {
  available: true,
  entries: [
    { key: 'same:a', kind: 'same', use: '有序合成', over: '组装机', noTools: true, by: 'owner', at: Date.now(), why: '' },
    { key: 'part:plate:Steel', kind: 'part', prefix: 'plate', material: 'Steel', way: '卷板机', from: 'ingot', by: 'self', at: Date.now() },
  ],
}
const guide = {
  '/guide': { available: true, pages: 1, books: [{ book: 'gregtech', title: 'GregTech', pages: 1, englishOnly: 0 }] },
  '/guide?book=gregtech': { available: true, pages: 1, books: [], book: 'gregtech', list: [{ path: 'gregtech:intro', book: 'gregtech', title: '入门', lang: 'zh_cn', english: true }] },
}
const guidePage = (english: boolean) => ({ path: 'gregtech:intro', book: 'gregtech', title: english ? 'Introduction' : '入门', lang: english ? 'en_us' : 'zh_cn', english: true, items: [], children: [], sections: [], text: english ? 'Welcome.' : '欢迎。' })

describe('the panel in English (todo list, items, base methods, guide, 3D viewer)', () => {
  beforeEach(() => setFallbackLanguage('eng'))

  it('a todo item reads in English: its state, what it waits on, who wrote it, and its buttons', async () => {
    const { todoRow } = await panel<Todo>('todo.js')
    const row = todoRow(waitingTodo)
    const text = row.textContent
    assert.match(text, /#3做 64 块钢板Waiting on someone/)
    assert.match(text, /Waiting on: Steve/)
    assert.match(text, /Note: 给高炉用/)
    assert.match(text, /Work line wrote it today at \d\d:\d\d/)
    const buttons = row.all().filter((e) => e.tagName === 'button').map((b) => b.textContent)
    assert.deepEqual(buttons, ['✓', 'Change', 'Stop waiting', 'Remove…'])
  })

  it('an item shows the English name the body gave, the local name under it, and counts in English', async () => {
    const items = await panel<Items>('items.js')
    assert.equal(items.slotEl({ item: steelPlate, held: true }, null).getAttribute('aria-label'), 'Steel Plate, 64 items, held')
    assert.equal(items.slotEl({ item: { ...steelPlate, count: 1 } }, null).getAttribute('aria-label'), 'Steel Plate, 1 item')
    assert.match(items.slotDetail({ item: steelPlate }).textContent, /^Steel Plate ×64 · Durability 50% left/)
    // Without an English name the local one is all there is
    assert.match(items.slotDetail({ item: { ...steelPlate, en: undefined } }).textContent, /^钢板 ×64/)
    assert.equal(items.screenTitle('ContainerChisel'), 'Chisel (ContainerChisel)')
    assert.equal(items.screenTitle(undefined), '(no name)')
  })

  it('base methods put the recipe pages (game data) inside English sentences', async () => {
    answers['/methods'] = methods
    const { showMethods } = await panel<{ showMethods(pane: FakeElement): Promise<void> }>('knowledge-methods.js')
    const pane = new FakeElement('div')
    await showMethods(pane)
    const text = pane.textContent
    assert.match(text, /With the same materials, use 有序合成, not 组装机Only when 有序合成 needs no tools/)
    assert.match(text, /Plate plate, only for Steel ← 卷板机, from Ingot ingot/)
    assert.match(text, /Set by you/)
    assert.match(text, /Set by itself/)
    // The recipe pages stay their own elements inside the sentence
    const ways = pane.all().filter((e) => e.className.startsWith('m-way'))
    assert.deepEqual(ways.map((e) => e.textContent), ['卷板机', '有序合成', '组装机'])
  })

  it('the guide asks for the English version of a page first, and offers the Chinese one', async () => {
    Object.assign(answers, guide, { '/guide/page?path=gregtech%3Aintro&english=1': guidePage(true) })
    const { showGuide } = await panel<{ showGuide(pane: FakeElement, arg?: string): Promise<void> }>('knowledge-guide.js')
    const pane = new FakeElement('div')
    await showGuide(pane, 'gregtech:intro')
    assert.ok(requests.includes('/api/guide/page?path=gregtech%3Aintro&english=1'))
    const text = pane.textContent
    assert.match(text, /The in-game guide bundled with the modpack .*: 1 book, 1 page\./)
    assert.match(text, /IntroductionEnglish originalRead in Chinese/)
    assert.match(text, /Welcome\./)
  })

  it('the 3D viewer speaks the translator it is given, and English without one', async () => {
    const { createViewer } = await viewer()
    const { _ } = await panel<I18n>('i18n.js')
    const root = new FakeElement('div')
    assert.equal(createViewer(root, { size: { x: 1, y: 1, z: 1 } }, _), null)
    assert.equal(root.textContent, "This browser cannot run WebGL, so the 3D preview is unavailable; see the brain's pictures below.")
    createViewer(root, { size: { x: 1, y: 1, z: 1 } })
    assert.equal(root.textContent, "This browser cannot run WebGL, so the 3D preview is unavailable; see the brain's pictures below.")
  })
})

describe('the same views in Chinese read as before', () => {
  it('a todo item', async () => {
    const { todoRow } = await panel<Todo>('todo.js')
    const row = todoRow(waitingTodo)
    assert.match(row.textContent, /#3做 64 块钢板在等人在等：Steve备注：给高炉用干活线 今天 \d\d:\d\d 写的/)
    assert.deepEqual(row.all().filter((e) => e.tagName === 'button').map((b) => b.textContent), ['✓', '改', '不等了', '删'])
  })

  it('an item keeps its Chinese name first', async () => {
    const items = await panel<Items>('items.js')
    assert.equal(items.slotEl({ item: steelPlate, held: true }, null).getAttribute('aria-label'), '钢板，64 个，拿在手里')
    assert.match(items.slotDetail({ item: steelPlate }).textContent, /^钢板 ×64 · 耐久剩 50%/)
    assert.equal(items.screenTitle('ContainerChisel'), '凿子（ContainerChisel）')
  })

  it('base methods', async () => {
    answers['/methods'] = methods
    const { showMethods } = await panel<{ showMethods(pane: FakeElement): Promise<void> }>('knowledge-methods.js')
    const pane = new FakeElement('div')
    await showMethods(pane)
    assert.match(pane.textContent, /用料一样时用 有序合成，不用 组装机只在有序合成不用工具时/)
    assert.match(pane.textContent, /板 plate，只管 Steel ← 卷板机，从锭 ingot 来/)
  })

  it('the guide opens the Chinese version and offers the English original', async () => {
    Object.assign(answers, guide, { '/guide/page?path=gregtech%3Aintro': guidePage(false) })
    const { showGuide } = await panel<{ showGuide(pane: FakeElement, arg?: string): Promise<void> }>('knowledge-guide.js')
    const pane = new FakeElement('div')
    await showGuide(pane, 'gregtech:intro')
    assert.ok(requests.includes('/api/guide/page?path=gregtech%3Aintro'))
    assert.match(pane.textContent, /：1 本书、1 页。/)
    assert.match(pane.textContent, /入门看英文原文/)
  })

  it('the 3D viewer given the panel translator', async () => {
    const { createViewer } = await viewer()
    const { _ } = await panel<I18n>('i18n.js')
    const root = new FakeElement('div')
    createViewer(root, { size: { x: 1, y: 1, z: 1 } }, _)
    assert.equal(root.textContent, '这个浏览器开不了 WebGL，三维预览用不了；看下面大脑画的图。')
  })
})
