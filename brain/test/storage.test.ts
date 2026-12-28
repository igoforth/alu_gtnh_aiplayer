// Looking at storage and "pointing while speaking": containers listed page by page, every compartment managed by a
// drawer controller, a whole storage area as one stock table;
// where the speaker stands and what he points at; names from the server replaced with the local item table's display
// names.
// The entry points are the tools the model uses and the message the agent gives the model; the game is a fake server
// that answers by method name.

import assert from 'node:assert/strict'
import { describe, it as base, onTestFinished, vi } from 'vitest'
import { eventLine, fromBridgeEvent } from '../src/agent/events.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import type { ContainerInfo, StockPlace, StockResult } from '../src/bridge/protocol.ts'
import { setFallbackLanguage } from '../src/i18n/index.ts'
import { mergeStockPlaces, useLocalNames } from '../src/tools/format.ts'
import { ROUTINE_BLOCKED_TOOLS } from '../src/agent/routine.ts'
import { ALL_TOOLS, QUERY_TOOLS, runTool } from '../src/tools/index.ts'
import { oneListPerNetwork } from '../src/tools/storage.ts'
import type { ToolContext, ToolResult } from '../src/tools/index.ts'
import { FakeGame, chat, makeAgent, reply } from './agent-harness.ts'
import { writeRecipeFixture } from './fixture-recipes.ts'
import { openPackData, tmpDir } from './helpers.ts'
import { fails, NOW, ok, toolContext, without, writePackdata } from './tool-harness.ts'

const it = base.extend('s', () => setup())

function setup(opts: { names?: boolean } = {}) {
  const tmp = tmpDir()
  if (opts.names) {
    writeRecipeFixture(tmp.dir)
    const packdata = openPackData(tmp.dir)
    useLocalNames(packdata.items)
  }
  const game = new FakeGame()
  const ctx: ToolContext = toolContext(game, tmp.dir)
  const run = (name: string, input: unknown = {}): Promise<ToolResult> => runTool(ALL_TOOLS, ctx, name, input, { maxResultChars: 6000 })
  return { game, run }
}

const chest = (n: number, items: ContainerInfo['items'] = [], extra: Partial<ContainerInfo> = {}): ContainerInfo => ({ x: n, y: 64, z: 0, id: 'minecraft:chest', name: 'Chest', slots: 27, usedSlots: items.length, items, ...extra })
const COAL = { id: 'minecraft:coal', meta: 0, name: 'Coal' }
const STEEL = { id: 'gregtech:gt.metaitem.01', meta: 11305, name: 'Steel Ingot' }

/** Pages like the body: limit entries from offset on, with total as the number of all. */
function paged(all: ContainerInfo[]) {
  return (p: Record<string, unknown>) => {
    const offset = Number(p.offset ?? 0)
    return { containers: all.slice(offset, offset + Number(p.limit ?? 40)), total: all.length, offset }
  }
}

/**
 * Answers world.containers like the body: only those within radius blocks (in each direction) around the center,
 * where radius 0 is the container on the center block itself;
 * at most kinds kinds per container (60 by default), from the kindsOffset-th on, and with match only the kinds in
 * which every word of it is found (id, id/meta, name), with those after them counted in moreKinds; it gives
 * kindsOffset and match back. A center of {bot} is where it stands, (10,64,-4).
 * old: a body from before kindsOffset and match, which ignores both and gives neither back.
 */
function body(all: ContainerInfo[], opts: { old?: boolean } = {}) {
  return (p: Record<string, unknown>) => {
    const at = typeof p.bot === 'string' ? { x: 10, y: 64, z: -4 } : { x: Number(p.x), y: Number(p.y), z: Number(p.z) }
    const radius = Number(p.radius ?? 12)
    const kinds = Number(p.kinds ?? 60)
    const near = all.filter((c) => Math.max(Math.abs(c.x - at.x), Math.abs(c.y - at.y), Math.abs(c.z - at.z)) <= radius)
    const offset = Number(p.offset ?? 0)
    const page = near.slice(offset, offset + Number(p.limit ?? 40))
    if (opts.old) {
      const listed = page.map((c) => ((c.items ?? []).length > kinds ? { ...c, items: c.items!.slice(0, kinds), moreKinds: c.items!.length - kinds } : c))
      return { containers: listed, total: near.length, offset }
    }
    const words = typeof p.match === 'string' ? p.match.toLowerCase().split(/\s+/).filter(Boolean) : []
    const kindsOffset = Number(p.kindsOffset ?? 0)
    const listed = page.map((c) => {
      const all = c.items ?? []
      const found = all.filter((it) => words.every((w) => `${it.id} ${it.id}/${it.meta ?? 0} ${it.name ?? ''}`.toLowerCase().includes(w)))
      const items = found.slice(kindsOffset, kindsOffset + kinds)
      const after = found.length - Math.min(found.length, kindsOffset) - items.length
      const paged = words.length > 0 || kindsOffset > 0
      return { ...c, items, ...(paged ? { kinds: all.length } : {}), ...(words.length > 0 ? { matched: found.length } : {}), ...(after > 0 ? { moreKinds: after } : {}) }
    })
    return { containers: listed, total: near.length, offset, kindsOffset, ...(words.length > 0 ? { match: words.join(' ') } : {}) }
  }
}

