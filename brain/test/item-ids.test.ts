// How an item is written for the tools, in and out: "mod:name/meta" everywhere, the meta left off only when the id
// has no other; the tools that act take exactly that and look up no name; the tools that look things up take one
// "query" (an id, a name, a fluid, an ore-dictionary name where it applies); and what a result's data holds can be
// handed back to a tool as it is.
// The entry points are the rules themselves (query.ts, withWrittenIds) and the tools through the runner; the item
// table and the base are fixture-plan.ts's: gregtech:gt.metaitem.01 and demo:ingot have many metas, minecraft:stick
// and demo:pin only meta 0, minecraft:coal only meta 1; 玄钢锭 is the name of two items; three fluids.

import assert from 'node:assert/strict'
import { describe, it as base } from 'vitest'
import { MethodStore } from '../src/store/methods.ts'
import { WatcherStore } from '../src/store/watchers.ts'
import { taskFiltersWritten, useLocalNames, withWrittenIds } from '../src/tools/format.ts'
import { ALL_TOOLS, programTools, runTool } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/index.ts'
import { itemFilter, itemFilters, itemKind, writtenId } from '../src/tools/query.ts'
import { FakeGame } from './agent-harness.ts'
import { BENDER, CHEST, P, R, chest, installBase, stack, writePlanFixture } from './fixture-plan.ts'
import { openPackData, tmpDir } from './helpers.ts'
import { fails, ok, toolContext } from './tool-harness.ts'

const it = base.extend('s', () => setup())

const GT = 'gregtech:gt.metaitem.01'
const STEEL = `${GT}/11305`
const NEXT = { x: 13, y: 64, z: -4 }
const MACHINE = { x: BENDER.x, y: BENDER.y, z: BENDER.z }
/** What a bare id that has other metas is answered with, for the parameter it was written in. */
const needsMeta = (where: string, id: string, metas: string, count: number): string =>
  `${where}: "${id}" needs its meta: that id has ${count} item(s), under meta ${metas}. Write "${id}/<meta>" (find_item gives the meta), or "${id}/*" where any of them will do.`
const GT_METAS = '2305, 2364, 2365, 2535, 2804, 11305, …'
const INGOT_METAS = '0, 1, 2, 3, 4, 5, …'
// A refusal names the parameter the text was written in and the forms that tool reads there
const THING = 'an item id (id/meta), a Chinese or English name, or a fluid\'s internal name'
const STOCK = 'an item id (id/meta), an ore-dictionary name, or an item\'s Chinese or English name'
const FLUID = 'a fluid\'s name or its internal name'
const twoDark = (where = 'query', fluids = true): string =>
  `2 things are named "玄钢锭": Dark Steel [EnderIO:itemAlloy/6]; Dark Steel Ingot [gregtech:gt.metaitem.01/11364]. Ask again with one of them as "${where}": the id/meta${fluids ? ', or a fluid\'s internal name' : ''}, from the brackets.`
const TWO_DARK = twoDark()
const nothingNamed = (text: string, where = 'query', forms = THING): string => `Nothing is named "${text}". "${where}" takes ${forms}; find_item searches by words and tooltip.`

/**
 * The fake base with the plan fixture's tables: a compressed chest and a chest next to it, a few things carried.
 * tables 'none': a brain without packdata; 'items': the item table without a recipe book.
 */
function setup(opts: { tables?: 'all' | 'items' | 'none' } = {}) {
  const tmp = tmpDir()
  writePlanFixture(tmp.dir)
  const loaded = openPackData(tmp.dir)
  const tables = opts.tables ?? 'all'
  const packdata = tables === 'all' ? loaded : tables === 'items' && loaded.items ? { dir: loaded.dir, items: loaded.items } : undefined
  useLocalNames(packdata?.items)
  const game = new FakeGame()
  const world = installBase(game, {
    boxes: [chest([stack(P.steelIngot, 20), stack(P.steelScrew, 3), stack(P.darkIngot, 2), stack(P.darkIngotGt, 5), stack(P.stick, 7)]), { ...NEXT, name: 'Chest', items: [stack(P.steelIngot, 4), stack(P.darkIngot, 1)] }],
    inventory: [stack(P.steelIngot, 9), stack(P.stick, 2)],
  })
  const watchers = new WatcherStore(tmp.dir, { minIntervalMs: 10 })
  const ctx: ToolContext = toolContext(game, tmp.dir, {
    line: 'work' as const,
    methods: new MethodStore(tmp.dir),
    watchers: { addWatcher: (input) => watchers.add(input), list: () => watchers.list(), remove: (id) => watchers.remove(id), removeByLabel: (label) => watchers.removeByLabel(label) },
    ...(packdata ? { packdata } : {}),
  })
  const tools = programTools(ALL_TOOLS)
  const run = (name: string, input: unknown = {}) => runTool(tools, ctx, name, input)
  /** The task the last call started. */
  const task = (): Record<string, unknown> => game.callsOf('task.start').at(-1)!.task as Record<string, unknown>
  /** The call is refused with exactly this, and nothing is asked of the body for it. */
  const refused = async (name: string, input: unknown, says: string): Promise<void> => {
    const before = game.calls.length
    assert.equal(await fails(run(name, input)), says)
    assert.equal(game.calls.length, before, `${name} asked the body before refusing`)
  }
  return { game, world, items: loaded.items!, watchers, run, task, refused }
}

