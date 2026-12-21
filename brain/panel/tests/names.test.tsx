// Item names for tool arguments: asked for in batches, remembered (unknown ones too), English when the server has it.

import assert from 'node:assert/strict'
import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeAll, describe, it, vi } from 'vitest'
import { describeArgs } from '@/lib/logmodel'
import { itemName, onNames, useItemNames } from '@/lib/names'
import { useLanguage } from './catalog'

beforeAll(() => useLanguage('eng'))
afterEach(() => vi.unstubAllGlobals())

/** Waits for the next batch of names to arrive. */
const namesArrive = (): Promise<void> =>
  new Promise((resolve) => {
    const off = onNames(() => {
      off()
      resolve()
    })
  })

describe('item names', () => {
  it("shows an item's English name when the server gives one, and the name otherwise", async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ names: { 'gregtech:ingot/0': { name: '钢锭', en: 'Steel Ingot' }, 'gregtech:plate/0': '钢板', 'gregtech:rod/0': { name: '钢杆' } } }),
    )
    for (const id of ['gregtech:ingot', 'gregtech:plate', 'gregtech:rod']) assert.equal(itemName(id), undefined)
    await namesArrive()
    assert.deepEqual(
      ['gregtech:ingot', 'gregtech:plate', 'gregtech:rod'].map((id) => itemName(id)),
      ['Steel Ingot', '钢板', '钢杆'],
    )
  })

  it('asks for the names wanted together in one request, and does not ask again for one the server does not know', async () => {
    const asked: string[] = []
    vi.stubGlobal('fetch', async (url: string) => {
      asked.push(decodeURIComponent(url))
      return Response.json({ names: { 'minecraft:dirt/0': 'Dirt' } })
    })
    assert.equal(itemName('minecraft:dirt'), undefined)
    assert.equal(itemName('mystery:thing', 3), undefined)
    await namesArrive()
    assert.deepEqual(asked, ['/api/items/names?q=minecraft:dirt/0,mystery:thing/3'])
    assert.equal(itemName('minecraft:dirt'), 'Dirt')
    assert.equal(itemName('mystery:thing', 3), undefined)
    await new Promise((resolve) => setTimeout(resolve, 200))
    assert.equal(asked.length, 1)
  })

  it('a component showing tool arguments re-renders with the names once they arrive', async () => {
    vi.stubGlobal('fetch', async () => Response.json({ names: { 'chisel:marble/2': 'Marble Brick' } }))
    function Args({ raw }: { raw: string }) {
      useItemNames()
      return <span data-testid="args">{describeArgs(raw, itemName) ?? raw}</span>
    }
    render(<Args raw='{"item":{"id":"chisel:marble","meta":2,"count":5}}' />)
    assert.equal(screen.getByTestId('args').textContent, 'chisel:marble ×5')
    await act(namesArrive)
    assert.equal(screen.getByTestId('args').textContent, 'Marble Brick ×5')
  })
})