describe('list_containers: containers page by page', () => {
  it('It says which ones of how many these are; going to the next page; when there is no such page it says how many there are', async ({ s }) => {
    s.game.handlers['world.containers'] = paged(Array.from({ length: 45 }, (_, n) => chest(n, [{ ...COAL, count: n + 1 }])))
    const first = await s.run('list_containers', { radius: 24 })
    assert.deepEqual(s.game.callsOf('world.containers')[0], { bot: 'Alu', radius: 24, offset: 0, limit: 20, kinds: 2000 })
    const lines = first.content.split('\n')
    assert.equal(lines[0], 'Within 24 blocks of you: containers 1–20 of 45 (page 1 of 3), nearest first.')
    assert.equal(lines.length, 21)
    assert.equal(lines[1], '- (0,64,0) Chest [minecraft:chest] 1/27 slots used: 1× minecraft:coal "Coal"')
    const third = await s.run('list_containers', { radius: 24, page: 3 })
    assert.deepEqual(s.game.callsOf('world.containers')[1], { bot: 'Alu', radius: 24, offset: 40, limit: 20, kinds: 2000 })
    assert.equal(third.content.split('\n')[0], 'Within 24 blocks of you: containers 41–45 of 45 (page 3 of 3), nearest first.')
    assert.equal(third.content.split('\n').length, 6)
    assert.equal(await fails(s.run('list_containers', { radius: 24, page: 4 })), 'There is no page 4: 45 container(s) within 24 blocks, 3 page(s).')
    s.game.handlers['world.containers'] = paged([])
    // None nearby: that doesn't mean there are none elsewhere, so it reminds that another center can be given
    assert.equal((await s.run('list_containers')).content, 'No containers within 16 blocks of you. If it is at some other place (where your owner is, or a position they named), look around that place: give "at".')
  })

  it('A large chest with 102 kinds of things: when a page lists several containers each shows only its first 30 kinds and says how to see the rest; centered on it with radius 0 its kinds come 60 a page; a query lists only the kinds that match, and says so when none do', async ({ s }) => {
    const BIG = { x: 12, y: 64, z: -4 }
    const things = Array.from({ length: 102 }, (_, n) => ({ id: 'demo:thing', meta: n, name: `Thing ${n}`, count: 200 - n }))
    s.game.handlers['world.containers'] = body([{ ...BIG, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, usedSlots: 102, items: things }, chest(14, [{ ...COAL, count: 5 }], { z: -4 })])

    // Two containers nearby: the large chest's line lists only the first 30 kinds and ends with how many more there
    // are and how to see them all
    const around = await s.run('list_containers')
    const lines = around.content.split('\n')
    assert.equal(lines.length, 4)
    assert.match(lines[1]!, /^- \(12,64,-4\) Compressed Chest \[IronChest:BlockIronChest\] 102\/243 slots used: 200× demo:thing "Thing 0", .*, 171× demo:thing\/29 "Thing 29", … and 72 more kinds$/)
    assert.equal(lines[3], 'Where a line ends in "… more kinds": list_containers with "at" that container and radius 0 goes through all of it a page at a time, and "query" lists only the kinds that match (in a program, r.data.containers has every kind).')
    // The body was asked for everything in each container, so a program gets all of it
    assert.equal((around.data as { containers: ContainerInfo[] }).containers[0]!.items!.length, 102)

    // Only this one: its first 60 kinds, how many come after, and how to go on
    const whole = await s.run('list_containers', { at: BIG, radius: 0 })
    assert.deepEqual(s.game.callsOf('world.containers').at(-1), { ...BIG, dim: 0, radius: 0, offset: 0, limit: 20, kinds: 60 })
    const text = whole.content.split('\n')
    assert.equal(text.length, 3)
    assert.equal(text[0], 'Within 0 blocks of (12,64,-4): 1 container(s).')
    assert.equal(text[1]!.split(': ')[1]!.split(', ').length, 61)
    assert.match(text[1]!, /, 141× demo:thing\/59 "Thing 59", … and 42 more kinds$/)
    assert.equal(text[2], 'Kinds 1 on, 60 a page: "page" 2 goes on, and "query" lists only the kinds with those words in their name, id or ore name.')
    // The second page is the rest; there is no third
    const second = await s.run('list_containers', { at: BIG, radius: 0, page: 2 })
    assert.deepEqual(s.game.callsOf('world.containers').at(-1), { ...BIG, dim: 0, radius: 0, offset: 0, limit: 20, kinds: 60, kindsOffset: 60 })
    assert.match(second.content.split('\n')[1]!, /slots used: 140× demo:thing\/60 "Thing 60", .*, 99× demo:thing\/101 "Thing 101"$/)
    assert.deepEqual(await s.run('list_containers', { at: BIG, radius: 0, page: 3 }), { content: 'There is no page 3 of its kinds: 102 kind(s), 2 page(s).', isError: true })

    // A query: the body is asked for the kinds with every word, and the line says how many of how many
    const found = await s.run('list_containers', { at: BIG, radius: 0, query: 'Thing 10' })
    assert.deepEqual(s.game.callsOf('world.containers').at(-1), { ...BIG, dim: 0, radius: 0, offset: 0, limit: 20, kinds: 60, match: 'thing 10' })
    assert.equal(found.content.split('\n')[1], '- (12,64,-4) Compressed Chest [IronChest:BlockIronChest] 102/243 slots used: 3 of its 102 kinds match: 190× demo:thing/10 "Thing 10", 100× demo:thing/100 "Thing 100", 99× demo:thing/101 "Thing 101"')
    assert.equal(found.content.split('\n').length, 2)
    const none = await s.run('list_containers', { at: BIG, radius: 0, query: 'ingot' })
    assert.equal(none.content.split('\n')[1], '- (12,64,-4) Compressed Chest [IronChest:BlockIronChest] 102/243 slots used: none of its 102 kinds match')
    // Around here with a query: each container lists what matches in it
    const nearby = (await s.run('list_containers', { query: 'coal' })).content.split('\n')
    assert.equal(nearby[1], '- (12,64,-4) Compressed Chest [IronChest:BlockIronChest] 102/243 slots used: none of its 102 kinds match')
    assert.match(nearby[2]!, /slots used: 1 of its 1 kinds match: 5× minecraft:coal "Coal"$/)

    // A body from before kinds were paged and matched: asked again for all of it, and paged and matched here
    s.game.handlers['world.containers'] = body([{ ...BIG, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, usedSlots: 102, items: things }], { old: true })
    const before = s.game.callsOf('world.containers').length
    const older = await s.run('list_containers', { at: BIG, radius: 0, page: 2, query: 'thing' })
    assert.deepEqual(s.game.callsOf('world.containers').slice(before).map((p) => [p.kinds, p.kindsOffset, p.match]), [[60, 60, 'thing'], [2000, undefined, undefined]])
    assert.match(older.content.split('\n')[1]!, /slots used: 102 of its 102 kinds match: 140× demo:thing\/60 "Thing 60", .*, 99× demo:thing\/101 "Thing 101"$/)
    // The only container in range, looked at from a distance: its first 60 kinds, and how to see the rest
    const alone = (await s.run('list_containers', { radius: 4 })).content.split('\n')
    assert.match(alone[1]!, /, … and 42 more kinds$/)
    assert.equal(alone[2], 'Only its first 60 kinds are shown: list_containers with "at" it and radius 0 goes through all of them a page at a time, and "query" lists only the kinds that match.')
    s.game.handlers['world.containers'] = body([{ ...BIG, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, usedSlots: 102, items: things }, chest(14, [{ ...COAL, count: 5 }], { z: -4 })])

    // The summary of the surroundings lists only three kinds per container and also says how to see a container in
    // full
    assert.match((await s.run('look_around')).content, /\nContainers \(2\), the 3 main kinds of each \(everything in one: list_containers with "at" it and radius 0\):\n- \(12,64,-4\) Compressed Chest [^\n]*, … and 99 more kinds\n/)

    // radius 0 needs to say which container; when there is none, says so truthfully
    assert.deepEqual(await s.run('list_containers', { radius: 0 }), { content: 'radius 0 looks at one container: give its position as "at".', isError: true })
    assert.equal((await s.run('list_containers', { at: { x: 40, y: 64, z: 40 }, radius: 0 })).content, 'There is no container at (40,64,40).')
  })

  it('Containers with a hopper or pipe attached are marked AUTOMATED; a drawer says which controller it belongs to; a drawer controller holds nothing itself and points to the library function list_drawers; kinds an old body left out are said truthfully', async ({ s }) => {
    s.game.handlers['world.containers'] = paged([
      chest(1, [{ ...COAL, count: 5 }], { attached: [{ x: 1, y: 65, z: 0, name: 'Hopper', kind: 'hopper' }, { x: 2, y: 64, z: 0, name: 'Brass Item Pipe', kind: 'item pipe' }] }),
      { x: 5, y: 64, z: 0, id: 'StorageDrawers:fullDrawers2', name: 'Oak Drawers 1x2', kind: 'drawers', slots: 2, usedSlots: 1, items: [{ ...COAL, count: 12800 }], controller: { x: 9, y: 64, z: 0 } },
      { x: 9, y: 64, z: 0, id: 'StorageDrawers:controller', name: 'Drawer Controller', kind: 'drawer_controller', drawers: 120, slots: 353, usedSlots: 166, items: [] },
      chest(3, [{ ...COAL, count: 1 }], { moreKinds: 7 }),
    ])
    assert.deepEqual((await s.run('list_containers')).content.split('\n'), [
      'Within 16 blocks of you: 4 container(s).',
      '- (1,64,0) Chest [minecraft:chest] 1/27 slots used (AUTOMATED: Hopper at (1,65,0), Brass Item Pipe at (2,64,0) feeds or drains it): 5× minecraft:coal "Coal"',
      '- (5,64,0) Oak Drawers 1x2 [StorageDrawers:fullDrawers2] [drawers] 1/2 drawer slots used (managed by the drawer controller at (9,64,0)): 12800× minecraft:coal "Coal"',
      '- (9,64,0) Drawer Controller [StorageDrawers:controller] [drawer controller] 166/353 drawer slots used (manages 120 drawer block(s); the library function list_drawers lists what they hold, given this position)',
      '- (3,64,0) Chest [minecraft:chest] 1/27 slots used: 1× minecraft:coal "Coal", … and 7 more kinds',
      'Where a line ends in "… more kinds": list_containers with "at" that container and radius 0 goes through all of it a page at a time, and "query" lists only the kinds that match (in a program, r.data.containers has every kind).',
    ])
    // An old body doesn't know "how many kinds to list per container": even for just this one only what it gives is
    // available, which is stated
    s.game.handlers['world.containers'] = paged([chest(3, [{ ...COAL, count: 1 }], { moreKinds: 7 })])
    assert.deepEqual((await s.run('list_containers', { at: { x: 3, y: 64, z: 0 }, radius: 0 })).content.split('\n').slice(1), [
      '- (3,64,0) Chest [minecraft:chest] 1/27 slots used: 1× minecraft:coal "Coal", … and 7 more kinds',
      'The game server did not list all of it (its mod is too old to list more than 60 kinds of a container). find_in_containers still finds a particular item in it.',
    ])
  })
})

describe('list_drawers: every slot a drawer controller manages', () => {
  it('What each slot holds, the real count, and in which drawer block; below lists only those under a number; empty slots become one sentence; paging says the total', async ({ s }) => {
    s.game.handlers['world.drawers'] = (p) => ({
      controller: { x: 9, y: 64, z: 0 },
      drawers: 120,
      slotsTotal: 353,
      slotsUsed: 166,
      slots:
        p.below !== undefined
          ? [
              { x: -515, y: 70, z: 86, slot: 0, ...STEEL, count: 4, room: 2044 },
              { x: -516, y: 69, z: 91, slot: 1, ...COAL, count: 100, room: 1948 },
            ]
          : [{ x: -515, y: 70, z: 86, slot: 0, ...STEEL, count: 4, room: 2044 }, { x: -516, y: 69, z: 91, slot: 0, empty: true }, { x: -516, y: 69, z: 92, slot: 1, empty: true }],
      total: p.below !== undefined ? 54 : 3,
      offset: Number(p.offset ?? 0),
    })
    const low = await s.run('list_drawers', { x: 9, y: 64, z: 0, below: 128 })
    assert.deepEqual(s.game.callsOf('world.drawers')[0], { bot: 'Alu', x: 9, y: 64, z: 0, below: 128, offset: 0, limit: 60 })
    assert.deepEqual(low.content.split('\n'), [
      'The drawer controller at (9,64,0) manages 120 drawer block(s): 166 of 353 slots hold something. These are slots holding fewer than 128 1–2 of 54 (page 1 of 1).',
      '- (-515,70,86) slot 0: 4× Steel Ingot [gregtech:gt.metaitem.01/11305], room for 2044 more',
      '- (-516,69,91) slot 1: 100× Coal [minecraft:coal], room for 1948 more',
    ])
    // Programs get data (which routines rely on for moving things compartment by compartment)
    // with the item written the one way, as the tools that move things take it
    assert.deepEqual((low.data as { slots: unknown[] }).slots[0], { x: -515, y: 70, z: 86, slot: 0, id: 'gregtech:gt.metaitem.01/11305', name: 'Steel Ingot', count: 4, room: 2044 })
    const all = (await s.run('list_drawers', { x: 9, y: 64, z: 0 })).content.split('\n')
    assert.equal(all[0], 'The drawer controller at (9,64,0) manages 120 drawer block(s): 166 of 353 slots hold something. 3 slots:')
    assert.equal(all[2], '- 2 empty slot(s) with no item set: (-516,69,91) slot 0, (-516,69,92) slot 1')
    s.game.handlers['world.drawers'] = () => ({ controller: { x: 9, y: 64, z: 0 }, drawers: 2, slotsTotal: 4, slotsUsed: 4, slots: [], total: 0, offset: 0 })
    assert.equal((await s.run('list_drawers', { x: 9, y: 64, z: 0, below: 10 })).content, 'The drawer controller at (9,64,0) manages 2 drawer block(s): 4 of 4 slots hold something. No slots holding fewer than 10.')
  })
})