describe('an item id as it is written (query.ts)', () => {
  it('writtenId reads an id alone, with its meta, and with a star for any meta; a name or an ore name is not an id', () => {
    assert.deepEqual(writtenId('minecraft:stick'), { id: 'minecraft:stick' })
    assert.deepEqual(writtenId(`${GT}/11305`), { id: GT, meta: 11305 })
    assert.deepEqual(writtenId('minecraft:stick/0'), { id: 'minecraft:stick', meta: 0 })
    assert.deepEqual(writtenId('demo:ingot/*'), { id: 'demo:ingot', any: true })
    // An id can hold spaces and bars; what follows the last slash is the meta
    assert.deepEqual(writtenId('  IC2:blockOre copper|tin/12 '), { id: 'IC2:blockOre copper|tin', meta: 12 })
    for (const text of ['Steel Ingot', 'plateSteel', '钢锭', ':', 'mod:', '', '#12']) assert.equal(writtenId(text), undefined, text)
  })

  it('itemFilter: "id/meta" is {id, meta}; an id alone passes when the item table has it under meta 0 only, or has no such id, or there is no table, and is then meta 0; "id/*" is {id}, any meta', ({ s }) => {
    assert.deepEqual(itemFilter(s.items, STEEL, 'id'), { id: GT, meta: 11305 })
    assert.deepEqual(itemFilter(s.items, 'minecraft:stick/0', 'id'), { id: 'minecraft:stick', meta: 0 })
    assert.deepEqual(itemFilter(s.items, 'minecraft:stick', 'id'), { id: 'minecraft:stick', meta: 0 })
    assert.deepEqual(itemFilter(s.items, 'othermod:thing', 'id'), { id: 'othermod:thing', meta: 0 })
    assert.deepEqual(itemFilter(undefined, 'demo:ingot', 'id'), { id: 'demo:ingot', meta: 0 })
    assert.deepEqual(itemFilter(s.items, 'minecraft:stick/*', 'id'), { id: 'minecraft:stick' })
    assert.deepEqual(itemFilter(s.items, 'demo:ingot/*', 'id'), { id: 'demo:ingot' })
    // A meta the table does not have is still exact: the body says what it finds
    assert.deepEqual(itemFilter(s.items, 'demo:ingot/99', 'id'), { id: 'demo:ingot', meta: 99 })
  })

  it('itemFilter: an id alone that has other metas is refused with some of its metas and find_item; so is an id whose only meta is not 0; a name, an empty text and what is no text are refused too', ({ s }) => {
    assert.deepEqual(itemFilter(s.items, GT, 'items[0].id'), { error: needsMeta('items[0].id', GT, GT_METAS, 16) })
    assert.deepEqual(itemFilter(s.items, 'demo:ingot', 'bag'), { error: needsMeta('bag', 'demo:ingot', INGOT_METAS, 12) })
    assert.deepEqual(itemFilter(s.items, 'minecraft:coal', 'id'), { error: needsMeta('id', 'minecraft:coal', '1', 1) })
    assert.deepEqual(itemFilter(s.items, 'Steel Ingot', 'id'), { error: 'id: "Steel Ingot" is not an item id. Write "mod:name/meta" as find_item gives it; a name is not looked up here.' })
    for (const nothing of ['', '   ', undefined, 5, { id: 'minecraft:stick' }]) assert.deepEqual(itemFilter(s.items, nothing, 'id'), { error: 'id is an item id: "mod:name/meta" (find_item gives it).' })
  })

  it('itemKind is one kind: "id/meta" as it is, an id alone meta 0 where itemFilter lets it pass, and "id/*" refused', ({ s }) => {
    assert.deepEqual(itemKind(s.items, STEEL, 'item'), { id: GT, meta: 11305 })
    assert.deepEqual(itemKind(s.items, 'minecraft:stick', 'item'), { id: 'minecraft:stick', meta: 0 })
    assert.deepEqual(itemKind(undefined, 'demo:ingot', 'item'), { id: 'demo:ingot', meta: 0 })
    assert.deepEqual(itemKind(s.items, 'demo:ingot/*', 'item'), { error: 'item: "demo:ingot/*" is any meta of the id, and one kind is needed here: write "demo:ingot/<meta>".' })
    assert.deepEqual(itemKind(s.items, 'demo:ingot', 'item'), { error: needsMeta('item', 'demo:ingot', INGOT_METAS, 12) })
    assert.deepEqual(itemKind(s.items, 'Stick', 'item'), { error: 'item: "Stick" is not an item id. Write "mod:name/meta" as find_item gives it; a name is not looked up here.' })
  })

  it('itemFilters reads a list: each entry keeps its other fields, and the first entry that is no exact id is the refusal, named by its place in the list', ({ s }) => {
    assert.deepEqual(itemFilters(s.items, [{ id: STEEL, count: 4 }, { id: 'demo:ingot/*' }, { id: 'minecraft:stick', count: 1 }], 'items'), [{ id: GT, meta: 11305, count: 4 }, { id: 'demo:ingot' }, { id: 'minecraft:stick', meta: 0, count: 1 }])
    assert.deepEqual(itemFilters(s.items, [{ id: STEEL, count: 4 }, { id: 'demo:ingot' }, { id: 'Stick' }], 'inputs'), { content: needsMeta('inputs[1].id', 'demo:ingot', INGOT_METAS, 12), isError: true })
    assert.deepEqual(itemFilters(s.items, [{ count: 4 }] as { id?: string; count: number }[], 'items'), { content: 'items[0].id is an item id: "mod:name/meta" (find_item gives it).', isError: true })
  })
})

