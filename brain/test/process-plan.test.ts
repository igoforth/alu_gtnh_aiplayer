// What process_items puts in for a recipe whose ingredient is a tier's stand-in circuit (src/tools/recipe-book.ts).

import assert from 'node:assert/strict'
import { describe, it } from 'vitest'
import type { ItemTable } from '../src/packdata/items.ts'
import type { Recipe } from '../src/packdata/index.ts'
import { carried, processPlan } from '../src/tools/recipe-book.ts'

const ORES: Record<string, string[]> = { 'dreamcraft:CircuitMV/0': ['circuitGood'], 'gregtech:gt.metaitem.03/32079': ['circuitGood'] }
const items = { get: (id: string, meta: number) => ({ id, meta, ores: ORES[`${id}/${meta}`] }) } as unknown as ItemTable
const emitter = {
  ref: 1,
  handler: { name: 'Assembler', gregtech: true },
  in: [{ kind: 'item', id: 'minecraft:ender_pearl', meta: 0, n: 1 }, { kind: 'item', id: 'dreamcraft:CircuitMV', meta: 0, n: 2 }],
  fin: [],
  out: [{ id: 'gregtech:gt.metaitem.01', meta: 32681, n: 1 }],
} as unknown as Recipe

describe('processPlan', () => {
  it('puts in the carried circuit of the tier where the recipe names the stand-in "Any MV Circuit"', () => {
    const have = carried([{ id: 'minecraft:ender_pearl', meta: 0, count: 1 }, { id: 'gregtech:gt.metaitem.03', meta: 32079, count: 2 }] as never, items)
    assert.deepEqual(processPlan(emitter, 1, have, items).inputs, [{ id: 'minecraft:ender_pearl', meta: 0, count: 1 }, { id: 'gregtech:gt.metaitem.03', meta: 32079, count: 2 }])
  })

  it('names the stand-in when no circuit of the tier is carried', () => {
    const have = carried([] as never, items)
    assert.deepEqual(processPlan(emitter, 1, have, items).inputs[1], { id: 'dreamcraft:CircuitMV', meta: 0, count: 2 })
  })
})