describe('list_stock: a stretch of storage added up into one table', () => {
  it("It reads the chests and drawers in range page by page, adds up by item, most first, and says where most of it is; machines and drawer controllers don't count; what is in automated containers is marked", async ({ s }) => {
    const all: ContainerInfo[] = [
      // 130 chests: a page asks for 50 (everything in each chest is needed, and a page shouldn't be too large), so it
      // takes three pages to read them all
      ...Array.from({ length: 130 }, (_, n) => chest(n, [{ ...COAL, count: 2 }])),
      { x: 200, y: 64, z: 0, id: 'StorageDrawers:fullDrawers2', name: 'Oak Drawers', kind: 'drawers', slots: 2, usedSlots: 2, items: [{ ...COAL, count: 5000 }, { ...STEEL, count: 40 }] },
      chest(201, [{ ...STEEL, count: 24 }], { attached: [{ x: 201, y: 65, z: 0, name: 'Hopper', kind: 'hopper' }] }),
      { x: 202, y: 64, z: 0, id: 'gregtech:gt.blockmachines', name: 'Basic Macerator', kind: 'machine', slots: 3, usedSlots: 1, items: [{ ...STEEL, count: 999 }] },
      { x: 203, y: 64, z: 0, id: 'StorageDrawers:controller', name: 'Drawer Controller', kind: 'drawer_controller', drawers: 1, slots: 2, usedSlots: 2, items: [] },
    ]
    s.game.handlers['world.containers'] = paged(all)
    const res = await s.run('list_stock', { radius: 32 })
    assert.deepEqual(s.game.callsOf('world.containers'), [
      { bot: 'Alu', radius: 32, offset: 0, limit: 50, kinds: 2000 },
      { bot: 'Alu', radius: 32, offset: 50, limit: 50, kinds: 2000 },
      { bot: 'Alu', radius: 32, offset: 100, limit: 50, kinds: 2000 },
    ])
    assert.deepEqual(res.content.split('\n'), [
      'Looked into 132 chest(s) and drawer(s) within 32 blocks of you (the own slots of 2 machine(s) and drawer controller(s) not counted): 2 kind(s) of item. 2 item(s), most first:',
      // 5000 + 130×2
      '- 5260× Coal [minecraft:coal]: (200,64,0) drawers 5000, (0,64,0) 2, and 129 more place(s)',
      '- 64× Steel Ingot [gregtech:gt.metaitem.01/11305]: (200,64,0) drawers 40, (201,64,0) AUTOMATED 24 (24 of them in automated containers)',
    ])
    assert.deepEqual((res.data as { items: { id: string; count: number }[] }).items.map((i) => [i.id, i.count]), [['minecraft:coal', 5260], ['gregtech:gt.metaitem.01/11305', 64]])
  })

  it("Nothing in a large chest is left out: a chest of 102 kinds has all 102 in the table, without a sentence that some aren't listed", async ({ s }) => {
    const things = Array.from({ length: 102 }, (_, n) => ({ id: 'demo:thing', meta: n, name: `Thing ${n}`, count: 200 - n }))
    s.game.handlers['world.containers'] = body([{ x: 12, y: 64, z: -4, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, usedSlots: 102, items: things }])
    const res = await s.run('list_stock', { page: 3 })
    assert.deepEqual(res.content.split('\n').slice(0, 2), ['Looked into 1 chest(s) and drawer(s) within 16 blocks of you: 102 kind(s) of item. Items 81–102 of 102 (page 3 of 3), most first:', '- 120× Thing 80 [demo:thing/80]: (12,64,-4) 120'])
    assert.equal((res.data as { items: unknown[] }).items.length, 102)
  })

  it("Filtering by name, only those under a number, and paging; with too many containers, or an old body that doesn't list a container fully, it says that the totals are incomplete", async ({ s }) => {
    // 50 kinds, each in a chest of its own, in amounts from 1 to 50
    s.game.handlers['world.containers'] = paged(Array.from({ length: 50 }, (_, n) => chest(n, [{ id: 'demo:thing', meta: n, name: `Thing ${n}`, count: n + 1 }], n === 0 ? { moreKinds: 3 } : {})))
    const few = (await s.run('list_stock', { below: 4 })).content.split('\n')
    assert.match(few[0]!, /: 50 kind\(s\) of item\. The game server did not list everything in 1 container\(s\) \(its mod is too old to list more than 60 kinds of a container\): what it left out is missing from these totals\. find_in_containers still finds a particular item\. 3 item\(s\) with fewer than 4, most first:$/)
    assert.deepEqual(few.slice(1), ['- 3× Thing 2 [demo:thing/2]: (2,64,0) 3', '- 2× Thing 1 [demo:thing/1]: (1,64,0) 2', '- 1× Thing 0 [demo:thing]: (0,64,0) 1'])
    // Filtering works by name and by id
    assert.match((await s.run('list_stock', { query: 'thing/49' })).content, /1 item\(s\) containing "thing\/49", most first:\n- 50× Thing 49 \[demo:thing\/49\]: \(49,64,0\) 50$/)
    assert.match((await s.run('list_stock', { query: 'THING 7' })).content, /1 item\(s\) containing "THING 7", most first:\n- 8× Thing 7 /)
    const page2 = (await s.run('list_stock', { page: 2 })).content.split('\n')
    assert.match(page2[0]!, /Items 41–50 of 50 \(page 2 of 2\), most first:$/)
    assert.equal(page2.length, 11)
    assert.equal((await s.run('list_stock', { page: 3 })).content, 'There is no page 3: 50 item(s), 2 page(s).')
    assert.match((await s.run('list_stock', { query: 'nothing-like-this' })).content, /None containing "nothing-like-this"\.$/)

    // 3100 containers: at most 3000 are read at a time, and it says that it isn't complete
    s.game.handlers['world.containers'] = paged(Array.from({ length: 3100 }, (_, n) => chest(n, [{ ...COAL, count: 1 }])))
    const many = await s.run('list_stock', {})
    assert.match(many.content, /Only 3000 of 3100 containers were read \(at most 3000 at a time\): the totals are not complete\. Use a smaller radius, or "at" where the storage is\./)
    assert.match(many.content, /\n- 3000× Coal \[minecraft:coal\]: /)
  })
})

describe('display names: what the server returns is called by its name in the local item table', () => {
  it("Items in the inventory and chests, machines and things in task results all get their Chinese names; blocks in the world are matched under the same id by the English name the server gives; what the item table doesn't have stays as it is", async () => {
    setFallbackLanguage('zho')
    const s = setup({ names: true })
    const status = s.game.handlers['bot.status']!
    s.game.handlers['bot.status'] = (p) => ({
      ...(status(p) as object),
      inventory: [
        { slot: 0, ...STEEL, count: 9 },
        // A name the server didn't translate
        { slot: 1, id: 'gregtech:gt.metaitem.01', meta: 17305, count: 3, name: 'gt.metaitem.01.17305.name' },
        { slot: 2, id: 'somemod:unknown', meta: 0, count: 1, name: 'Mystery Thing' },
        // A tool with a variant per material under the same id/meta: the item table has the name of only one of them
        // ("锤", in English Hammer)
        { slot: 3, id: 'gregtech:gt.metatool.01', meta: 12, count: 1, name: 'Steel Hammer', durability: 0.5 },
      ],
    })
    const mine = (await s.run('get_status')).content
    // The one in hand is another variant: the server's name is used and not the table's for that one (otherwise a
    // steel pickaxe would be called a pickaxe of another material)
    assert.match(mine, /Tools: 1× gregtech:gt\.metatool\.01\/12 "Steel Hammer" \(50% durability\)/)
    assert.match(mine, /9× gregtech:gt\.metaitem\.01\/11305 "钢锭"/)
    assert.match(mine, /3× gregtech:gt\.metaitem\.01\/17305 "钢板"/)
    assert.match(mine, /1× somemod:unknown "Mystery Thing"/)

    // Chest: the block's meta is its orientation and not the item's meta; the id plus the English name shows that it
    // is a "压缩箱子" (compressed chest)
    s.game.handlers['world.containers'] = paged([{ x: 1, y: 64, z: 1, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, usedSlots: 1, items: [{ ...STEEL, count: 64 }] }, chest(2), { x: 3, y: 64, z: 3, id: 'othermod:crate', name: 'Wooden Crate', slots: 9, usedSlots: 0, items: [] }])
    const boxes = (await s.run('list_containers')).content.split('\n')
    assert.equal(boxes[1], '- (1,64,1) 压缩箱子 [IronChest:BlockIronChest] 1/243 slots used: 64× gregtech:gt.metaitem.01/11305 "钢锭"')
    assert.equal(boxes[2], '- (2,64,0) 箱子 [minecraft:chest] 0/27 slots used: empty')
    assert.equal(boxes[3], '- (3,64,3) Wooden Crate [othermod:crate] 0/9 slots used: empty')
    assert.match((await s.run('list_stock')).content, /\n- 64× 钢锭 \[gregtech:gt\.metaitem\.01\/11305\]: \(1,64,1\) 64$/)

    // The data a program gets has the display names too (with the English original in en), so nothing has to be
    // translated after counting
    const data = (await s.run('list_containers')).data as { containers: { name: string; en?: string; items: { name: string; en?: string; id: string }[] }[] }
    assert.deepEqual(data.containers.map((c) => [c.name, c.en]), [['压缩箱子', 'Compressed Chest'], ['箱子', 'Chest'], ['Wooden Crate', undefined]])
    assert.deepEqual(data.containers[0]!.items, [{ id: 'gregtech:gt.metaitem.01/11305', name: '钢锭', en: 'Steel Ingot', count: 64 }])
    const stock = (await s.run('list_stock')).data as { items: { name: string; en?: string }[] }
    assert.deepEqual([stock.items[0]!.name, stock.items[0]!.en], ['钢锭', 'Steel Ingot'])
    const mine2 = (await s.run('get_status')).data as { inventory: { slot: number; name: string; en?: string }[] }
    // What the item table doesn't have stays as it is; another variant under the same id/meta doesn't get the name of
    // the one in the table
    assert.deepEqual(mine2.inventory.map((i) => [i.name, i.en]), [['钢锭', 'Steel Ingot'], ['钢板', undefined], ['Mystery Thing', undefined], ['Steel Hammer', undefined]])

    s.game.handlers['world.machines'] = () => ({ machines: [{ x: 16, y: 64, z: -4, name: 'Basic Bending Machine', id: 'gregtech:gt.blockmachines', meta: 221, recipes: 'Bending Machine', recipeKey: 'gt.recipe.metalbender', tier: 'LV', active: false, storedEU: 5000, dist: 6 }], total: 1 })
    assert.match((await s.run('find_machines')).content, /\n- \(16,64,-4\) "基础卷板机": runs Bending Machine recipes, tier LV, has power \(5000 EU stored\), idle, 6 blocks away$/)
  })
})