describe('the tools that act take exact ids and hand the body {id, meta}', () => {
  const items = [{ id: STEEL, count: 4 }, { id: 'demo:ingot/*' }, { id: 'minecraft:stick', count: 2 }]
  const sent = [{ id: GT, meta: 11305, count: 4 }, { id: 'demo:ingot' }, { id: 'minecraft:stick', meta: 0, count: 2 }]
  const bare = [{ id: STEEL, count: 4 }, { id: GT }]

  it('withdraw_items, deposit_items, give_items and haul_items: "id/meta" reaches the body as {id, meta}, an id with meta 0 alone as meta 0, "id/*" as {id}; an id alone that has other metas, or a name, starts no task', async ({ s }) => {
    for (const [tool, where, type] of [
      ['withdraw_items', { container: CHEST }, 'withdraw'],
      ['deposit_items', { container: CHEST }, 'deposit'],
      ['give_items', { player: 'Steve' }, 'give'],
      ['haul_items', { from: CHEST, to: NEXT }, 'haul'],
    ] as const) {
      await ok(s.run(tool, { ...where, items }))
      assert.deepEqual(s.task(), { type, ...where, items: sent, dig: false }, tool)
      await s.refused(tool, { ...where, items: bare }, needsMeta('items[1].id', GT, GT_METAS, 16))
      await s.refused(tool, { ...where, items: [{ id: 'Steel Ingot' }] }, 'items[0].id: "Steel Ingot" is not an item id. Write "mod:name/meta" as find_item gives it; a name is not looked up here.')
    }
    assert.equal(s.game.callsOf('task.start').length, 4)
  })

  it('a carried bag is one string: withdraw_items and deposit_items hand the body {item: {id, meta}} as the container; a bag written without the meta its id needs, or as an object, starts no task', async ({ s }) => {
    for (const [tool, type] of [['withdraw_items', 'withdraw'], ['deposit_items', 'deposit']] as const) {
      await ok(s.run(tool, { bag: 'demo:ingot/3', items: [{ id: STEEL }] }))
      assert.deepEqual(s.task(), { type, container: { item: { id: 'demo:ingot', meta: 3 } }, items: [{ id: GT, meta: 11305 }], dig: false }, tool)
      await ok(s.run(tool, { bag: 'demo:pin', items: [{ id: STEEL }] }))
      assert.deepEqual(s.task().container, { item: { id: 'demo:pin', meta: 0 } }, tool)
      await s.refused(tool, { bag: 'demo:ingot', items: [{ id: STEEL }] }, needsMeta('bag', 'demo:ingot', INGOT_METAS, 12))
      await s.refused(tool, { bag: { id: 'demo:ingot', meta: 3 }, items: [{ id: STEEL }] }, `Invalid arguments for ${tool}: bag must be a string`)
    }
  })

  it('use_item: the item to hold reaches the body as {id, meta}, "id/*" as {id}; an id alone that has other metas starts no task', async ({ s }) => {
    await ok(s.run('use_item', { id: 'demo:ingot/3', on: CHEST }))
    assert.deepEqual(s.task(), { type: 'use', item: { id: 'demo:ingot', meta: 3 }, on: CHEST, dig: false })
    await ok(s.run('use_item', { id: 'demo:ingot/*' }))
    assert.deepEqual(s.task(), { type: 'use', item: { id: 'demo:ingot' }, dig: false })
    await s.refused('use_item', { id: 'demo:ingot', on: CHEST }, needsMeta('id', 'demo:ingot', INGOT_METAS, 12))
    await s.refused('use_item', { id: 'Stick' }, 'id: "Stick" is not an item id. Write "mod:name/meta" as find_item gives it; a name is not looked up here.')
  })

  it('open_screen: "item" is one string and reaches the body as {id, meta}, "id/*" as {id}; an id alone that has other metas, or an object, opens nothing', async ({ s }) => {
    s.game.handlers['screen.open'] = () => ({ open: true, screen: 'Bag', slotCount: 0, slots: [] })
    await ok(s.run('open_screen', { item: 'demo:ingot/3' }))
    assert.deepEqual(s.game.callsOf('screen.open').at(-1), { bot: 'Alu', item: { id: 'demo:ingot', meta: 3 } })
    await ok(s.run('open_screen', { item: 'demo:ingot/*', at: CHEST }))
    assert.deepEqual(s.game.callsOf('screen.open').at(-1), { bot: 'Alu', ...CHEST, item: { id: 'demo:ingot' }, walkMs: 4000, waitMs: 4000 })
    await s.refused('open_screen', { item: 'demo:ingot' }, needsMeta('item', 'demo:ingot', INGOT_METAS, 12))
    await s.refused('open_screen', { item: { id: 'demo:ingot', meta: 3 } }, 'Invalid arguments for open_screen: item must be a string')
    assert.equal(s.game.callsOf('screen.open').length, 2)
  })

  it('process_items: what goes in, the fluid cells and the products expected each reach the body as {id, meta, count}, "id/*" as {id, count}; an id alone that has other metas in any of the three starts no task, named by its list', async ({ s }) => {
    const call = { machine: MACHINE, inputs: [{ id: STEEL, count: 2 }, { id: 'minecraft:stick', count: 1 }], fluids: [{ id: 'demo:ingot/3', count: 1 }], expect: [{ id: `${GT}/17305`, count: 2 }, { id: 'demo:ingot/*', count: 1 }] }
    await ok(s.run('process_items', call))
    const { inputs, fluids, expect } = s.task()
    assert.deepEqual({ inputs, fluids, expect }, {
      inputs: [{ id: GT, meta: 11305, count: 2 }, { id: 'minecraft:stick', meta: 0, count: 1 }],
      fluids: [{ id: 'demo:ingot', meta: 3, count: 1 }],
      expect: [{ id: GT, meta: 17305, count: 2 }, { id: 'demo:ingot', count: 1 }],
    })
    await s.refused('process_items', { ...call, inputs: [{ id: GT, count: 2 }] }, needsMeta('inputs[0].id', GT, GT_METAS, 16))
    await s.refused('process_items', { ...call, fluids: [{ id: 'demo:ingot', count: 1 }] }, needsMeta('fluids[0].id', 'demo:ingot', INGOT_METAS, 12))
    await s.refused('process_items', { ...call, expect: [{ id: `${GT}/17305`, count: 2 }, { id: GT, count: 1 }] }, needsMeta('expect[1].id', GT, GT_METAS, 16))
    assert.equal(s.game.callsOf('task.start').length, 1)
  })

  it('craft_item on a brain without a recipe book: the item is one kind, "id/meta" reaching the body as id and meta and an id alone as meta 0; with the item table an id that has other metas starts no task, and neither does "id/*"', async () => {
    const none = setup({ tables: 'none' })
    await ok(none.run('craft_item', { id: 'demo:ingot/3', count: 2, recipe: 1 }))
    assert.deepEqual(none.task(), { type: 'craft', id: 'demo:ingot', meta: 3, count: 2, recipe: 1, dig: false })
    await ok(none.run('craft_item', { id: 'demo:ingot' }))
    assert.deepEqual(none.task(), { type: 'craft', id: 'demo:ingot', meta: 0, dig: false })
    await none.refused('craft_item', { id: 'demo:ingot/*' }, 'id: "demo:ingot/*" is any meta of the id, and one kind is needed here: write "demo:ingot/<meta>".')

    const listed = setup({ tables: 'items' })
    await ok(listed.run('craft_item', { id: 'demo:pin' }))
    assert.deepEqual(listed.task(), { type: 'craft', id: 'demo:pin', meta: 0, dig: false })
    await listed.refused('craft_item', { id: 'demo:ingot' }, needsMeta('id', 'demo:ingot', INGOT_METAS, 12))
    await listed.refused('craft_item', {}, 'There is no recipe book on this brain: give "id" of the item ("mod:name/meta"), with "recipe" as numbered by find_recipes.')
  })

  it('fill_area and place_blocks: the block\'s item is one kind, reaching the body as item and meta; "id/*" leaves the body to pick only together with blockMeta; an id alone that has other metas starts no task', async ({ s }) => {
    const box = { x1: 0, y1: 64, z1: 0, x2: 3, y2: 64, z2: 0 }
    const filled = async (input: Record<string, unknown>) => {
      await ok(s.run('fill_area', { ...box, ...input }))
      const { item, meta, blockMeta } = s.task()
      return { item, meta, blockMeta }
    }
    assert.deepEqual(await filled({ item: 'demo:ingot/3' }), { item: 'demo:ingot', meta: 3, blockMeta: undefined })
    assert.deepEqual(await filled({ item: 'demo:pin' }), { item: 'demo:pin', meta: 0, blockMeta: undefined })
    assert.deepEqual(await filled({ item: 'demo:ingot/3', blockMeta: 5 }), { item: 'demo:ingot', meta: 3, blockMeta: 5 })
    assert.deepEqual(await filled({ item: 'demo:ingot/*', blockMeta: 5 }), { item: 'demo:ingot', meta: undefined, blockMeta: 5 })
    await s.refused('fill_area', { ...box, item: 'demo:ingot/*' }, 'item: "demo:ingot/*" is any meta of the id, and one kind is needed here: write "demo:ingot/<meta>".')
    await s.refused('fill_area', { ...box, item: 'demo:ingot' }, needsMeta('item', 'demo:ingot', INGOT_METAS, 12))
    await s.refused('fill_area', { ...box, item: 'demo:ingot', blockMeta: 5 }, needsMeta('item', 'demo:ingot', INGOT_METAS, 12))

    const cell = { x: 1, y: 65, z: 1 }
    await ok(s.run('place_blocks', { blocks: [{ ...cell, item: 'demo:ingot/3' }, { ...cell, x: 2, item: 'demo:pin' }, { ...cell, x: 3, item: 'demo:ingot/*', blockMeta: 2 }, { ...cell, x: 4, item: 'demo:ingot/7', blockMeta: 2 }] }))
    assert.deepEqual(s.task().blocks, [{ ...cell, item: 'demo:ingot', meta: 3 }, { ...cell, x: 2, item: 'demo:pin', meta: 0 }, { ...cell, x: 3, item: 'demo:ingot', blockMeta: 2 }, { ...cell, x: 4, item: 'demo:ingot', meta: 7, blockMeta: 2 }])
    await s.refused('place_blocks', { blocks: [{ ...cell, item: 'demo:ingot/3' }, { ...cell, x: 2, item: 'demo:ingot/*' }] }, 'blocks[1].item: "demo:ingot/*" is any meta of the id, and one kind is needed here: write "demo:ingot/<meta>".')
    await s.refused('place_blocks', { blocks: [{ ...cell, item: 'demo:ingot' }] }, needsMeta('blocks[0].item', 'demo:ingot', INGOT_METAS, 12))
    assert.equal(s.game.callsOf('task.start').length, 5)
  })

  it('order_items takes one query: an exact id, an item\'s name or a fluid by name or internal name; a name of several things, or an id alone that has other metas, starts no task', async ({ s }) => {
    const at = { x: 5, y: 64, z: 9 }
    const ordered = async (query: string): Promise<unknown> => {
      await ok(s.run('order_items', { at, query, count: 2 }))
      const { item, fluid } = s.task()
      return item ?? fluid
    }
    assert.deepEqual(await ordered(STEEL), { id: GT, meta: 11305 })
    assert.deepEqual(await ordered('minecraft:stick'), { id: 'minecraft:stick', meta: 0 })
    assert.deepEqual(await ordered('minecraft:stick/*'), { id: 'minecraft:stick' })
    assert.deepEqual(await ordered('Steel Ingot'), { id: GT, meta: 11305 })
    assert.equal(await ordered('熔融钢'), 'molten.steel')
    assert.equal(await ordered('molten.steel'), 'molten.steel')
    await s.refused('order_items', { at, query: '玄钢锭', count: 2 }, TWO_DARK)
    await s.refused('order_items', { at, query: GT, count: 2 }, needsMeta('"query"', GT, GT_METAS, 16))
    await s.refused('order_items', { at, query: 'unobtainium', count: 2 }, nothingNamed('unobtainium'))
  })
})

