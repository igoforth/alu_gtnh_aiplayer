// The item views: a slot and the picked slot's line in English and in Chinese (the item cases of i18n-panel2), the hover
// tooltip with both names, the tooltip text in its views, and moving between slots with the arrow keys.

import assert from 'node:assert/strict'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, beforeEach, describe, it, vi } from 'vitest'
import { InventoryPanel, type ItemView, ItemTip, ScreenPanel, Slot, SlotDetail, type SlotView, screenTitle } from '@/components/items'
import { useLanguage } from './catalog'

const steelPlate: ItemView = {
  id: 'gregtech:gt.metaitem.01',
  meta: 11305,
  name: '钢板',
  en: 'Steel Plate',
  count: 64,
  durability: 0.5,
  look: { color: [120, 120, 130], known: true },
}

/** What /api/items/tooltips answers, and the requests made. */
let tooltips: Record<string, unknown> = {}
let requests: string[] = []

beforeEach(() => {
  requests = []
  tooltips = {}
  vi.stubGlobal('fetch', async (url: string) => {
    requests.push(url)
    if (url.startsWith('/api/items/tooltips')) return Response.json({ available: true, tooltips })
    return Response.json({})
  })
})
afterEach(() => vi.unstubAllGlobals())

const slotLabel = (slot: SlotView): string =>
  render(<Slot slot={slot} looks={null} />)
    .container.querySelector('button')
    ?.getAttribute('aria-label') ?? ''
const detailText = (slot: SlotView): string => render(<SlotDetail slot={slot} />).container.textContent ?? ''