describe('display names: places with only an English name, or only an id', () => {
  /**
   * A small item table: chests have another entry of the same name for "any meta" (in the real item table everything
   * a recipe refers to has one), and pipes and machines are GregTech's.
   */
  function names() {
    const s = setup()
    const dir = tmpDir()
    const items = [
      { id: 'minecraft:chest', meta: 0, name: '箱子', en: 'Chest' },
      { id: 'minecraft:chest', meta: 32767, name: '箱子', en: 'Chest' },
      { id: 'avaritiaddons:CompressedChest', meta: 0, name: '压缩箱子', en: 'Compressed Chest' },
      { id: 'gregtech:gt.blockmachines', meta: 5602, name: '黄铜物品管道', en: 'Brass Item Pipe' },
      { id: 'gregtech:gt.blockmachines', meta: 282, name: '进阶压模机', en: 'Advanced Extruder' },
      { id: 'gregtech:gt.metaitem.01', meta: 11305, name: '钢锭', en: 'Steel Ingot' },
      // Two mods each have a thing called Hopper in English with different Chinese names: the English name alone
      // doesn't show which it is, so neither is assumed
      { id: 'minecraft:hopper', meta: 0, name: '漏斗', en: 'Hopper' },
      { id: 'othermod:hopper', meta: 0, name: '料斗', en: 'Hopper' },
    ]
    writePackdata(dir.dir, { items })
    useLocalNames(openPackData(dir.dir).items)
    return s
  }

  it("Chests, attached pipes, the chest an output bus pushes into, and the containers and machines things are in: where the body gave only an English name, it becomes the item table's display name; what can't be recognized for certain stays as it is", async () => {
    const s = names()
    s.game.handlers['world.containers'] = paged([chest(1, [], { attached: [{ x: 1, y: 65, z: 0, name: 'Brass Item Pipe', kind: 'item pipe' }, { x: 2, y: 64, z: 0, name: 'Hopper', kind: 'hopper' }] })])
    assert.equal((await s.run('list_containers')).content.split('\n')[1], '- (1,64,0) Chest [minecraft:chest] 0/27 slots used (AUTOMATED: Brass Item Pipe at (1,65,0), Hopper at (2,64,0) feeds or drains it): empty')

    // Like the body, sees only what is within radius blocks around the center (without a range it is the whole base,
    // asked about in several parts, of which only one sees these two places)
    s.game.handlers['world.stock'] = (p) => Math.max(Math.abs(5 - Number(p.x)), Math.abs(64 - Number(p.y)), Math.abs(5 - Number(p.z))) > Number(p.radius) ? { containersLookedInto: 0, items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, total: 0, places: [] }] } : ({
      containersLookedInto: 3,
      items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, total: 9, places: [{ x: 5, y: 64, z: 5, container: 'Compressed Chest', count: 8 }, { x: 6, y: 64, z: 5, container: 'Advanced Extruder', count: 1 }] }],
    })
    assert.deepEqual((await s.run('find_in_containers', { items: ['gregtech:gt.metaitem.01/11305'] })).content.split('\n').slice(1), [
      '- gregtech:gt.metaitem.01/11305 "Steel Ingot": 9 in total',
      '  - (5,64,5) Compressed Chest: 8',
      '  - (6,64,5) Advanced Extruder: 1',
    ])

    s.game.handlers['world.machines'] = () => ({
      machines: [{ x: 0, y: 64, z: 0, name: 'Advanced Extruder', id: 'gregtech:gt.blockmachines', meta: 282, kind: 'multiblock', formed: true, recipes: 'Extruder', active: false, outputBuses: [{ x: 1, y: 64, z: 0, kind: 'output bus', slots: 4, usedSlots: 0, passesTo: [{ x: 1, y: 64, z: 1, name: 'Chest' }] }], dist: 2 }],
      total: 1,
    })
    const machines = (await s.run('find_machines')).content.split('\n')
    assert.match(machines[1]!, /^- \(0,64,0\) "Advanced Extruder": /)
    assert.equal(machines[2], '    output bus (1,64,0), 0/4 slots used, keeps nothing: pushes into Chest at (1,64,1)')
  })

  it('Things that have only an id in task results and failure details get their display names: what a withdrawal is missing, and in task parameters', async () => {
    const s = names()
    s.game.handlers['task.list'] = () => ({
      active: { id: 't3', type: 'withdraw', state: 'running', params: { type: 'withdraw', container: { x: 1, y: 64, z: 1 }, items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 5 }] } },
      queue: [],
      recent: [{ id: 't2', type: 'withdraw', state: 'done', finishedAt: 100, result: { moved: 2, missing: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 3 }] } }],
    })
    const lines = (await s.run('task_status')).content.split('\n')
    assert.equal(lines[0], 'Running: t3 withdraw [running] params={"type":"withdraw","container":{"x":1,"y":64,"z":1},"items":[{"id":"gregtech:gt.metaitem.01","meta":11305,"count":5,"name":"Steel Ingot"}]}')
    assert.equal(lines.at(-1), '- t2 withdraw [done] result={"moved":2,"missing":[{"id":"gregtech:gt.metaitem.01","meta":11305,"count":3,"name":"Steel Ingot"}]}')
    // The sentence seen when woken by the end of a task is the same
    const ev = fromBridgeEvent({ event: 'task.update', seq: 1, time: NOW, data: { bot: 'Alu', task: { id: 't2', type: 'withdraw', state: 'done', result: { moved: 2, missing: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 3 }] } } } }, 'Alu', NOW)!
    assert.match(eventLine(ev, NOW), /Task t2 \(withdraw\) finished\. Result: \{"moved":2,"missing":\[\{"id":"gregtech:gt\.metaitem\.01","meta":11305,"count":3,"name":"Steel Ingot"\}\]\}$/)
  })
})

describe('the owner points and speaks', () => {
  const VIEW = {
    dim: 0,
    pos: { x: -512.4, y: 69, z: 93.7 },
    block: { x: -513, y: 69, z: 93 },
    yaw: -171.2,
    pitch: 12.5,
    facing: 'north',
    lookingAt: { x: -509, y: 69, z: 90, id: 'IronChest:BlockIronChest', meta: 3, name: 'Compressed Chest', kind: 'container', side: 'west', dist: 4.2 },
    ahead: [
      { x: -509, y: 69, z: 90, id: 'IronChest:BlockIronChest', meta: 3, name: 'Compressed Chest', kind: 'container', dist: 4.2 },
      { x: -517, y: 71, z: 85, id: 'IronChest:BlockIronChest', meta: 3, name: 'Compressed Chest', kind: 'container', dist: 7.9, attached: [{ x: -516, y: 71, z: 85, name: 'Brass Item Pipe', kind: 'item pipe' }] },
      { x: -511, y: 71, z: 86, id: 'StorageDrawers:controller', meta: 2, name: 'Drawer Controller', kind: 'drawer_controller', dist: 8.1 },
    ],
  }

  it('Chat and whisper events carry where the speaker stands, which way they face, what they point at and what is in front of them; the line in the message for the model says where they stood, in which dimension, and what they pointed at', () => {
    setup({ names: true })
    const ev = fromBridgeEvent({ event: 'chat', seq: 1, time: NOW, data: { player: '阿露', uuid: 'u', message: 'Alu move everything under 128 in the drawers into this chest', isBot: false, speaker: VIEW } }, 'Alu', NOW)!
    assert.deepEqual(eventLine(ev, NOW).split('\n').slice(1), [
      '  (阿露 standing at (-513,69,93) in overworld (dim 0), pointing at Compressed Chest (-509,69,90) [container])',
    ])
    // The event itself still holds the whole view
    assert.deepEqual(ev.type === 'chat' ? ev.speaker : undefined, VIEW)
    const whisper = fromBridgeEvent({ event: 'whisper', seq: 2, time: NOW, data: { bot: 'Alu', from: 'Steve', message: 'Look here', speaker: { block: { x: 1, y: 64, z: 2 }, facing: 'up' } } }, 'Alu', NOW)!
    assert.match(eventLine(whisper, NOW), /Steve whispers to you: Look here\n {2}\(Steve standing at \(1,64,2\)\)$/)
    // An old body has no speaker: just the sentence itself
    const plain = fromBridgeEvent({ event: 'chat', seq: 3, time: NOW, data: { player: 'Steve', uuid: 'u', message: 'Are you there', isBot: false } }, 'Alu', NOW)!
    assert.match(eventLine(plain, NOW), /Steve says: Are you there$/)
  })

  it('The message the model sees when woken says where the speaker stood and what they pointed at (without facing or nearby containers ahead); full surroundings come from inspect_entity', async () => {
    const h = makeAgent()
    h.game.handlers['world.player'] = () => ({ name: 'Steve', isBot: false, ...VIEW })
    h.talk.enqueue(reply('', [{ id: 'who', name: 'inspect_entity', input: { player: 'Steve' } }]), reply(''))
    h.agent.handleBridgeEvent({ event: 'chat', seq: 1, time: Date.now(), data: { player: 'Steve', uuid: 'u', message: 'Alu what is in this chest', isBot: false, speaker: VIEW } })
    await h.agent.whenIdle()
    assert.match(h.talk.lastUserText(0), /Steve says: Alu what is in this chest\n {2}\(Steve standing at \(-513,69,93\) in overworld \(dim 0\), pointing at Compressed Chest \(-509,69,90\) \[container\]\)\n/)
    assert.doesNotMatch(h.talk.lastUserText(0), /facing north|Drawer Controller/)
    const pointed = h.talk.requests[1]!.messages.at(-1)!.content.find((p) => p.type === 'tool_result' && p.toolCallId === 'who')!
    assert.deepEqual((pointed.type === 'tool_result' ? pointed.content : '').split('\n').slice(0, 3), [
      'Steve is in overworld (dim 0) at (-513,69,93), facing north.',
      'Crosshair on: Compressed Chest at (-509,69,90) (container), 4 blocks from them.',
      'Containers in front of them, most directly ahead first:',
    ])
    void chat
  })

  it('inspect_entity looks up at any time where a player stands, which way they face, what they point at and which containers are in front of them; not online and an old body each have their explanation', async () => {
    const s = setup({ names: true })
    s.game.handlers['world.player'] = (p) => {
      if (p.name !== 'Steve') throw new BridgeError('not_found', `player ${String(p.name)} is not online`)
      return { name: 'Steve', isBot: false, ...VIEW }
    }
    const res = await s.run('inspect_entity', { player: 'Steve' })
    assert.deepEqual(res.content.split('\n'), [
      'Steve is in overworld (dim 0) at (-513,69,93), facing north.',
      'Crosshair on: Compressed Chest at (-509,69,90) (container), 4 blocks from them.',
      'Containers in front of them, most directly ahead first:',
      '- Compressed Chest at (-517,71,85) (container), 8 blocks from them; AUTOMATED: Brass Item Pipe at (-516,71,85) feeds or drains it',
      '- Drawer Controller at (-511,71,86) (drawer controller), 8 blocks from them',
    ])
    assert.deepEqual(s.game.callsOf('world.player'), [{ name: 'Steve' }])
    // Not online: falls back to the list of who is online and says so
    assert.equal(await fails(s.run('inspect_entity', { player: 'Nobody' })), 'Nobody is not online. Online now: Steve')
    // An old body has no world.player: only the position is told
    delete s.game.handlers['world.player']
    assert.equal((await s.run('inspect_entity', { player: 'steve' })).content, 'Steve is in overworld (dim 0) at (12,64,3).')
  })
})