describe('one "query" for the tools that look a thing up', () => {
  it('total_materials: an item id with its meta, an id alone for meta 0, an item\'s name in either language, and a fluid by name or internal name are each that one thing', async ({ s }) => {
    const target = async (query: string): Promise<unknown> => {
      const res = await s.run('total_materials', { query, stock: false })
      assert.notEqual(res.isError, true, res.content)
      return [/^For [^\]]*\]/.exec(res.content)![0], (res.data as { target: unknown }).target]
    }
    const plate = ['For 1× Steel Plate [gregtech:gt.metaitem.01/17305]', { id: `${GT}/17305`, count: 1 }]
    for (const query of [`${GT}/17305`, 'Steel Plate', 'steel plate', '钢板']) assert.deepEqual(await target(query), plate, query)
    assert.deepEqual(await target('minecraft:stick'), ['For 1× Stick [minecraft:stick]', { id: 'minecraft:stick', count: 1 }])
    assert.deepEqual(await target('minecraft:stick/0'), ['For 1× Stick [minecraft:stick]', { id: 'minecraft:stick', count: 1 }])
    const steel = ['For 1 mB 熔融钢 [fluid molten.steel]', { fluid: 'molten.steel', name: '熔融钢', count: 1 }]
    for (const query of ['熔融钢', 'molten.steel']) assert.deepEqual(await target(query), steel, query)
  })

  it('total_materials: a name that fits several things is answered with the list of them, and a name of nothing, an id alone whose meta 0 is no item, and an empty query each say so; nothing is asked of the body', async ({ s }) => {
    await s.refused('total_materials', { query: '玄钢锭' }, TWO_DARK)
    await s.refused('total_materials', { query: 'unobtainium' }, nothingNamed('unobtainium'))
    await s.refused('total_materials', { query: GT }, 'No item gregtech:gt.metaitem.01/0 is known. Get the exact id and meta with find_item (many GregTech items share one id and differ only in meta).')
    await s.refused('total_materials', { query: ' ' }, `Give "query": ${THING}.`)
    await s.refused('total_materials', { query: '#3' }, `"#3" is a number, not a thing: "query" takes ${THING}.`)
  })

  it('find_in_containers: each entry is an item id with its meta, an id alone for meta 0 or with a star for any meta, an ore-dictionary name, or an item\'s name; the body is asked for {id, meta}, {id} or {ore}', async ({ s }) => {
    const res = await s.run('find_in_containers', { items: [STEEL, 'minecraft:stick', 'Steel Screw', 'ingotDarkSteel', 'EnderIO:itemAlloy/*', '钢锭'], radius: 32 })
    assert.deepEqual(s.game.callsOf('world.stock').at(-1)!.items, [{ id: GT, meta: 11305 }, { id: 'minecraft:stick', meta: 0 }, { id: GT, meta: 27305 }, { ore: 'ingotDarkSteel' }, { id: 'EnderIO:itemAlloy' }, { id: GT, meta: 11305 }])
    assert.deepEqual(res.content.split('\n').filter((line) => line.startsWith('- ')), [
      '- gregtech:gt.metaitem.01/11305 "Steel Ingot": 24 in total',
      '- minecraft:stick "Stick": 7 in total',
      '- gregtech:gt.metaitem.01/27305 "Steel Screw": 3 in total',
      '- any ingotDarkSteel (ore name): 8 in total',
      '- EnderIO:itemAlloy/*: 3 in total',
      '- gregtech:gt.metaitem.01/11305 "Steel Ingot": 24 in total',
    ])
    // In the data a thing asked under any meta says so in its id, as the text does
    assert.deepEqual((res.data as { items: { id?: string; ore?: string }[] }).items.map((i) => i.id ?? `ore ${i.ore}`), [STEEL, 'minecraft:stick', `${GT}/27305`, 'ore ingotDarkSteel', 'EnderIO:itemAlloy/*', STEEL])
  })

  it('find_in_containers: a name that fits several things is answered with the list of them; a name of nothing, a fluid, and an id alone that has other metas each say so; nothing is asked of the body', async ({ s }) => {
    await s.refused('find_in_containers', { items: [STEEL, '玄钢锭'] }, twoDark('items[1]', false))
    await s.refused('find_in_containers', { items: ['unobtainium thing'] }, nothingNamed('unobtainium thing', 'items[0]', STOCK))
    await s.refused('find_in_containers', { items: [STEEL, '12'] }, `"12" is a number, not a thing: "items[1]" takes ${STOCK}.`)
    await s.refused('find_in_containers', { items: ['熔融钢'] }, 'items[0]: 熔融钢 [fluid molten.steel] is a fluid, and containers are searched for items.')
    await s.refused('find_in_containers', { items: [STEEL, GT] }, needsMeta('items[1]', GT, GT_METAS, 16))
  })

  it('find_in_containers without the item table: an id and what looks like an ore-dictionary name are taken as written, an id alone being meta 0, and a name is refused', async () => {
    const s = setup({ tables: 'none' })
    await ok(s.run('find_in_containers', { items: [GT, STEEL, `${GT}/*`, 'plateSteel'], radius: 32 }))
    assert.deepEqual(s.game.callsOf('world.stock').at(-1)!.items, [{ id: GT, meta: 0 }, { id: GT, meta: 11305 }, { id: GT }, { ore: 'plateSteel' }])
    await s.refused('find_in_containers', { items: ['Steel Ingot'] }, 'Without the local item table a thing is asked by its id: "items[0]" as "mod:name/meta", not "Steel Ingot".')
  })

  it('set_base_method: the particular thing is one query, an item id, an id alone for meta 0, a name, or a fluid; a name of several things or of nothing records nothing', async ({ s }) => {
    await ok(s.run('set_base_method', { query: 'demo:pin', recipe: R.furnacePin, by: 'self' }), 'Recorded in the base methods: Steel Pin ← #51 烧制: 1× Steel Ingot → 8× Steel Pin', '[key thing:demo:pin/0]')
    await ok(s.run('set_base_method', { query: 'demo:pin/0', recipe: R.pinExtrude, by: 'self' }), 'Changed in the base methods: Steel Pin ← #46 压模机', '[key thing:demo:pin/0]')
    await ok(s.run('set_base_method', { query: `${GT}/17305`, recipe: R.bendSteel, by: 'self' }), 'Recorded in the base methods: Steel Plate ← #0 卷板机')
    await ok(s.run('set_base_method', { query: '钢板', recipe: R.hammerSteel, by: 'self' }), 'Changed in the base methods: Steel Plate ← #1 有序合成')
    // A fluid is recognized as one: the recipe named takes it and does not give it
    await s.refused('set_base_method', { query: '熔融钢', recipe: R.pinCast, by: 'self' }, 'Recipe #48 (流体固化器) does not give 熔融钢 [fluid molten.steel]: it is 36 mB 熔融钢 → 1× Steel Pin.')
    await s.refused('set_base_method', { query: 'molten.steel', recipe: R.pinCast, by: 'self' }, 'Recipe #48 (流体固化器) does not give 熔融钢 [fluid molten.steel]: it is 36 mB 熔融钢 → 1× Steel Pin.')
    await s.refused('set_base_method', { query: '玄钢锭', recipe: R.smeltDark, by: 'self' }, TWO_DARK)
    await s.refused('set_base_method', { query: 'nothing at all', recipe: R.smeltDark, by: 'self' }, nothingNamed('nothing at all'))
    await s.refused('set_base_method', { query: GT, recipe: R.bendSteel, by: 'self' }, 'No item gregtech:gt.metaitem.01/0 is known. Get the exact id and meta with find_item (many GregTech items share one id and differ only in meta).')
    assert.equal(((await s.run('base_methods')).data as { total: number }).total, 2)
  })

  it('watch, item_count: the query is an item id with its meta, an id alone for meta 0 or with a star for any meta, an item\'s name or an ore-dictionary name, and the watcher keeps {id, meta}, {id} or {ore}', async ({ s }) => {
    const watched = async (query: string): Promise<unknown> => {
      const text = await ok(s.run('watch', { action: 'add', note: 'enough', label: query, trigger: { kind: 'item_count', at: CHEST, op: 'gte', count: 10, query } }))
      const { kind: _kind, at: _at, op: _op, count: _count, ...what } = s.watchers.list().find((w) => w.label === query)!.trigger as Record<string, unknown>
      return [/item_count \(12,64,-4\) (.*) >= 10/.exec(text)![1], what]
    }
    assert.deepEqual(await watched(STEEL), [STEEL, { id: GT, meta: 11305 }])
    assert.deepEqual(await watched('minecraft:stick'), ['minecraft:stick', { id: 'minecraft:stick', meta: 0 }])
    assert.deepEqual(await watched('demo:ingot/*'), ['demo:ingot/*', { id: 'demo:ingot' }])
    assert.deepEqual(await watched('Steel Ingot'), [STEEL, { id: GT, meta: 11305 }])
    assert.deepEqual(await watched('ingotSteel'), ['ore:ingotSteel', { ore: 'ingotSteel' }])
    // In the data an item watched under any meta says so in its id
    const listed = (await s.run('watch', { action: 'list' })).data as { watchers: { trigger: { id?: string; ore?: string } }[] }
    assert.deepEqual(listed.watchers.map((w) => w.trigger.id ?? `ore ${w.trigger.ore}`), [STEEL, 'minecraft:stick', 'demo:ingot/*', STEEL, 'ore ingotSteel'])
  })

  it('watch, item_count: a name that fits several things is answered with the list of them; a name of nothing, a fluid, an id alone that has other metas and no query at all each say so; no watcher is added', async ({ s }) => {
    const add = (query?: string) => ({ action: 'add', note: 'enough', trigger: { kind: 'item_count', at: CHEST, op: 'gte', count: 10, ...(query !== undefined ? { query } : {}) } })
    await s.refused('watch', add('玄钢锭'), twoDark('trigger.query', false))
    await s.refused('watch', add('nothing at all'), nothingNamed('nothing at all', 'trigger.query', STOCK))
    await s.refused('watch', add('熔融钢'), 'trigger.query: 熔融钢 [fluid molten.steel] is a fluid, and containers are searched for items.')
    await s.refused('watch', add(GT), needsMeta('trigger.query', GT, GT_METAS, 16))
    await s.refused('watch', add(), 'trigger.query (an item id, an ore-dictionary name or an item\'s name) is required for kind "item_count".')
    assert.equal(s.watchers.list().length, 0)
  })

  it('watch, fluid_level: the query is a fluid by its name or internal name and the watcher keeps the internal name; without one any fluid counts; an item, or a name of nothing, adds no watcher', async ({ s }) => {
    const add = (label: string, query?: string) => ({ action: 'add', note: 'full', label, trigger: { kind: 'fluid_level', at: CHEST, op: 'gte', mb: 500, ...(query !== undefined ? { query } : {}) } })
    await ok(s.run('watch', add('a', 'molten.steel')), 'fluid_level (12,64,-4) molten.steel >= 500mB')
    await ok(s.run('watch', add('b', '熔融钢')), 'fluid_level (12,64,-4) molten.steel >= 500mB')
    await ok(s.run('watch', add('c')), 'fluid_level (12,64,-4) any >= 500mB')
    assert.deepEqual(s.watchers.list().map((w) => (w.trigger as { fluid?: string }).fluid), ['molten.steel', 'molten.steel', undefined])
    await s.refused('watch', add('d', 'Steel Ingot'), '"trigger.query": Steel Ingot [gregtech:gt.metaitem.01/11305] is an item, and a fluid is asked for here: give its name, or its internal name (find_item shows it in brackets).')
    await s.refused('watch', add('e', 'nothing at all'), nothingNamed('nothing at all', 'trigger.query', FLUID))
    assert.equal(s.watchers.list().length, 3)
  })

  it('watch without the local tables: an id and an ore-dictionary name are taken as written for item_count, and the text as the internal name for fluid_level', async () => {
    const s = setup({ tables: 'none' })
    await ok(s.run('watch', { action: 'add', note: 'n', label: 'a', trigger: { kind: 'item_count', at: CHEST, op: 'gte', count: 1, query: STEEL } }))
    await ok(s.run('watch', { action: 'add', note: 'n', label: 'b', trigger: { kind: 'item_count', at: CHEST, op: 'gte', count: 1, query: 'ingotSteel' } }))
    await ok(s.run('watch', { action: 'add', note: 'n', label: 'c', trigger: { kind: 'fluid_level', at: CHEST, op: 'gte', mb: 1, query: 'molten.steel' } }))
    assert.deepEqual(s.watchers.list().map((w) => { const { kind: _kind, at: _at, op: _op, count: _count, mb: _mb, ...what } = w.trigger as Record<string, unknown>; return what }), [{ id: GT, meta: 11305 }, { ore: 'ingotSteel' }, { fluid: 'molten.steel' }])
  })
})

