import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { BlueprintCheck } from '../src/bridge/protocol.ts'
import { formatBlueprintCheck } from '../src/tools/format.ts'

describe('the materials a blueprint check lists', () => {
  const check = (materials: BlueprintCheck['materials']): string =>
    formatBlueprintCheck(
      { name: 'tower', origin: { x: 0, y: 4, z: 0 }, box: { x1: 0, y1: 4, z1: 0, x2: 3, y2: 8, z2: 3 }, cells: 60, done: 0, toPlace: 60, byHand: 0, blocked: 0, extra: 0, willRemove: 0, materials },
      { clearGiven: false },
    )
  const stairs = { id: 'minecraft:stone_brick_stairs', name: 'Stone Brick Stairs', item: { id: 'minecraft:stone_brick_stairs', meta: 0 }, have: 35 }

  it('counts what is carried of an item once across the kinds placed with it', () => {
    const text = check([
      { ...stairs, meta: 0, need: 20 },
      { ...stairs, meta: 1, need: 19 },
      { id: 'minecraft:stonebrick', meta: 0, name: 'Stone Bricks', need: 21, have: 64 },
    ])
    assert.match(text, /You are 4 blocks short in total \(4× \[minecraft:stone_brick_stairs\]\); they have to come/)
  })

  it('says so when everything is carried', () => {
    assert.match(check([{ ...stairs, meta: 0, need: 20 }, { ...stairs, meta: 1, need: 15 }]), /You carry enough of all of them\./)
  })
})