describe('items in English', () => {
  beforeAll(() => useLanguage('eng'))

  it('an item shows the English name the body gave, the local name under it, and counts in English', () => {
    assert.equal(slotLabel({ item: steelPlate, held: true }), 'Steel Plate, 64 items, held')
    assert.equal(slotLabel({ item: { ...steelPlate, count: 1 } }), 'Steel Plate, 1 item')
    assert.match(detailText({ item: steelPlate }), /^Steel Plate ×64 · Durability 50% left/)
    // Without an English name the local one is all there is
    assert.match(detailText({ item: { ...steelPlate, en: undefined } }), /^钢板 ×64/)
    assert.equal(screenTitle('ContainerChisel'), 'Chisel (ContainerChisel)')
    assert.equal(screenTitle(undefined), '(no name)')
  })

  it('a fluid slot shows the icon of its fluid, and only the name when there is none', () => {
    const fluid = (key: string, look?: { icon: number }) => ({
      key,
      name: 'tank',
      kind: 'fluid',
      fluid: { id: key, name: key, amount: 5, capacity: 10, ...(look ? { look } : {}) },
    })
    const { container } = render(
      <ScreenPanel
        screen={{ name: 'Machine', slots: [], controls: [fluid('water', { icon: 5 }), fluid('lava')] }}
        looks={{ icons: { columns: 2, rows: 2, sheets: ['/a.png', '/b.png'] } }}
      />,
    )
    const rows = [...container.querySelectorAll('.ctl.fluid')]
    assert.deepEqual(
      rows.map((row) => row.querySelector('.ctl-fluid')?.textContent),
      ['water', 'lava'],
    )
    // Icon 5 of 4 to a sheet: the second sheet's second cell
    const style = rows[0]?.querySelector<HTMLElement>('.icon')?.style
    assert.match(style?.backgroundImage ?? '', /\/b\.png/)
    assert.equal(style?.backgroundPosition, '-16px 0px')
    assert.equal(rows[1]?.querySelector('.icon'), null)
  })

  it('hovering a slot shows the tooltip: the English name, the local one under it, the id and the facts', () => {
    const { container } = render(
      <>
        <Slot slot={{ slot: 0, item: steelPlate, held: true }} looks={null} />
        <ItemTip />
      </>,
    )
    const tip = document.querySelector('.mc-tip')
    assert.equal(tip?.hasAttribute('hidden'), true)
    fireEvent.mouseEnter(container.querySelector('.slot') as Element, { clientX: 40, clientY: 200 })
    assert.equal(tip?.hasAttribute('hidden'), false)
    assert.deepEqual(
      [...(tip?.children ?? [])].map((line) => line.textContent),
      ['Steel Plate', '钢板', 'gregtech:gt.metaitem.01 / 11305', '64 items · Durability 50% left · Held'],
    )
    fireEvent.mouseLeave(container.querySelector('.slot') as Element)
    assert.equal(tip?.hasAttribute('hidden'), true)
  })

  it('a picked slot asks for its tooltip text once, and shows each key view apart', async () => {
    const item: ItemView = { id: 'gregtech:gt.blockmachines', meta: 31080, name: '离心机', en: 'Centrifuge', count: 1, look: { color: [90, 90, 90] } }
    tooltips = { 'gregtech:gt.blockmachines/31080': { tip: ['Machine type: Centrifuge', '', '---', 'Voltage IN: 32'], shift: ['Hold to see more'] } }
    render(<SlotDetail slot={{ item }} />)
    assert.match(document.body.textContent ?? '', /Loading its tooltip…/)
    await waitFor(() => assert.ok(screen.queryByRole('tabpanel')))
    assert.deepEqual(
      screen.getAllByRole('tab').map((tab) => [tab.textContent, tab.getAttribute('aria-selected')]),
      [
        ['No key', 'true'],
        ['Holding Shift', 'false'],
      ],
    )
    const panel = screen.getByRole('tabpanel')
    assert.equal(panel.getAttribute('aria-label'), 'Tooltip: No key')
    assert.deepEqual(
      [...panel.children].map((line) => [line.tagName, line.className, line.textContent]),
      [
        ['DIV', 'mc-tt-name', 'Centrifuge'],
        ['DIV', 'mc-tt-line', 'Machine type: Centrifuge'],
        ['DIV', 'mc-tt-gap', ''],
        ['HR', '', ''],
        ['DIV', 'mc-tt-line', 'Voltage IN: 32'],
      ],
    )
    fireEvent.click(screen.getByRole('tab', { name: 'Holding Shift' }))
    assert.match(screen.getByRole('tabpanel').textContent ?? '', /^CentrifugeHold to see more$/)
    assert.deepEqual(requests, ['/api/items/tooltips?q=gregtech%3Agt.blockmachines%2F31080'])
  })

  it('a grid of slots is one Tab stop, and the arrow keys move between its slots', async () => {
    const inventory = [9, 10, 19].map((slot) => ({ slot, item: { ...steelPlate, count: slot } }))
    render(<InventoryPanel live={{ inventory, heldSlot: 0, freeSlots: 33, armor: [null, null, null, null] }} />)
    const backpack = screen.getByRole('group', { name: 'Backpack (arrow keys move between slots)' })
    const slots = [...backpack.querySelectorAll<HTMLButtonElement>('.slot')]
    assert.equal(slots.length, 27)
    assert.deepEqual(
      slots.map((s) => s.tabIndex).filter((n) => n === 0),
      [0],
    )
    const focused = () => document.activeElement?.getAttribute('aria-label')
    act(() => slots[0]?.focus())
    assert.equal(focused(), 'Steel Plate, 9 items')
    fireEvent.keyDown(backpack, { key: 'ArrowRight' })
    assert.equal(focused(), 'Steel Plate, 10 items')
    fireEvent.keyDown(backpack, { key: 'ArrowDown' })
    assert.equal(focused(), 'Steel Plate, 19 items')
    assert.equal(slots[10]?.tabIndex, 0)
    assert.equal(slots[0]?.tabIndex, -1)
    fireEvent.keyDown(backpack, { key: 'End' })
    assert.equal(document.activeElement, slots[26])
    fireEvent.keyDown(backpack, { key: 'Home' })
    assert.equal(document.activeElement, slots[0])
  })
})

describe('items in Chinese', () => {
  beforeAll(() => useLanguage('zho'))

  it('an item keeps its Chinese name first', () => {
    assert.equal(slotLabel({ item: steelPlate, held: true }), '钢板，64 个，拿在手里')
    assert.match(detailText({ item: steelPlate }), /^钢板 ×64 · 耐久剩 50%/)
    assert.equal(screenTitle('ContainerChisel'), '凿子（ContainerChisel）')
  })
})