describe('an id is written once in a result', () => {
  it('find_in_containers: a kind found in several places has its id at the first and its name alone after that; two kinds of one name, and a kind without a name, keep their ids every time', async ({ s }) => {
    const res = await ok(s.run('find_in_containers', { items: ['ingotDarkSteel', STEEL, 'ingotSteel'], radius: 32 }))
    assert.deepEqual(res.split('\n').slice(1), [
      '- any ingotDarkSteel (ore name): 8 in total',
      '  - (12,64,-4) Compressed Chest: 7 (2× EnderIO:itemAlloy/6 "Dark Steel", 5× gregtech:gt.metaitem.01/11364 "Dark Steel Ingot")',
      '  - (13,64,-4) Chest: 1 (1× "Dark Steel")',
      '- gregtech:gt.metaitem.01/11305 "Steel Ingot": 24 in total',
      '  - (12,64,-4) Compressed Chest: 20',
      '  - (13,64,-4) Chest: 4',
      '- any ingotSteel (ore name): 24 in total',
      '  - (12,64,-4) Compressed Chest: 20 (20× gregtech:gt.metaitem.01/11305 "Steel Ingot")',
      '  - (13,64,-4) Chest: 4 (4× "Steel Ingot")',
    ])
    // Two kinds the game calls the same, and one it gives no name
    const place = (x: number, items: unknown[]) => ({ x, y: 64, z: 0, container: 'Chest', count: 3, items })
    const widget = { id: 'othermod:widget', meta: 1, count: 1, name: 'Widget' }
    const twin = { id: 'thirdmod:gadget', meta: 0, count: 1, name: 'Widget' }
    const nameless = { id: 'othermod:blank', meta: 4, count: 1 }
    s.game.handlers['world.stock'] = () => ({ containersLookedInto: 3, items: [{ ore: 'ingotSteel', total: 9, places: [place(1, [widget, nameless]), place(2, [widget, twin, nameless]), place(3, [widget, twin])] }] })
    assert.deepEqual((await ok(s.run('find_in_containers', { items: ['ingotSteel'], radius: 32 }))).split('\n').slice(2), [
      '  - (1,64,0) Chest: 3 (1× othermod:widget/1 "Widget", 1× othermod:blank/4)',
      '  - (2,64,0) Chest: 3 (1× "Widget", 1× thirdmod:gadget "Widget", 1× othermod:blank/4)',
      '  - (3,64,0) Chest: 3 (1× othermod:widget/1 "Widget", 1× thirdmod:gadget "Widget")',
    ])
  })

  it('total_materials: the target has its id in the first line, and each other thing where it is first named with one; after that the name stands alone', async ({ s }) => {
    const res = await ok(s.run('total_materials', { query: `${P.blades.id}/${P.blades.meta}` }))
    const times = (id: string): number => res.split(`[${id}]`).length - 1
    for (const thing of [P.blades, P.steelIngot, P.steelScrew, P.steelGear, P.shaft, P.shaftShape, P.screwdriver]) assert.equal(times(`${thing.id}/${thing.meta}`), 1, `${thing.id}/${thing.meta}\n${res}`)
    // Named again without it: in what storage gave and in the job that makes the target
    assert.match(res, /\nUsed from storage \(2\): 3× Steel Screw \[gregtech:gt\.metaitem\.01\/27305\] \(there are 3 at \(12,64,-4\)\); 33× Steel Ingot \(there are 9 on you, 20 at \(12,64,-4\), 4 at \(13,64,-4\)\)\n/)
    assert.match(res, /→ 1× Copter Blades \[only recipe\]$/)
  })
})