describe('general screen actions: open, look at the slots, click, close', () => {
  const STEEL_INGOT = { id: 'gregtech:gt.metaitem.01', meta: 11305, name: 'Steel Ingot' }
  const STEEL_PLATE = { id: 'gregtech:gt.metaitem.01', meta: 17305, name: 'Steel Plate' }
  /**
   * The GUI of a machine the body doesn't know: two input slots, an output slot, a circuit slot for display only; two
   * things in its own inventory.
   */
  const screen = (more: Record<string, unknown> = {}) => ({
    open: true,
    screen: 'Alloy Furnace',
    slotCount: 40,
    slots: [
      { slot: 0, item: { ...STEEL_INGOT, count: 4 } },
      { slot: 1 },
      { slot: 2, takesNothing: true, item: { ...STEEL_PLATE, count: 2 } },
      { slot: 3, ghost: true, item: { id: 'gregtech:gt.integrated_circuit', meta: 1, count: 1, name: 'Programmed Circuit' } },
      { slot: 13, own: true, item: { ...STEEL_INGOT, count: 60 } },
      { slot: 22, own: true, item: { ...COAL, count: 8 } },
    ],
    ...more,
  })

  it("What a screen looks like is clear: its own slots and your inventory's are listed separately, output slots and display-only slots are marked, what the cursor holds is said, and items have their display names; clicking a slot gives the body exactly left click, right click or Shift", async () => {
    const s = setup({ names: true })
    s.game.handlers['screen.open'] = () => screen()
    s.game.handlers['screen.look'] = () => screen()
    s.game.handlers['screen.click'] = () => screen({ cursor: { ...COAL, count: 8 } })
    s.game.handlers['screen.close'] = () => ({})
    const opened = await s.run('open_screen', { at: { x: 14, y: 64, z: -4 } })
    assert.deepEqual(s.game.callsOf('screen.open'), [{ bot: 'Alu', x: 14, y: 64, z: -4, walkMs: 4000, waitMs: 4000 }])
    assert.deepEqual(opened.content.split('\n'), [
      'Screen "Alloy Furnace" is open (40 slots in all).',
      'Its slots (4):',
      '- slot 0: 4× Steel Ingot [gregtech:gt.metaitem.01/11305]',
      '- slot 1: empty',
      '- slot 2 (OUTPUT: products appear here, nothing can be put in): 2× Steel Plate [gregtech:gt.metaitem.01/17305]',
      '- slot 3 (display only: nothing real in it, e.g. a programmed-circuit setting): 1× Programmed Circuit [gregtech:gt.integrated_circuit/1]',
      'Your own inventory (only the slots holding something):',
      '- slot 13: 60× Steel Ingot [gregtech:gt.metaitem.01/11305]',
      '- slot 22: 8× Coal [minecraft:coal]',
      'Nothing on your cursor.',
    ])
    // Without arguments: looks again at the GUI that is already open (without opening it again)
    assert.equal((await s.run('open_screen')).content, opened.content)
    assert.deepEqual([s.game.callsOf('screen.look'), s.game.callsOf('screen.open').length], [[{ bot: 'Alu' }], 1])
    // Clicking: left, right, with Shift held
    const picked = await s.run('click_slot', { slot: 22 })
    assert.equal(picked.content.split('\n').at(-1), 'On your cursor (picked up, not put down yet): 8× Coal [minecraft:coal]. Clicking a slot puts it down; closing the screen sends it back to your inventory.')
    await s.run('click_slot', { slot: 1, right: true })
    await s.run('click_slot', { slot: 13, shift: true })
    assert.deepEqual(s.game.callsOf('screen.click'), [{ bot: 'Alu', slot: 22 }, { bot: 'Alu', slot: 1, button: 1 }, { bot: 'Alu', slot: 13, shift: true }])
    assert.equal((await s.run('close_screen')).content, 'The screen is closed.')
    assert.deepEqual(s.game.callsOf('screen.close'), [{ bot: 'Alu' }])
    // Something carried (a backpack) can be opened too
    await s.run('open_screen', { item: 'Backpack:backpack' })
    assert.deepEqual(s.game.callsOf('screen.open').at(-1), { bot: 'Alu', item: { id: 'Backpack:backpack', meta: 0 } })
  })

  it("When it can't be opened the reason is given; without a target it looks at the screen already open; an item can be opened in the context of clicking a block", async ({ s }) => {
    s.game.refuse('screen.open', 'busy', 'a task is running')
    assert.deepEqual(await s.run('open_screen', { at: { x: 1, y: 64, z: 1 } }), { content: 'A task of yours is still running: screens can only be used while you have no task. Wait for it to end (or cancel_task), then try again.', isError: true })
    s.game.refuse('screen.open', 'out_of_reach', 'the block at 1,64,1 is 9.2 blocks away')
    assert.equal((await s.run('open_screen', { at: { x: 1, y: 64, z: 1 } })).content, 'That block is out of reach (the block at 1,64,1 is 9.2 blocks away). Walk next to it first (go_to), then open it.')
    // Some GUIs appear only a moment after clicking; one that never appears means that there is no GUI
    // The GUI appears a moment late (common when opened with an item): open_screen looks a few more times by itself,
    // so one call brings the GUI back
    const late = [{ open: false }, { open: false }, { open: true, screen: 'Chisel', slotCount: 1, slots: [{ slot: 0, item: { id: 'minecraft:dirt', meta: 0, count: 64, name: 'Dirt' } }] }]
    s.game.handlers['screen.open'] = () => late.shift()!
    s.game.handlers['screen.look'] = () => late.shift() ?? { open: true, screen: 'Chisel', slotCount: 0, slots: [] }
    const calls = s.game.calls.length
    assert.match((await s.run('open_screen', { item: 'chisel:chisel' })).content, /^Screen "Chisel" is open \(1 slots in all\)\.\nIts slots \(1\):\n- slot 0: 64× /)
    assert.deepEqual(s.game.calls.slice(calls).map((c) => c.method), ['screen.open', 'screen.look', 'screen.look'])
    // It never appeared: says truthfully how long it waited, so that it doesn't look once more for nothing
    vi.useFakeTimers({ toFake: ['setTimeout'] }).setTimerTickMode('nextTimerAsync')
    onTestFinished(() => void vi.useRealTimers())
    s.game.handlers['screen.open'] = () => ({ open: false })
    s.game.handlers['screen.look'] = () => ({ open: false })
    assert.equal((await s.run('open_screen', { at: { x: 1, y: 64, z: 1 } })).content, 'No screen opened: after asking for it, it was looked for 8 more times over 1.6 s and none appeared. That block (or item) opens no screen this way.')
    assert.equal((await s.run('open_screen')).content, 'No screen is open right now.')
    s.game.handlers['screen.open'] = () => ({ open: true, screen: 'ContextualItem', slotCount: 0, slots: [] })
    assert.match((await s.run('open_screen', { at: { x: 1, y: 64, z: 1 }, item: 'Backpack:backpack' })).content, /^Screen "ContextualItem" is open/)
    assert.deepEqual(s.game.callsOf('screen.open').at(-1), { bot: 'Alu', x: 1, y: 64, z: 1, item: { id: 'Backpack:backpack', meta: 0 }, walkMs: 4000, waitMs: 4000 })
    assert.equal(s.game.callsOf('screen.open').length, 5)
    // Routines can call these three (when the same clicks have to be repeated many times); run_program, which only
    // computes without acting, can't
    for (const name of ['open_screen', 'click_slot', 'close_screen']) assert.deepEqual([ROUTINE_BLOCKED_TOOLS.includes(name), QUERY_TOOLS.includes(name)], [false, false], name)
  })
})