describe('items in the data programs get (withWrittenIds)', () => {
  it('an item object has its id written "mod:name/meta" and no meta of its own, the /0 only when the id has other metas; an item that is only its id and meta is the string', ({ s }) => {
    void s
    assert.deepEqual(
      withWrittenIds({ items: [{ id: 'demo:ingot', meta: 3, count: 2, name: 'Ingot 3' }, { id: 'demo:ingot', meta: 0, count: 1 }, { id: 'minecraft:stick', meta: 0, count: 7 }, { id: 'demo:ingot', meta: 3 }, { id: 'minecraft:stick', meta: 0 }], item: { id: GT, meta: 11305 } }),
      { items: [{ id: 'demo:ingot/3', count: 2, name: 'Ingot 3' }, { id: 'demo:ingot/0', count: 1 }, { id: 'minecraft:stick', count: 7 }, 'demo:ingot/3', 'minecraft:stick'], item: STEEL },
    )
    // In a drawer or a slot the thing has a position and a count: it is an item
    assert.deepEqual(withWrittenIds({ x: 1, y: 64, z: 2, slot: 0, id: 'demo:ingot', meta: 3, count: 40 }), { x: 1, y: 64, z: 2, slot: 0, id: 'demo:ingot/3', count: 40 })
  })

  it('a block of the world keeps its id and meta apart: what has a position and no count, and everything under palette, changes, legend, saved and says; what is not an item id is left alone', ({ s }) => {
    void s
    const block = { x: 1, y: 64, z: 2, id: 'demo:ingot', meta: 3, name: 'Ingot 3' }
    const kinds = [{ id: 'demo:ingot', meta: 3, count: 12 }, { id: 'minecraft:stick', meta: 0 }]
    for (const key of ['palette', 'changes', 'legend', 'saved', 'says']) assert.deepEqual(withWrittenIds({ [key]: kinds }), { [key]: kinds }, key)
    assert.deepEqual(withWrittenIds({ matches: [block], cells: [[0, 1], [1, 0]] }), { matches: [block], cells: [[0, 1], [1, 0]] })
    const others = { task: { id: 't12', type: 'craft' }, watcher: { id: 'w3', meta: 2 }, shared: { id: 'ender:global/7', name: 'Ender Chest' }, entry: { key: 'thing:demo:pin/0', thing: 'demo:pin/0' }, n: 3, none: null, text: 'demo:ingot' }
    assert.deepEqual(withWrittenIds(others), others)
  })

  it('ids already written the one way are left as they are: "id/meta", "id/*", and the whole result run through it a second time', ({ s }) => {
    void s
    const raw = { items: [{ id: 'demo:ingot', meta: 3, count: 2 }, { id: 'demo:ingot', meta: 0, count: 1 }, { id: 'demo:ingot', meta: 0 }, { id: 'minecraft:stick', meta: 0, count: 1 }], asked: [{ id: 'demo:ingot/*', total: 3 }, { id: 'demo:ingot/7', total: 1 }], block: { x: 1, y: 2, z: 3, id: 'demo:ingot', meta: 3 }, palette: [{ id: 'demo:ingot', meta: 3 }] }
    const once = withWrittenIds(raw)
    assert.deepEqual(once, { items: [{ id: 'demo:ingot/3', count: 2 }, { id: 'demo:ingot/0', count: 1 }, 'demo:ingot/0', { id: 'minecraft:stick', count: 1 }], asked: [{ id: 'demo:ingot/*', total: 3 }, { id: 'demo:ingot/7', total: 1 }], block: raw.block, palette: raw.palette })
    assert.deepEqual(withWrittenIds(once), once)
  })

  it('without an item table meta 0 is written as the id alone', () => {
    setup({ tables: 'none' })
    assert.deepEqual(withWrittenIds([{ id: 'demo:ingot', meta: 0, count: 1 }, { id: 'demo:ingot', meta: 3, count: 1 }]), [{ id: 'demo:ingot', count: 1 }, { id: 'demo:ingot/3', count: 1 }])
  })
})