describe('ME terminal (Applied Energistics): treated as a container holding the whole network', () => {
  const BUS = 'appliedenergistics2:tile.BlockCableBus'
  const NET = '0:10,64,0'
  /** A terminal: the body lists what is stored in its network under items (with real amounts), without slots. */
  const terminal = (x: number, extra: Partial<ContainerInfo> = {}): ContainerInfo => ({ x, y: 64, z: -4, id: BUS, name: 'ME Terminal', kind: 'me_terminal', side: 'south', online: true, network: NET, items: [], ...extra })
  const STORED = [{ ...COAL, count: 70000 }, { ...STEEL, count: 12 }]

  it('list_containers: a terminal says which face it is on and that what is listed is in the network; another terminal of the same network points to it instead of saying "empty"; a dark terminal says that it can\'t be seen into', async ({ s }) => {
    s.game.handlers['world.containers'] = body([
      terminal(12, { kinds: 2, items: STORED }),
      terminal(14, { sameNetworkAs: { x: 12, y: 64, z: -4 } }),
      terminal(16, { online: false, network: undefined }),
    ])
    const res = await s.run('list_containers', {})
    assert.deepEqual(res.content.split('\n'), [
      'Within 16 blocks of you: 3 container(s).',
      `- (12,64,-4) ME Terminal [${BUS}] [ME terminal on the south face] (what its ME network stores, 2 kind(s); real counts): 70000× minecraft:coal "Coal", 12× gregtech:gt.metaitem.01/11305 "Steel Ingot"`,
      `- (14,64,-4) ME Terminal [${BUS}] [ME terminal on the south face]: the same ME network as the terminal at (12,64,-4); its contents are listed there`,
      `- (16,64,-4) ME Terminal [${BUS}] [ME terminal on the south face]: dark (its network has no power or no channel for it): nothing can be seen or taken through it`,
    ])
  })

  it('list_stock: a network counts only once and says that it is an ME network, taken from through the terminal; a dark terminal is said not to be in the totals', async ({ s }) => {
    s.game.handlers['world.containers'] = body([
      chest(11, [{ ...COAL, count: 2 }], { z: -4 }),
      terminal(12, { kinds: 2, items: STORED }),
      terminal(14, { sameNetworkAs: { x: 12, y: 64, z: -4 } }),
      terminal(16, { online: false, network: undefined }),
    ])
    const res = await s.run('list_stock', {})
    assert.deepEqual(res.content.split('\n'), [
      'Looked into 1 chest(s) and drawer(s) and 1 ME network(s) (through a terminal) within 16 blocks of you: 2 kind(s) of item. A place marked "ME network" is a terminal: withdraw_items with its position takes the item out of the network. 1 ME terminal(s) are dark (no power or no channel): what their network stores cannot be seen and is not in these totals. 2 item(s), most first:',
      '- 70002× Coal [minecraft:coal]: (12,64,-4) ME network 70000, (11,64,-4) 2',
      '- 12× Steel Ingot [gregtech:gt.metaitem.01/11305]: (12,64,-4) ME network 12',
    ])
  })

  it('When looking farther than the body can at once, split into blocks: with a terminal of the same network in each of two blocks, each comes with the things, and together they still count only once', async ({ s }) => {
    // The body is asked once per part, and in each the nearest terminal has the whole network's contents
    s.game.handlers['world.containers'] = body([terminal(12, { kinds: 2, items: STORED }), terminal(90, { kinds: 2, items: STORED })])
    const stock = await s.run('list_stock', { radius: 100 })
    assert.match(stock.content, /and 1 ME network\(s\) \(through a terminal\)/)
    assert.match(stock.content, /\n- 70000× Coal \[minecraft:coal\]: \(12,64,-4\) ME network 70000\n- 12× Steel Ingot /)
    await ok(s.run('list_containers', { radius: 100 }), /\n- \(90,64,-4\) ME Terminal .*: the same ME network as the terminal at \(12,64,-4\); its contents are listed there$/)
  })

  it("find_in_containers: when something is in an ME network it says which terminal to take it from; split into blocks, the same network isn't counted twice", async ({ s }) => {
    // Each part saw a terminal of this network (at different positions) and reported the whole network's numbers
    s.game.handlers['world.stock'] = (p) => ({
      items: [{ id: 'minecraft:coal', meta: 0, total: 70000, places: [{ x: Number(p.x ?? 10), y: 64, z: Number(p.z ?? -4), container: 'ME Terminal', kind: 'me_terminal', side: 'south', network: NET, count: 70000 }] }],
      containersLookedInto: 1,
    })
    const near = await s.run('find_in_containers', { items: ['minecraft:coal/0'], radius: 32 })
    assert.match(near.content, /\n- minecraft:coal[^\n]*: 70000 in total\n/)
    assert.match(near.content, /ME Terminal \[ME network, through this terminal\]: 70000/)
    const wide = await s.run('find_in_containers', { items: ['minecraft:coal/0'], radius: 100 })
    assert.ok(s.game.callsOf('world.stock').length > 2, 'split into blocks')
    assert.match(wide.content, /: 70000 in total/)
    assert.equal((wide.data as { items: { total: number; places: unknown[] }[] }).items[0]!.total, 70000)
    assert.equal((wide.data as { items: { total: number; places: unknown[] }[] }).items[0]!.places.length, 1)
  })

  it('A network with more kinds than the body gives at once: it says that only this many are listed, and not that the body is too old', async ({ s }) => {
    s.game.handlers['world.containers'] = body([terminal(12, { kinds: 2300, items: STORED, moreKinds: 2298 })])
    const res = await s.run('list_stock', {})
    assert.match(res.content, /An ME network holding more than 2000 kinds is counted only as far as that: find_in_containers still finds any particular item in it\./)
    assert.doesNotMatch(res.content, /too old/)
  })
})