describe('an item taken from a result goes into a tool as it is', () => {
  type Thing = Record<string, unknown> & { id: string }

  it('find_in_containers: the things asked and the kinds found in a place are handed to withdraw_items, deposit_items and haul_items unchanged; the body gets {id, meta}, or {id} for one asked under any meta, and none of what rides along', async ({ s }) => {
    const found = (await s.run('find_in_containers', { items: [STEEL, 'ingotDarkSteel', 'EnderIO:itemAlloy/*', 'minecraft:stick'], radius: 32 })).data as { items: (Partial<Thing> & { places: { items?: Thing[] }[] })[] }
    const [steel, dark, alloy, stick] = found.items
    assert.deepEqual([steel!.id, alloy!.id, stick!.id], [STEEL, 'EnderIO:itemAlloy/*', 'minecraft:stick'])
    // What was asked: {id, total, places}
    await ok(s.run('withdraw_items', { container: CHEST, items: [steel, alloy, stick] }))
    assert.deepEqual(s.task().items, [{ id: GT, meta: 11305 }, { id: 'EnderIO:itemAlloy' }, { id: 'minecraft:stick', meta: 0 }])
    // What a place holds: {id, count, name}; the count goes along as how many
    const kinds = dark!.places[0]!.items!
    assert.deepEqual(kinds, [{ id: 'EnderIO:itemAlloy/6', count: 2, name: 'Dark Steel' }, { id: `${GT}/11364`, count: 5, name: 'Dark Steel Ingot' }])
    const sent = [{ id: 'EnderIO:itemAlloy', meta: 6, count: 2 }, { id: GT, meta: 11364, count: 5 }]
    await ok(s.run('deposit_items', { container: NEXT, items: kinds }))
    assert.deepEqual(s.task().items, sent)
    await ok(s.run('haul_items', { from: CHEST, to: NEXT, items: kinds }))
    assert.deepEqual(s.task().items, sent)
    await ok(s.run('process_items', { machine: MACHINE, inputs: kinds }))
    assert.deepEqual(s.task().inputs, sent)
  })

  it('list_stock and the inventory in get_status: an entry with its places, slot and name goes into withdraw_items, deposit_items, haul_items and process_items unchanged, and the body gets its {id, meta, count}', async ({ s }) => {
    const stock = ((await s.run('list_stock')).data as { items: Thing[] }).items
    assert.deepEqual(stock.map((i) => i.id), [STEEL, 'minecraft:stick', `${GT}/11364`, 'EnderIO:itemAlloy/6', `${GT}/27305`])
    assert.deepEqual(Object.keys(stock[0]!).sort(), ['automated', 'count', 'id', 'name', 'places'])
    const stocked = [{ id: GT, meta: 11305, count: 24 }, { id: 'minecraft:stick', meta: 0, count: 7 }, { id: GT, meta: 11364, count: 5 }, { id: 'EnderIO:itemAlloy', meta: 6, count: 3 }, { id: GT, meta: 27305, count: 3 }]
    await ok(s.run('withdraw_items', { container: CHEST, items: stock }))
    assert.deepEqual(s.task().items, stocked)
    await ok(s.run('haul_items', { from: CHEST, to: NEXT, items: stock }))
    assert.deepEqual(s.task().items, stocked)

    const carried = ((await s.run('get_status')).data as { inventory: Thing[] }).inventory
    assert.deepEqual(carried, [{ slot: 0, name: 'Steel Ingot', id: STEEL, count: 9 }, { slot: 1, name: 'Stick', id: 'minecraft:stick', count: 2 }])
    const held = [{ id: GT, meta: 11305, count: 9 }, { id: 'minecraft:stick', meta: 0, count: 2 }]
    await ok(s.run('deposit_items', { container: CHEST, items: carried }))
    assert.deepEqual(s.task().items, held)
    await ok(s.run('process_items', { machine: MACHINE, inputs: carried, expect: stock.slice(0, 2) }))
    assert.deepEqual([s.task().inputs, s.task().expect], [held, stocked.slice(0, 2)])
  })

  it('a recipe\'s data from find_recipes: what it takes and gives goes into process_items as inputs and expect, and into withdraw_items, unchanged', async ({ s }) => {
    const [recipe] = ((await s.run('find_recipes', { query: `#${R.bendSteel}` })).data as { recipes: { in: Thing[]; out: Thing[] }[] }).recipes
    assert.deepEqual(recipe!.in[0], { id: STEEL, name: 'Steel Ingot', count: 1 })
    assert.deepEqual(recipe!.out, [{ id: `${GT}/17305`, name: 'Steel Plate', count: 1 }])
    await ok(s.run('process_items', { machine: MACHINE, inputs: [recipe!.in[0]], expect: recipe!.out }))
    assert.deepEqual([s.task().inputs, s.task().expect], [[{ id: GT, meta: 11305, count: 1 }], [{ id: GT, meta: 17305, count: 1 }]])
    await ok(s.run('withdraw_items', { container: CHEST, items: [recipe!.in[0]] }))
    assert.deepEqual(s.task().items, [{ id: GT, meta: 11305, count: 1 }])
  })
})

describe('an item filter that names no meta, where the body echoes it', () => {
  it('a task\'s params, what a chest was short of, what did not go into a machine and the kind that ran out are written "mod:name/*" in data; an item with its meta, and a block at a position, stay as they are', () => {
    const task = taskFiltersWritten({
      id: 't1',
      params: { type: 'withdraw', container: CHEST, items: [{ id: 'demo:ingot', count: 4 }, { id: GT, meta: 11305, count: 1 }], item: { id: 'minecraft:stick' } },
      result: { moved: 3, missing: [{ id: 'demo:ingot', count: 1 }], notPut: [{ id: 'demo:ingot', name: 'Ingot', count: 2, carried: 0 }], collected: [{ id: 'minecraft:stick', count: 2 }], block: { id: 'minecraft:chest', x: 1, y: 2, z: 3 } },
      error: { code: 'no_material', message: 'ran out', detail: { item: { id: 'demo:ingot' }, missing: 3 } },
    })
    const data = withWrittenIds(task) as { params: { items: unknown[]; item: unknown }; result: Record<string, unknown>; error: { detail: Record<string, unknown> } }
    assert.deepEqual(data.params.items, [{ id: 'demo:ingot/*', count: 4 }, { id: STEEL, count: 1 }])
    assert.equal(data.params.item, 'minecraft:stick/*')
    assert.deepEqual(data.result.missing, [{ id: 'demo:ingot/*', count: 1 }])
    assert.deepEqual(data.result.notPut, [{ id: 'demo:ingot/*', name: 'Ingot', count: 2, carried: 0 }])
    // What was really taken is an item, not a filter: listed without a meta it is meta 0, as the body means it
    assert.deepEqual(data.result.collected, [{ id: 'minecraft:stick', count: 2 }])
    assert.deepEqual(data.result.block, { id: 'minecraft:chest', x: 1, y: 2, z: 3 })
    assert.deepEqual(data.error.detail, { item: 'demo:ingot/*', missing: 3 })
  })

  it('get_status: the running task and the queue say an any-meta filter as "mod:name/*" in data, which withdraw_items takes back as it is', async ({ s }) => {
    const status = s.game.handlers['bot.status']!
    const params = { type: 'withdraw', container: CHEST, items: [{ id: 'demo:ingot', count: 4 }] }
    s.game.handlers['bot.status'] = (p) => ({ ...(status(p) as object), task: { id: 't1', type: 'withdraw', state: 'running', params }, queue: [{ id: 't2', type: 'withdraw', state: 'queued', params }] })
    const data = (await s.run('get_status')).data as { task: { params: { items: { id: string; count: number }[] } }; queue: { params: { items: unknown[] } }[] }
    assert.deepEqual([data.task.params.items, data.queue[0]!.params.items], [[{ id: 'demo:ingot/*', count: 4 }], [{ id: 'demo:ingot/*', count: 4 }]])
    await ok(s.run('withdraw_items', { container: CHEST, items: data.task.params.items }))
    assert.deepEqual(s.task().items, [{ id: 'demo:ingot', count: 4 }])
  })

  it('list_entities writes a dropped item the one way in its lines, as its data does', async ({ s }) => {
    const drop = { uuid: 'u-1', dim: 0, type: 'item', pos: { x: 1.5, y: 64, z: 2.5 }, item: { id: GT, meta: 11305, count: 3, name: 'Steel Ingot' } }
    s.game.handlers['world.entities'] = () => ({ entities: [drop], total: 1, offset: 0, more: 0 })
    const res = await s.run('list_entities', { radius: 8 })
    assert.equal(res.content.split('\n')[1], `{"uuid":"u-1","dim":0,"type":"item","pos":{"x":1.5,"y":64,"z":2.5},"item":{"id":"${STEEL}","count":3,"name":"Steel Ingot"}}`)
    assert.deepEqual((res.data as { entities: { item: unknown }[] }).entities[0]!.item, { id: STEEL, count: 3, name: 'Steel Ingot' })
  })
})