describe('bulk storage and shared inventories: counted by the real amounts', () => {
  // A GregTech super chest: the contents are in a counter inside, and the slots show only input, output and a copy
  // for display; the body reports it as deep_storage with the real amount
  const superChest = (n: number, count: number): ContainerInfo => ({ x: n, y: 64, z: 0, id: 'gregtech:gt.blockmachines', name: '超级箱 I', kind: 'deep_storage', capacity: 4000000, slots: 1, usedSlots: 1, items: [{ ...STEEL, count }] })
  // Ender chests with the same owner and color: several blocks open the same inventory
  const ender = (n: number, items: ContainerInfo['items']): ContainerInfo => ({ x: n, y: 64, z: 0, id: 'EnderStorage:enderChest', name: 'Ender Chest', slots: 27, usedSlots: items?.length ?? 0, items, shared: 'ender:global/1911' })

  it('list_stock counts a super chest as storage with its real amount; ender chests of the same color count only once', async ({ s }) => {
    s.game.handlers['world.containers'] = paged([superChest(0, 10000), ender(1, [{ ...COAL, count: 30 }]), ender(2, [{ ...COAL, count: 30 }]), chest(3, [{ ...COAL, count: 5 }])])
    const res = await s.run('list_stock', { radius: 32 })
    assert.deepEqual(res.content.split('\n'), [
      'Looked into 3 chest(s) and drawer(s) within 32 blocks of you (1 linked container(s) left out: the same inventory as another one linked to them, counted there): 2 kind(s) of item. 2 item(s), most first:',
      '- 10000× Steel Ingot [gregtech:gt.metaitem.01/11305]: (0,64,0) bulk storage 10000',
      '- 35× Coal [minecraft:coal]: (1,64,0) 30, (3,64,0) 5',
    ])
  })

  it("list_containers gives a super chest's real amount and capacity, and says that an ender chest is the same one as those of its color", async ({ s }) => {
    s.game.handlers['world.containers'] = () => ({ containers: [superChest(0, 10000), ender(1, [{ ...COAL, count: 30 }])], total: 2 })
    const listed = (await s.run('list_containers')).content.split('\n')
    assert.equal(listed[1], '- (0,64,0) 超级箱 I [gregtech:gt.blockmachines] [bulk storage] 1/1 slots used (holds one kind of item in bulk; real count, room for 4000000 in all): 10000× gregtech:gt.metaitem.01/11305 "Steel Ingot"')
    assert.equal(listed[2], '- (1,64,0) Ender Chest [EnderStorage:enderChest] 1/27 slots used (one inventory shared with the blocks linked to it, such as ender chests of the same colours or linked ender barrels: what it holds is counted once, at one of them): 30× minecraft:coal "Coal"')
  })

  it('When find_in_containers looks far and in blocks, the same ender chest inventory reported once in several blocks counts only once', async ({ s }) => {
    // There is an ender chest of the same color in every part: the body reports it once per part
    s.game.handlers['world.stock'] = (p) => ({
      containersLookedInto: 1,
      items: [{ ...STEEL, total: 30, places: [{ x: Number(p.x), y: 64, z: Number(p.z), container: 'Ender Chest', shared: 'ender:global/1911', count: 30 }] }],
    })
    const res = await s.run('find_in_containers', { items: [`${STEEL.id}/${STEEL.meta}`], radius: 128 })
    assert.ok(s.game.callsOf('world.stock').length > 1)
    assert.equal((res.data as StockResult).items![0]!.total, 30)
    assert.equal((res.data as StockResult).items![0]!.places!.length, 1)
  })

  it('When find_in_containers looks in blocks, every block tells the body the whole area they cover together: a container a storage bus faces counts only once in other blocks too', async ({ s }) => {
    s.game.handlers['world.stock'] = () => ({ containersLookedInto: 0, items: [{ ...STEEL, total: 0, places: [] }] })
    await s.run('find_in_containers', { items: [`${STEEL.id}/${STEEL.meta}`], radius: 128, at: { x: 0, y: 64, z: 0 } })
    const calls = s.game.callsOf('world.stock') as { x: number; y: number; z: number; radius: number; areas?: { x1: number; y1: number; z1: number; x2: number; y2: number; z2: number }[] }[]
    assert.ok(calls.length > 1)
    const area = calls[0]!.areas
    assert.equal(area?.length, 1)
    for (const c of calls) {
      assert.deepEqual(c.areas, area)
      // Each part is within the whole
      const a = area![0]!
      assert.ok(c.x - c.radius >= a.x1 && c.x + c.radius <= a.x2 && c.z - c.radius >= a.z1 && c.z + c.radius <= a.z2)
    }
    assert.ok(area![0]!.x1 <= -128 && area![0]!.x2 >= 128)
  })

  it('When list_stock reads in blocks, every block tells the body the whole area they cover together', async ({ s }) => {
    s.game.handlers['world.containers'] = () => ({ containers: [], total: 0, offset: 0 })
    await s.run('list_stock', { radius: 64, at: { x: 0, y: 64, z: 0 } })
    const calls = s.game.callsOf('world.containers') as { areas?: { x1: number; x2: number }[] }[]
    assert.ok(calls.length > 1)
    for (const c of calls) {
      assert.equal(c.areas?.length, 1)
      assert.ok(c.areas![0]!.x1 <= -64 && c.areas![0]!.x2 >= 64)
    }
  })

  it('Putting together: of places with the same key only the first stays, and the number of duplicates is in dropped (the same for me:, shared: and positions)', () => {
    const me = (network: string, count: number, extra: Partial<StockPlace> = {}): StockPlace => ({ x: 0, y: 64, z: 0, kind: 'me_terminal', network, count, ...extra })
    const total = (r: { places: StockPlace[] }): number => r.places.reduce((n, p) => n + p.count, 0)
    // The same network reported once in each of two parts
    const nets = mergeStockPlaces([[me('A', 30)], [me('A', 30, { x: 9 })], [me('B', 5)]])
    assert.equal(total(nets), 35)
    assert.equal(nets.dropped, 30)
    // The same shared inventory
    const ender: StockPlace = { x: 1, y: 64, z: 0, container: 'Ender Chest', shared: 'ender:global/1911', count: 100 }
    const shared = mergeStockPlaces([[ender], [{ ...ender, x: 7 }]])
    assert.equal(shared.places.length, 1)
    assert.equal(shared.places[0]!.x, 1)
    assert.equal(shared.dropped, 100)
    // The same position, read by the areas of both parts (with the covers on its sides, which have keys of their own)
    const chestAt: StockPlace = { x: 3, y: 64, z: 0, container: 'Chest', count: 40 }
    const cover: StockPlace = { ...chestAt, kind: 'cover', side: 'north', cover: 'Slot', count: 8 }
    const pos = mergeStockPlaces([[chestAt, cover], [chestAt, cover]])
    assert.equal(total(pos), 48)
    assert.equal(pos.dropped, 48)
  })

  it('Putting together: the readBy of the one that stays is the union of all their readBy', () => {
    const at = (readBy?: string[]): StockPlace => ({ x: 3, y: 64, z: 0, container: 'Chest', count: 40, ...(readBy ? { readBy } : {}) })
    const merged = mergeStockPlaces([[at(['A'])], [at(['B', 'A'])], [at()]])
    assert.equal(merged.places.length, 1)
    assert.deepEqual(merged.places[0]!.readBy, ['A', 'B'])
    assert.equal(merged.dropped, 80)
  })

  it('find_in_containers in blocks: an ender chest reported once in the network and once in another block counts only once put together', async ({ s }) => {
    // The first part has the network's own 30 and the ender chest its bus faces (out of range, with readBy), and the
    // other part the same ender chest (within its range)
    s.game.handlers['world.stock'] = (p) => {
      const first = s.game.callsOf('world.stock').length === 1
      const ender = (x: number): StockPlace => ({ x, y: 64, z: 0, container: 'Ender Chest', shared: 'ender:global/1911', count: 100, readBy: ['0:1,2,3'] })
      return first
        ? { containersLookedInto: 2, items: [{ ...STEEL, total: 130, places: [{ x: Number(p.x), y: 64, z: Number(p.z), container: 'ME Terminal', kind: 'me_terminal', network: '0:1,2,3', count: 30 }, ender(500)] }] }
        : Number(p.x) > 0 && Number(p.z) > 0 && Number(p.y) < 100
          ? { containersLookedInto: 1, items: [{ ...STEEL, total: 100, places: [ender(40)] }] }
          : { containersLookedInto: 0, items: [{ ...STEEL, total: 0, places: [] }] }
    }
    const res = await s.run('find_in_containers', { items: [`${STEEL.id}/${STEEL.meta}`], radius: 128, at: { x: 0, y: 64, z: 0 } })
    const item = (res.data as StockResult).items![0]!
    assert.equal(item.total, 130)
    assert.deepEqual(item.places!.map((p) => p.count).sort((a, b) => a - b), [30, 100])
  })

  it("find_in_containers: a network read through an interface: it says through which network's terminal it was read", async ({ s }) => {
    s.game.handlers['world.stock'] = () => ({ containersLookedInto: 1, items: [{ ...STEEL, total: 100, places: [{ x: 5, y: 64, z: 0, container: 'ME Terminal', kind: 'me_terminal', network: 'B', through: 'A', count: 100 }] }] })
    await ok(s.run('find_in_containers', { items: [`${STEEL.id}/${STEEL.meta}`], radius: 16 }), /\(5,64,0\) ME Terminal \[ME network B, through this terminal\]: 100/)
  })

  it('list_stock: whichever one of a shared inventory has a hopper attached, the whole of it counts as automated, no matter which is listed first', async ({ s }) => {
    const hopper = [{ x: 2, y: 65, z: 0, name: 'Hopper', kind: 'hopper' }]
    s.game.handlers['world.containers'] = paged([ender(1, [{ ...COAL, count: 30 }]), { ...ender(2, [{ ...COAL, count: 30 }]), attached: hopper }])
    await ok(s.run('list_stock', { radius: 32 }), /- 30× Coal \[minecraft:coal\]: \(1,64,0\) AUTOMATED 30 \(30 of them in automated containers\)/)
  })

  const terminalOf = (x: number, network: string, items: ContainerInfo['items'], extra: Partial<ContainerInfo> = {}): ContainerInfo => ({ x, y: 64, z: 0, id: 'appliedenergistics2:tile.BlockCableBus', name: 'ME Terminal', kind: 'me_terminal', side: 'north', online: true, network, items, ...extra })

  it("list_stock: an ME terminal counts only what is in the network's own storage (own), and a super chest its bus faces counts as a super chest", async ({ s }) => {
    // The network lists 10500, of which 10000 are in the super chest seen by a storage bus
    s.game.handlers['world.containers'] = paged([{ ...superChest(0, 10000), readBy: ['A'] }, terminalOf(5, 'A', [{ ...STEEL, count: 10500, own: 500 }])])
    await ok(s.run('list_stock', { radius: 32 }), /^- 10500× Steel Ingot .*: \(0,64,0\) bulk storage 10000, \(5,64,0\) ME network 500$/m)
    const listed = (await s.run('list_containers')).content
    assert.match(listed, /part of it sits in the chests, drawers, barrels or other networks its storage buses read/)
    assert.match(listed, /an ME network's storage bus faces it \(A\)/)
  })

  it("list_stock: without own, everything in a terminal counts as the network's own", async ({ s }) => {
    s.game.handlers['world.containers'] = paged([terminalOf(5, 'A', [{ ...COAL, count: 130 }])])
    await ok(s.run('list_stock', { radius: 32 }), /^- 130× Coal \[minecraft:coal\]: \(5,64,0\) ME network 130$/m)
  })

  it('list_stock: a network read through an interface (me_network) counts only once: when its terminal is listed in another block too, the first stays', async ({ s }) => {
    const reached: ContainerInfo = { x: 5, y: 64, z: 0, id: 'appliedenergistics2:tile.BlockCableBus', name: 'ME Terminal', kind: 'me_network', network: 'B', through: 'A', items: [{ ...COAL, count: 100 }] }
    const a = terminalOf(5, 'A', [{ ...COAL, count: 130, own: 30 }])
    const b = terminalOf(90, 'B', [{ ...COAL, count: 100 }])
    s.game.handlers['world.containers'] = paged([a, reached, b])
    await ok(s.run('list_stock', { radius: 32 }), /^- 130× Coal \[minecraft:coal\]: \(5,64,0\) ME network 100, \(5,64,0\) ME network 30$/m)
    assert.match((await s.run('list_containers')).content, /ME network B, reached through an interface by the network of the terminal at \(5,64,0\); withdraw there/)
  })

  it('list_stock in blocks: a network read through an interface and the terminal that read it are at the same position, and both stay', async ({ s }) => {
    // Only in the first part: A's terminal (30 of its own) and B read through A (100, with no terminal here), with
    // entries at the same position; B in turn reads C (20)
    const reached = (network: string, count: number): ContainerInfo => ({ x: 5, y: 64, z: 0, id: 'appliedenergistics2:tile.BlockCableBus', name: 'ME network', kind: 'me_network', network, through: 'A', items: [{ ...COAL, count }] })
    s.game.handlers['world.containers'] = (p) => {
      const first = s.game.callsOf('world.containers').filter((c) => (c as { offset?: number }).offset === 0).length === 1
      const all = first ? [terminalOf(5, 'A', [{ ...COAL, count: 150, own: 30 }]), reached('B', 100), reached('C', 20)] : []
      const offset = Number(p.offset ?? 0)
      return { containers: all.slice(offset), total: all.length, offset }
    }
    await ok(s.run('list_stock', { radius: 64, at: { x: 0, y: 64, z: 0 } }), /^- 150× Coal \[minecraft:coal\]: /m)
  })

  it("list_containers in blocks: a chest outside the range that several blocks report, and a network that already has a terminal, are listed only once, and it isn't said that not everything was read", async ({ s }) => {
    // Each part reports the same chest out of range; the first has B's terminal, the second reads B through A
    // (me_network)
    const far = chest(500, [{ ...COAL, count: 10 }], { readBy: ['B'], outOfRange: true })
    const reachedB: ContainerInfo = { x: 40, y: 64, z: 0, id: 'appliedenergistics2:tile.BlockCableBus', name: 'ME network', kind: 'me_network', network: 'B', through: 'A', items: [{ ...COAL, count: 5 }] }
    s.game.handlers['world.containers'] = (p) => {
      const n = s.game.callsOf('world.containers').filter((c) => (c as { offset?: number }).offset === 0).length
      const all = n === 1 ? [terminalOf(-40, 'B', [{ ...COAL, count: 5 }]), far] : n === 2 ? [terminalOf(40, 'A', [{ ...COAL, count: 5, own: 0 }]), reachedB, far] : [far]
      const offset = Number(p.offset ?? 0)
      return { containers: all.slice(offset), total: all.length, offset }
    }
    const res = await ok(s.run('list_containers', { radius: 64, at: { x: 0, y: 64, z: 0 } }), without(/Only \d+ of the/), without(/reached through an interface/))
    assert.equal((res.match(/\(500,64,0\)/g) ?? []).length, 1)
  })

  it('A block in another dimension and one at the same position here are two places: neither merging world.stock nor reading in blocks makes them one', async () => {
    const here = { x: 1, y: 64, z: 0, container: 'Chest', count: 12 }
    const nether = { x: 1, y: 64, z: 0, container: 'Chest', count: 40, dim: -1, readBy: ['A'] }
    const merged = mergeStockPlaces([[here], [nether], [{ ...nether }]])
    assert.deepEqual(merged.places.map((p) => p.count), [12, 40])
    assert.equal(merged.dropped, 40)
    const s = setup()
    s.game.handlers['world.containers'] = paged([chest(1, [{ ...COAL, count: 12 }]), chest(1, [{ ...COAL, count: 40 }], { dim: -1, readBy: ['A'], outOfRange: true })])
    await ok(s.run('list_stock', { radius: 64, at: { x: 0, y: 64, z: 0 } }), /^- 52× Coal \[minecraft:coal\]: \(1,64,0\) in dim -1 40, \(1,64,0\) 12$/m)
  })

  it('list_containers radius 0: everything in a terminal is listed', async ({ s }) => {
    const many = Array.from({ length: 40 }, (_, k) => ({ id: `minecraft:item${k}`, meta: 0, name: `Item ${k}`, count: 100 - k }))
    s.game.handlers['world.containers'] = paged([terminalOf(5, 'A', many)])
    await ok(s.run('list_containers', { radius: 0, at: { x: 5, y: 64, z: 0 } }), /Item 39/, without(/more kinds/))
  })

  it('list_stock: a machine counts as storage only when an ME storage bus faces it', async ({ s }) => {
    const machine = (x: number, extra: Partial<ContainerInfo> = {}): ContainerInfo => ({ x, y: 64, z: 0, id: 'gregtech:gt.blockmachines', name: 'Output Bus', kind: 'machine', slots: 1, usedSlots: 1, items: [{ ...COAL, count: 64 }], ...extra })
    s.game.handlers['world.containers'] = paged([machine(1), machine(2, { readBy: ['A'] })])
    const res = await s.run('list_stock', { radius: 32 })
    assert.match(res.content, /^- 64× Coal \[minecraft:coal\]: \(2,64,0\) 64$/m)
    assert.match(res.content, /the own slots of 1 machine\(s\) and drawer controller\(s\) not counted/)
  })

  it('list_stock: the same block read in several blocks (the same position) counts only once, and the readBy are merged', async ({ s }) => {
    // The same chest in two answers: one with A's bus, one without
    s.game.handlers['world.containers'] = paged([chest(1, [{ ...COAL, count: 100 }], { readBy: ['A'] }), chest(1, [{ ...COAL, count: 100 }], { readBy: ['B'] })])
    await ok(s.run('list_stock', { radius: 32 }), /^- 100× Coal \[minecraft:coal\]: \(1,64,0\) 100$/m)
  })

  it('The same network read in blocks: every other terminal points to the one that comes with the things and not to one that was emptied', () => {
    const term = (x: number, extra: Partial<ContainerInfo>): ContainerInfo => ({ x, y: 64, z: 0, id: 'appliedenergistics2:tile.BlockCableBus', name: 'ME Terminal', kind: 'me_terminal', online: true, network: 'A', ...extra })
    // First part: 1 lists the contents; second part: 3 lists the contents, and 2 points to 3
    const out = oneListPerNetwork([term(1, { items: [{ ...COAL, count: 5 }] }), term(2, { items: [], sameNetworkAs: { x: 3, y: 64, z: 0 } }), term(3, { items: [{ ...COAL, count: 5 }] })])
    assert.equal(out[0]!.items!.length, 1)
    assert.deepEqual(out[1]!.sameNetworkAs, { x: 1, y: 64, z: 0 })
    assert.deepEqual(out[2]!.sameNetworkAs, { x: 1, y: 64, z: 0 })
    assert.equal(out[2]!.items!.length, 0)
  })

  it("list_containers: a drawer controller's slave block says which controller it is connected to", async ({ s }) => {
    const slave: ContainerInfo = { x: 4, y: 64, z: 0, id: 'StorageDrawers:controllerSlave', name: 'Controller Slave', kind: 'drawer_controller', slaveOf: { x: 5, y: 64, z: 0 }, slots: 0, usedSlots: 0, items: [] }
    s.game.handlers['world.containers'] = () => ({ containers: [slave], total: 1 })
    await ok(s.run('list_containers'), /opens the drawers of the controller at \(5,64,0\)/, without(/manages \? drawer/))
  })

})

describe('limit: how many entries a page of a list holds', () => {
  const things = (n: number) => Array.from({ length: n }, (_, k) => ({ id: 'demo:thing', meta: k, name: `Thing ${k}`, count: n - k }))

  it('list_stock: 40 items a page without it; with limit 15 a page holds 15, page 2 starts at item 16, and the pages are counted by 15', async ({ s }) => {
    s.game.handlers['world.containers'] = paged([chest(1, things(50))])
    const usual = (await s.run('list_stock')).content.split('\n')
    assert.match(usual[0]!, /Items 1–40 of 50 \(page 1 of 2\), most first:$/)
    assert.equal(usual.length, 41)
    const first = (await s.run('list_stock', { limit: 15 })).content.split('\n')
    assert.match(first[0]!, /Items 1–15 of 50 \(page 1 of 4\), most first:$/)
    assert.deepEqual([first.length, first[1], first.at(-1)], [16, '- 50× Thing 0 [demo:thing]: (1,64,0) 50', '- 36× Thing 14 [demo:thing/14]: (1,64,0) 36'])
    const second = (await s.run('list_stock', { limit: 15, page: 2 })).content.split('\n')
    assert.match(second[0]!, /Items 16–30 of 50 \(page 2 of 4\), most first:$/)
    assert.equal(second[1], '- 35× Thing 15 [demo:thing/15]: (1,64,0) 35')
    assert.match((await s.run('list_stock', { limit: 15, page: 4 })).content, /Items 46–50 of 50 \(page 4 of 4\), most first:\n/)
    assert.equal(await fails(s.run('list_stock', { limit: 15, page: 5 })), 'There is no page 5: 50 item(s), 4 page(s).')
    assert.equal(await fails(s.run('list_stock', { limit: 201 })), 'Invalid arguments for list_stock: limit must be <= 200')
    // The data a program gets is the whole table on every page
    assert.equal(((await s.run('list_stock', { limit: 15 })).data as { items: unknown[] }).items.length, 50)
  })

  it('list_stock: "query" is the text filter; a word under "contains" or "name" filters nothing', async ({ s }) => {
    s.game.handlers['world.containers'] = paged([chest(1, things(50))])
    assert.match((await s.run('list_stock', { query: 'thing 7' })).content, /1 item\(s\) containing "thing 7", most first:\n- 43× Thing 7 \[demo:thing\/7\]: \(1,64,0\) 43$/)
    for (const other of [{ contains: 'thing 7' }, { name: 'thing 7' }]) assert.match((await s.run('list_stock', other)).content, /Items 1–40 of 50 \(page 1 of 2\), most first:\n/)
  })

  it('list_drawers: 60 slots a page without it; with limit 25 the body is asked for 25 from where the page starts, and the pages are counted by 25', async ({ s }) => {
    const slots = Array.from({ length: 130 }, (_, n) => ({ x: n, y: 64, z: 0, slot: 0, ...COAL, count: n + 1, room: 10 }))
    s.game.handlers['world.drawers'] = (p) => ({ controller: { x: 9, y: 64, z: 0 }, drawers: 130, slotsTotal: 130, slotsUsed: 130, slots: slots.slice(Number(p.offset), Number(p.offset) + Number(p.limit)), total: slots.length, offset: Number(p.offset) })
    const at = { x: 9, y: 64, z: 0 }
    const usual = (await s.run('list_drawers', at)).content.split('\n')
    assert.deepEqual(s.game.callsOf('world.drawers').at(-1), { bot: 'Alu', ...at, offset: 0, limit: 60 })
    assert.match(usual[0]!, /These are slots 1–60 of 130 \(page 1 of 3\)\.$/)
    assert.equal(usual.length, 61)
    const second = (await s.run('list_drawers', { ...at, limit: 25, page: 2 })).content.split('\n')
    assert.deepEqual(s.game.callsOf('world.drawers').at(-1), { bot: 'Alu', ...at, offset: 25, limit: 25 })
    assert.match(second[0]!, /These are slots 26–50 of 130 \(page 2 of 6\)\.$/)
    assert.deepEqual([second.length, second[1]], [26, '- (25,64,0) slot 0: 26× Coal [minecraft:coal], room for 10 more'])
    assert.equal(await fails(s.run('list_drawers', { ...at, limit: 25, page: 7 })), 'There is no page 7: 130 slots, 6 page(s).')
    assert.equal(await fails(s.run('list_drawers', { ...at, limit: 201 })), 'Invalid arguments for list_drawers: limit must be <= 200')
  })

  it('list_containers: 20 containers a page without it; with limit 8 a page holds 8, page 2 starts at the ninth, and the pages are counted by 8', async ({ s }) => {
    // 30 chests in a row from where it stands, nearest first
    s.game.handlers['world.containers'] = body(Array.from({ length: 30 }, (_, n) => ({ ...chest(0, [{ ...COAL, count: n + 1 }]), x: 10 + n, y: 64, z: -4 })))
    const usual = (await s.run('list_containers', { radius: 32 })).content.split('\n')
    assert.equal(usual[0], 'Within 32 blocks of you: containers 1–20 of 30 (page 1 of 2), nearest first.')
    assert.equal(usual.length, 21)
    const second = (await s.run('list_containers', { radius: 32, limit: 8, page: 2 })).content.split('\n')
    assert.deepEqual(s.game.callsOf('world.containers').at(-1), { bot: 'Alu', radius: 32, offset: 8, limit: 8, kinds: 2000 })
    assert.equal(second[0], 'Within 32 blocks of you: containers 9–16 of 30 (page 2 of 4), nearest first.')
    assert.deepEqual([second.length, second[1]], [9, '- (18,64,-4) Chest [minecraft:chest] 1/27 slots used: 9× minecraft:coal "Coal"'])
    assert.equal(await fails(s.run('list_containers', { radius: 32, limit: 8, page: 5 })), 'There is no page 5: 30 container(s) within 32 blocks, 4 page(s).')
    assert.equal(await fails(s.run('list_containers', { radius: 32, limit: 101 })), 'Invalid arguments for list_containers: limit must be <= 100')
  })

  it('list_containers with radius 0: 60 kinds a page without it; with limit 25 the body is asked for 25 kinds from where the page starts, and the pages of kinds are counted by 25', async ({ s }) => {
    const BIG = { x: 12, y: 64, z: -4 }
    s.game.handlers['world.containers'] = body([{ ...BIG, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, usedSlots: 102, items: things(102) }])
    const usual = await s.run('list_containers', { at: BIG, radius: 0 })
    assert.deepEqual(s.game.callsOf('world.containers').at(-1), { ...BIG, dim: 0, radius: 0, offset: 0, limit: 20, kinds: 60 })
    assert.match(usual.content, /\nKinds 1 on, 60 a page: "page" 2 goes on/)
    const second = await s.run('list_containers', { at: BIG, radius: 0, limit: 25, page: 2 })
    assert.deepEqual(s.game.callsOf('world.containers').at(-1), { ...BIG, dim: 0, radius: 0, offset: 0, limit: 20, kinds: 25, kindsOffset: 25 })
    assert.match(second.content, /slots used: 77× demo:thing\/25 "Thing 25", /)
    assert.match(second.content, /\nKinds 26 on, 25 a page: "page" 3 goes on/)
    assert.equal(((second.data as { containers: { items: unknown[] }[] }).containers[0]!.items).length, 25)
    assert.equal(await fails(s.run('list_containers', { at: BIG, radius: 0, limit: 25, page: 6 })), 'There is no page 6 of its kinds: 102 kind(s), 5 page(s).')
  })
})
