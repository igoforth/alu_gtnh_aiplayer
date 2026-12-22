// Looking at storage and "pointing while speaking": containers listed page by page, every compartment managed by a
// drawer controller, a whole storage area as one stock table;
// where the speaker stands and what he points at; names from the server replaced with the local item table's display
// names.
// The entry points are the tools the model uses and the message the agent gives the model; the game is a fake server
// that answers by method name.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { eventLine, fromBridgeEvent } from '../src/agent/events.ts'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import type { ContainerInfo, StockPlace, StockResult } from '../src/bridge/protocol.ts'
import { loadPackData } from '../src/packdata/index.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { mergeStockPlaces, useLocalNames } from '../src/tools/format.ts'
import { ROUTINE_BLOCKED_TOOLS } from '../src/agent/routine.ts'
import { ALL_TOOLS, QUERY_TOOLS, runTool } from '../src/tools/index.ts'
import { oneListPerNetwork } from '../src/tools/storage.ts'
import type { ToolContext, ToolResult } from '../src/tools/index.ts'
import { DEFAULT_MANUALS_DIR, FakeGame, chat, makeAgent, reply } from './agent-harness.ts'
import { writeRecipeFixture } from './fixture-recipes.ts'
import { tmpDir } from './helpers.ts'

const NOW = 1_800_000_000_000

function setup(t: { onTestFinished(fn: () => void): void }, opts: { names?: boolean } = {}) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  if (opts.names) {
    writeRecipeFixture(tmp.dir)
    const packdata = loadPackData(tmp.dir)
    useLocalNames(packdata.items)
    t.onTestFinished(() => {
      useLocalNames(undefined)
      packdata.recipes?.close()
    })
  }
  const game = new FakeGame()
  const ctx: ToolContext = {
    botName: 'Alu',
    bridge: new BridgeApi(game),
    memory: new MemoryStore(tmp.dir, () => 300),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, `${tmp.dir}/manuals`),
    reminders: { add: (dueAt) => ({ id: 'r1', dueAt }) },
    hooks: {},
    now: () => NOW,
  }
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
 * at most kinds kinds per container (60 by default), with those not listed counted in moreKinds. A center of {bot} is
 * where it stands, (10,64,-4).
 */
function body(all: ContainerInfo[]) {
  return (p: Record<string, unknown>) => {
    const at = typeof p.bot === 'string' ? { x: 10, y: 64, z: -4 } : { x: Number(p.x), y: Number(p.y), z: Number(p.z) }
    const radius = Number(p.radius ?? 12)
    const kinds = Number(p.kinds ?? 60)
    const near = all.filter((c) => Math.max(Math.abs(c.x - at.x), Math.abs(c.y - at.y), Math.abs(c.z - at.z)) <= radius)
    const offset = Number(p.offset ?? 0)
    const listed = near.slice(offset, offset + Number(p.limit ?? 40)).map((c) => ((c.items ?? []).length > kinds ? { ...c, items: c.items!.slice(0, kinds), moreKinds: c.items!.length - kinds } : c))
    return { containers: listed, total: near.length, offset }
  }
}

describe('list_containers：容器一页一页列', () => {
  it('写明这是多少个里的第几到第几个；翻到下一页；没有那一页时说有几页', async (t) => {
    const s = setup(t)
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
    const beyond = await s.run('list_containers', { radius: 24, page: 4 })
    assert.deepEqual([beyond.isError, beyond.content], [true, 'There is no page 4: 45 container(s) within 24 blocks, 3 page(s).'])
    s.game.handlers['world.containers'] = paged([])
    // None nearby: that doesn't mean there are none elsewhere, so it reminds that another center can be given
    assert.equal((await s.run('list_containers')).content, 'No containers within 16 blocks of you. If it is at some other place (where your owner is, or a position they named), look around that place: give "at".')
  })

  it('一个 102 种东西的大箱子：一页列好几个容器时每个只列前 30 种，并写明怎么看全；以它为中心、radius 0 就把 102 种全列出来；程序拿到的 data 一直是全的', async (t) => {
    const s = setup(t)
    const BIG = { x: 12, y: 64, z: -4 }
    const things = Array.from({ length: 102 }, (_, n) => ({ id: 'demo:thing', meta: n, name: `Thing ${n}`, count: 200 - n }))
    s.game.handlers['world.containers'] = body([{ ...BIG, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, usedSlots: 102, items: things }, chest(14, [{ ...COAL, count: 5 }], { z: -4 })])

    // Two containers nearby: the large chest's line lists only the first 30 kinds and ends with how many more there
    // are and how to see them all
    const around = await s.run('list_containers')
    const lines = around.content.split('\n')
    assert.equal(lines.length, 4)
    assert.match(lines[1]!, /^- \(12,64,-4\) Compressed Chest \[IronChest:BlockIronChest\] 102\/243 slots used: 200× demo:thing "Thing 0", .*, 171× demo:thing\/29 "Thing 29", … and 72 more kinds$/)
    assert.equal(lines[3], 'Where a line ends in "… more kinds", the rest is not shown here: list_containers with "at" that container and radius 0 lists everything in it (in a program, r.data.containers has every kind).')
    // The body was asked for everything in each container, so a program gets all of it
    assert.equal((around.data as { containers: ContainerInfo[] }).containers[0]!.items!.length, 102)

    // Only this one: all 102 kinds
    const whole = await s.run('list_containers', { at: BIG, radius: 0 })
    assert.deepEqual(s.game.callsOf('world.containers').at(-1), { ...BIG, dim: 0, radius: 0, offset: 0, limit: 20, kinds: 2000 })
    const text = whole.content.split('\n')
    assert.equal(text.length, 2)
    assert.equal(text[0], 'Within 0 blocks of (12,64,-4): 1 container(s).')
    assert.equal(text[1]!.split(': ')[1]!.split(', ').length, 102)
    assert.match(text[1]!, /, 99× demo:thing\/101 "Thing 101"$/)
    assert.doesNotMatch(whole.content, /more kinds/)

    // The summary of the surroundings lists only three kinds per container and also says how to see a container in
    // full
    assert.match((await s.run('look_around')).content, /\nContainers \(2\), the 3 main kinds of each \(everything in one: list_containers with "at" it and radius 0\):\n- \(12,64,-4\) Compressed Chest [^\n]*, … and 99 more kinds\n/)

    // radius 0 needs to say which container; when there is none, says so truthfully
    assert.deepEqual(await s.run('list_containers', { radius: 0 }), { content: 'radius 0 looks at one container: give its position as "at".', isError: true })
    assert.equal((await s.run('list_containers', { at: { x: 40, y: 64, z: 40 }, radius: 0 })).content, 'There is no container at (40,64,40).')
  })

  it('接着漏斗、管道的容器标成 AUTOMATED；抽屉写明归哪个管理器管；抽屉管理器自己不装东西，指到库函数 list_drawers；老的身体没列全的种类如实说', async (t) => {
    const s = setup(t)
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
      'Where a line ends in "… more kinds", the rest is not shown here: list_containers with "at" that container and radius 0 lists everything in it (in a program, r.data.containers has every kind).',
    ])
    // An old body doesn't know "how many kinds to list per container": even for just this one only what it gives is
    // available, which is stated
    s.game.handlers['world.containers'] = paged([chest(3, [{ ...COAL, count: 1 }], { moreKinds: 7 })])
    assert.deepEqual((await s.run('list_containers', { at: { x: 3, y: 64, z: 0 }, radius: 0 })).content.split('\n').slice(1), [
      '- (3,64,0) Chest [minecraft:chest] 1/27 slots used: 1× minecraft:coal "Coal", … and 7 more kinds',
      'The game server did not list all of it (its mod is too old to list more than 60 kinds of a container). find_in_storage still finds a particular item in it.',
    ])
  })
})

describe('list_drawers：抽屉管理器管着的每一格', () => {
  it('每格是什么、真实数量、在哪个抽屉方块；below 只列少于某个数的；空格合成一句；翻页写明总数', async (t) => {
    const s = setup(t)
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
    assert.deepEqual(s.game.callsOf('world.drawers')[0], { x: 9, y: 64, z: 0, below: 128, offset: 0, limit: 60 })
    assert.deepEqual(low.content.split('\n'), [
      'The drawer controller at (9,64,0) manages 120 drawer block(s): 166 of 353 slots hold something. These are slots holding fewer than 128 1–2 of 54 (page 1 of 1).',
      '- (-515,70,86) slot 0: 4× Steel Ingot [gregtech:gt.metaitem.01/11305], room for 2044 more',
      '- (-516,69,91) slot 1: 100× Coal [minecraft:coal], room for 1948 more',
    ])
    // Programs get data (which routines rely on for moving things compartment by compartment)
    assert.deepEqual((low.data as { slots: unknown[] }).slots[0], { x: -515, y: 70, z: 86, slot: 0, ...STEEL, count: 4, room: 2044 })
    const all = (await s.run('list_drawers', { x: 9, y: 64, z: 0 })).content.split('\n')
    assert.equal(all[0], 'The drawer controller at (9,64,0) manages 120 drawer block(s): 166 of 353 slots hold something. 3 slots:')
    assert.equal(all[2], '- 2 empty slot(s) with no item set: (-516,69,91) slot 0, (-516,69,92) slot 1')
    s.game.handlers['world.drawers'] = () => ({ controller: { x: 9, y: 64, z: 0 }, drawers: 2, slotsTotal: 4, slotsUsed: 4, slots: [], total: 0, offset: 0 })
    assert.equal((await s.run('list_drawers', { x: 9, y: 64, z: 0, below: 10 })).content, 'The drawer controller at (9,64,0) manages 2 drawer block(s): 4 of 4 slots hold something. No slots holding fewer than 10.')
  })
})

describe('list_stock：一片仓库合成一张存货总表', () => {
  it('把范围里的箱子和抽屉一页页读全，按物品合计，多的在前，写明主要在哪；机器和抽屉管理器不算；自动化容器里的标出来', async (t) => {
    const s = setup(t)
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
    assert.deepEqual((res.data as { items: { id: string; count: number }[] }).items.map((i) => [i.id, i.count]), [['minecraft:coal', 5260], ['gregtech:gt.metaitem.01', 64]])
  })

  it('大箱子里的东西一样不落：一个箱子 102 种，存货总表里 102 种都在，没有“没列全”的话', async (t) => {
    const s = setup(t)
    const things = Array.from({ length: 102 }, (_, n) => ({ id: 'demo:thing', meta: n, name: `Thing ${n}`, count: 200 - n }))
    s.game.handlers['world.containers'] = body([{ x: 12, y: 64, z: -4, id: 'IronChest:BlockIronChest', name: 'Compressed Chest', slots: 243, usedSlots: 102, items: things }])
    const res = await s.run('list_stock', { page: 3 })
    assert.deepEqual(res.content.split('\n').slice(0, 2), ['Looked into 1 chest(s) and drawer(s) within 16 blocks of you: 102 kind(s) of item. Items 81–102 of 102 (page 3 of 3), most first:', '- 120× Thing 80 [demo:thing/80]: (12,64,-4) 120'])
    assert.equal((res.data as { items: unknown[] }).items.length, 102)
  })

  it('按名字筛、只看少于某个数的、翻页；容器太多、或者老的身体没把容器列全时说明总数不全', async (t) => {
    const s = setup(t)
    // 50 kinds, each in a chest of its own, in amounts from 1 to 50
    s.game.handlers['world.containers'] = paged(Array.from({ length: 50 }, (_, n) => chest(n, [{ id: 'demo:thing', meta: n, name: `Thing ${n}`, count: n + 1 }], n === 0 ? { moreKinds: 3 } : {})))
    const few = (await s.run('list_stock', { below: 4 })).content.split('\n')
    assert.match(few[0]!, /: 50 kind\(s\) of item\. The game server did not list everything in 1 container\(s\) \(its mod is too old to list more than 60 kinds of a container\): what it left out is missing from these totals\. find_in_storage still finds a particular item\. 3 item\(s\) with fewer than 4, most first:$/)
    assert.deepEqual(few.slice(1), ['- 3× Thing 2 [demo:thing/2]: (2,64,0) 3', '- 2× Thing 1 [demo:thing/1]: (1,64,0) 2', '- 1× Thing 0 [demo:thing]: (0,64,0) 1'])
    // Filtering works by name and by id
    assert.match((await s.run('list_stock', { contains: 'thing/49' })).content, /1 item\(s\) containing "thing\/49", most first:\n- 50× Thing 49 \[demo:thing\/49\]: \(49,64,0\) 50$/)
    assert.match((await s.run('list_stock', { contains: 'THING 7' })).content, /1 item\(s\) containing "THING 7", most first:\n- 8× Thing 7 /)
    const page2 = (await s.run('list_stock', { page: 2 })).content.split('\n')
    assert.match(page2[0]!, /Items 41–50 of 50 \(page 2 of 2\), most first:$/)
    assert.equal(page2.length, 11)
    assert.equal((await s.run('list_stock', { page: 3 })).content, 'There is no page 3: 50 item(s), 2 page(s).')
    assert.match((await s.run('list_stock', { contains: 'nothing-like-this' })).content, /None containing "nothing-like-this"\.$/)

    // 3100 containers: at most 3000 are read at a time, and it says that it isn't complete
    s.game.handlers['world.containers'] = paged(Array.from({ length: 3100 }, (_, n) => chest(n, [{ ...COAL, count: 1 }])))
    const many = await s.run('list_stock', {})
    assert.match(many.content, /Only 3000 of 3100 containers were read \(at most 3000 at a time\): the totals are not complete\. Use a smaller radius, or "at" where the storage is\./)
    assert.match(many.content, /\n- 3000× Coal \[minecraft:coal\]: /)
  })
})

describe('中文名：服务器回来的东西按本地物品表叫名字', () => {
  it('背包和箱子里的物品、机器、任务结果里的东西都用中文名；世界里的方块按服务器给的英文名在同一个 id 下对；物品表里没有的保持原样', async (t) => {
    const s = setup(t, { names: true })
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
    assert.deepEqual(data.containers[0]!.items, [{ ...STEEL, name: '钢锭', en: 'Steel Ingot', count: 64 }])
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

describe('中文名：只有英文名、或者只有 id 的地方', () => {
  /**
   * A small item table: chests have another entry of the same name for "any meta" (in the real item table everything
   * a recipe refers to has one), and pipes and machines are GregTech's.
   */
  function names(t: { onTestFinished(fn: () => void): void }) {
    const s = setup(t)
    const dir = tmpDir()
    t.onTestFinished(dir.cleanup)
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
    fs.writeFileSync(path.join(dir.dir, 'items.jsonl'), items.map((i) => JSON.stringify(i)).join('\n'))
    useLocalNames(loadPackData(dir.dir).items)
    t.onTestFinished(() => useLocalNames(undefined))
    return s
  }

  it('箱子、接着的管道、输出总线推往的箱子、东西所在的容器和机器：身体只给了英文名的，也换成物品表里的中文名；认不准的保持原样', async (t) => {
    const s = names(t)
    s.game.handlers['world.containers'] = paged([chest(1, [], { attached: [{ x: 1, y: 65, z: 0, name: 'Brass Item Pipe', kind: 'item pipe' }, { x: 2, y: 64, z: 0, name: 'Hopper', kind: 'hopper' }] })])
    assert.equal((await s.run('list_containers')).content.split('\n')[1], '- (1,64,0) 箱子 [minecraft:chest] 0/27 slots used (AUTOMATED: 黄铜物品管道 at (1,65,0), Hopper at (2,64,0) feeds or drains it): empty')

    // Like the body, sees only what is within radius blocks around the center (without a range it is the whole base,
    // asked about in several parts, of which only one sees these two places)
    s.game.handlers['world.stock'] = (p) => Math.max(Math.abs(5 - Number(p.x)), Math.abs(64 - Number(p.y)), Math.abs(5 - Number(p.z))) > Number(p.radius) ? { containersLookedInto: 0, items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, total: 0, places: [] }] } : ({
      containersLookedInto: 3,
      items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, total: 9, places: [{ x: 5, y: 64, z: 5, container: 'Compressed Chest', count: 8 }, { x: 6, y: 64, z: 5, container: 'Advanced Extruder', count: 1 }] }],
    })
    assert.deepEqual((await s.run('find_in_storage', { items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305 }] })).content.split('\n').slice(1), [
      '- gregtech:gt.metaitem.01/11305 "钢锭": 9 in total',
      '  - (5,64,5) 压缩箱子: 8',
      '  - (6,64,5) 进阶压模机: 1',
    ])

    s.game.handlers['world.machines'] = () => ({
      machines: [{ x: 0, y: 64, z: 0, name: 'Advanced Extruder', id: 'gregtech:gt.blockmachines', meta: 282, kind: 'multiblock', formed: true, recipes: 'Extruder', active: false, outputBuses: [{ x: 1, y: 64, z: 0, kind: 'output bus', slots: 4, usedSlots: 0, passesTo: [{ x: 1, y: 64, z: 1, name: 'Chest' }] }], dist: 2 }],
      total: 1,
    })
    const machines = (await s.run('find_machines')).content.split('\n')
    assert.match(machines[1]!, /^- \(0,64,0\) "进阶压模机": /)
    assert.equal(machines[2], '    output bus (1,64,0), 0/4 slots used, keeps nothing: pushes into 箱子 at (1,64,1)')
  })

  it('任务结果、失败详情里只带 id 的东西补上中文名：取货缺的、任务参数里的', async (t) => {
    const s = names(t)
    s.game.handlers['task.list'] = () => ({
      active: { id: 't3', type: 'withdraw', state: 'running', params: { type: 'withdraw', container: { x: 1, y: 64, z: 1 }, items: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 5 }] } },
      queue: [],
      recent: [{ id: 't2', type: 'withdraw', state: 'done', finishedAt: 100, result: { moved: 2, missing: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 3 }] } }],
    })
    const lines = (await s.run('task_status')).content.split('\n')
    assert.equal(lines[0], 'Running: t3 withdraw [running] params={"type":"withdraw","container":{"x":1,"y":64,"z":1},"items":[{"id":"gregtech:gt.metaitem.01","meta":11305,"count":5,"name":"钢锭"}]}')
    assert.equal(lines.at(-1), '- t2 withdraw [done] result={"moved":2,"missing":[{"id":"gregtech:gt.metaitem.01","meta":11305,"count":3,"name":"钢锭"}]}')
    // The sentence seen when woken by the end of a task is the same
    const ev = fromBridgeEvent({ event: 'task.update', seq: 1, time: NOW, data: { bot: 'Alu', task: { id: 't2', type: 'withdraw', state: 'done', result: { moved: 2, missing: [{ id: 'gregtech:gt.metaitem.01', meta: 11305, count: 3 }] } } } }, 'Alu', NOW)!
    assert.match(eventLine(ev, NOW), /任务 t2（withdraw）完成了。 结果：\{"moved":2,"missing":\[\{"id":"gregtech:gt\.metaitem\.01","meta":11305,"count":3,"name":"钢锭"\}\]\}$/)
  })
})

describe('主人指着说', () => {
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

  it('聊天和私聊事件带着说话的人站在哪、朝哪、指着什么、面前有什么：整理成一行放进给模型的消息', (t) => {
    setup(t, { names: true })
    const ev = fromBridgeEvent({ event: 'chat', seq: 1, time: NOW, data: { player: '阿露', uuid: 'u', message: 'Alu 把抽屉里不到 128 个的都搬到这个箱子里', isBot: false, speaker: VIEW } }, 'Alu', NOW)!
    assert.deepEqual(eventLine(ev, NOW).split('\n').slice(1), [
      '  （阿露 站在 (-513,69,93) 面朝北，指着 压缩箱子 (-509,69,90)［容器］；面前还有：压缩箱子 (-517,71,85)［容器］（接着Brass Item Pipe）、Drawer Controller (-511,71,86)［抽屉管理器］）',
    ])
    const whisper = fromBridgeEvent({ event: 'whisper', seq: 2, time: NOW, data: { bot: 'Alu', from: 'Steve', message: '看这里', speaker: { block: { x: 1, y: 64, z: 2 }, facing: 'up' } } }, 'Alu', NOW)!
    assert.match(eventLine(whisper, NOW), /Steve 私聊你：看这里\n {2}（Steve 站在 \(1,64,2\) 面朝上，没有指着什么方块）$/)
    // An old body has no speaker: just the sentence itself
    const plain = fromBridgeEvent({ event: 'chat', seq: 3, time: NOW, data: { player: 'Steve', uuid: 'u', message: '在吗', isBot: false } }, 'Alu', NOW)!
    assert.match(eventLine(plain, NOW), /Steve 说：在吗$/)
  })

  it('模型被叫醒时看到的消息里就有这一行，不用再问他指的是哪个', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.talk.enqueue(reply(''))
    h.agent.handleBridgeEvent({ event: 'chat', seq: 1, time: Date.now(), data: { player: 'Steve', uuid: 'u', message: 'Alu 这个箱子里有什么', isBot: false, speaker: VIEW } })
    await h.agent.whenIdle()
    assert.match(h.talk.lastUserText(0), /Steve 说：Alu 这个箱子里有什么\n {2}（Steve 站在 \(-513,69,93\) 面朝北，指着 Compressed Chest \(-509,69,90\)［容器］；面前还有：/)
    void chat
  })

  it('get_player_position 随时查一个玩家站在哪、朝哪、指着什么、面前有哪些容器；不在线、老的身体各有交代', async (t) => {
    const s = setup(t, { names: true })
    s.game.handlers['world.player'] = (p) => {
      if (p.name !== 'Steve') throw new BridgeError('not_found', `player ${String(p.name)} is not online`)
      return { name: 'Steve', isBot: false, ...VIEW }
    }
    const res = await s.run('get_player_position', { player: 'Steve' })
    assert.deepEqual(res.content.split('\n'), [
      'Steve is in overworld (dim 0) at (-513,69,93), facing north.',
      'Crosshair on: 压缩箱子 at (-509,69,90) (container), 4 blocks from them.',
      'Containers in front of them, most directly ahead first:',
      '- 压缩箱子 at (-517,71,85) (container), 8 blocks from them; AUTOMATED: Brass Item Pipe at (-516,71,85) feeds or drains it',
      '- Drawer Controller at (-511,71,86) (drawer controller), 8 blocks from them',
    ])
    assert.deepEqual(s.game.callsOf('world.player'), [{ name: 'Steve' }])
    // Not online: falls back to the list of who is online and says so
    const gone = await s.run('get_player_position', { player: 'Nobody' })
    assert.deepEqual([gone.isError, gone.content], [true, 'Nobody is not online. Online now: Steve'])
    // An old body has no world.player: only the position is told
    delete s.game.handlers['world.player']
    assert.equal((await s.run('get_player_position', { player: 'steve' })).content, 'Steve is in overworld (dim 0) at (12,64,3).')
  })
})

describe('通用的界面动作：打开、看格子、点、关', () => {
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

  it('界面的样子说得清：它自己的格子和你背包的格子分开列，产物格和只显示的格子标出来，鼠标上拿着什么，物品是中文名；点一格交给身体的就是左键、右键、Shift', async (t) => {
    const s = setup(t, { names: true })
    s.game.handlers['screen.open'] = () => screen()
    s.game.handlers['screen.look'] = () => screen()
    s.game.handlers['screen.click'] = () => screen({ cursor: { ...COAL, count: 8 } })
    s.game.handlers['screen.close'] = () => ({})
    const opened = await s.run('open_screen', { at: { x: 14, y: 64, z: -4 } })
    assert.deepEqual(s.game.callsOf('screen.open'), [{ bot: 'Alu', x: 14, y: 64, z: -4 }])
    assert.deepEqual(opened.content.split('\n'), [
      'Screen "Alloy Furnace" is open (40 slots in all).',
      'Its slots (4):',
      '- slot 0: 4× 钢锭 [gregtech:gt.metaitem.01/11305]',
      '- slot 1: empty',
      '- slot 2 (OUTPUT: products appear here, nothing can be put in): 2× 钢板 [gregtech:gt.metaitem.01/17305]',
      '- slot 3 (display only: nothing real in it, e.g. a programmed-circuit setting): 1× 编程电路 1 [gregtech:gt.integrated_circuit/1]',
      'Your own inventory (only the slots holding something):',
      '- slot 13: 60× 钢锭 [gregtech:gt.metaitem.01/11305]',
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
    await s.run('open_screen', { item: { id: 'Backpack:backpack' } })
    assert.deepEqual(s.game.callsOf('screen.open').at(-1), { bot: 'Alu', item: { id: 'Backpack:backpack' } })
  })

  it('开不了时说清原因；不指定目标查看已有界面，物品可带着点击方块的上下文打开', async (t) => {
    const s = setup(t)
    s.game.handlers['screen.open'] = () => {
      throw new BridgeError('busy', 'a task is running')
    }
    assert.deepEqual(await s.run('open_screen', { at: { x: 1, y: 64, z: 1 } }), { content: 'A task of yours is still running: screens can only be used while you have no task. Wait for it to end (or cancel_task), then try again.', isError: true })
    s.game.handlers['screen.open'] = () => {
      throw new BridgeError('out_of_reach', 'the block at 1,64,1 is 9.2 blocks away')
    }
    assert.equal((await s.run('open_screen', { at: { x: 1, y: 64, z: 1 } })).content, 'That block is out of reach (the block at 1,64,1 is 9.2 blocks away). Walk next to it first (go_to), then open it.')
    // Some GUIs appear only a moment after clicking; one that never appears means that there is no GUI
    // The GUI appears a moment late (common when opened with an item): open_screen looks a few more times by itself,
    // so one call brings the GUI back
    const late = [{ open: false }, { open: false }, { open: true, screen: 'Chisel', slotCount: 1, slots: [{ slot: 0, item: { id: 'minecraft:dirt', meta: 0, count: 64, name: 'Dirt' } }] }]
    s.game.handlers['screen.open'] = () => late.shift()!
    s.game.handlers['screen.look'] = () => late.shift() ?? { open: true, screen: 'Chisel', slotCount: 0, slots: [] }
    const calls = s.game.calls.length
    assert.match((await s.run('open_screen', { item: { id: 'chisel:chisel' } })).content, /^Screen "Chisel" is open \(1 slots in all\)\.\nIts slots \(1\):\n- slot 0: 64× /)
    assert.deepEqual(s.game.calls.slice(calls).map((c) => c.method), ['screen.open', 'screen.look', 'screen.look'])
    // It never appeared: says truthfully how long it waited, so that it doesn't look once more for nothing
    s.game.handlers['screen.open'] = () => ({ open: false })
    s.game.handlers['screen.look'] = () => ({ open: false })
    assert.equal((await s.run('open_screen', { at: { x: 1, y: 64, z: 1 } })).content, 'No screen opened: after asking for it, it was looked for 8 more times over 1.6 s and none appeared. That block (or item) opens no screen this way.')
    assert.equal((await s.run('open_screen')).content, 'No screen is open right now.')
    s.game.handlers['screen.open'] = () => ({ open: true, screen: 'ContextualItem', slotCount: 0, slots: [] })
    assert.match((await s.run('open_screen', { at: { x: 1, y: 64, z: 1 }, item: { id: 'Backpack:backpack' } })).content, /^Screen "ContextualItem" is open/)
    assert.deepEqual(s.game.callsOf('screen.open').at(-1), { bot: 'Alu', x: 1, y: 64, z: 1, item: { id: 'Backpack:backpack' } })
    assert.equal(s.game.callsOf('screen.open').length, 5)
    // Routines can call these three (when the same clicks have to be repeated many times); run_program, which only
    // computes without acting, can't
    for (const name of ['open_screen', 'click_slot', 'close_screen']) assert.deepEqual([ROUTINE_BLOCKED_TOOLS.includes(name), QUERY_TOOLS.includes(name)], [false, false], name)
  })
})

describe('ME 终端（Applied Energistics）：当一个装着整个网络的容器', () => {
  const BUS = 'appliedenergistics2:tile.BlockCableBus'
  const NET = '0:10,64,0'
  /** A terminal: the body lists what is stored in its network under items (with real amounts), without slots. */
  const terminal = (x: number, extra: Partial<ContainerInfo> = {}): ContainerInfo => ({ x, y: 64, z: -4, id: BUS, name: 'ME Terminal', kind: 'me_terminal', side: 'south', online: true, network: NET, items: [], ...extra })
  const STORED = [{ ...COAL, count: 70000 }, { ...STEEL, count: 12 }]

  it('list_containers：终端写明在哪个面、列的是网络里的东西；同一个网络的另一个终端指到它，不说“空的”；黑着的终端写明看不到', async (t) => {
    const s = setup(t)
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

  it('list_stock：一个网络只算一遍，写明是 ME 网络、从终端取；黑着的终端说明不在合计里', async (t) => {
    const s = setup(t)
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

  it('看得比身体一次看得了的远、切成几块查时：两块里各有同一个网络的一个终端，各自都带着东西，合起来还是只算一遍', async (t) => {
    const s = setup(t)
    // The body is asked once per part, and in each the nearest terminal has the whole network's contents
    s.game.handlers['world.containers'] = body([terminal(12, { kinds: 2, items: STORED }), terminal(90, { kinds: 2, items: STORED })])
    const stock = await s.run('list_stock', { radius: 100 })
    assert.match(stock.content, /and 1 ME network\(s\) \(through a terminal\)/)
    assert.match(stock.content, /\n- 70000× Coal \[minecraft:coal\]: \(12,64,-4\) ME network 70000\n- 12× Steel Ingot /)
    const list = await s.run('list_containers', { radius: 100 })
    assert.match(list.content, /\n- \(90,64,-4\) ME Terminal .*: the same ME network as the terminal at \(12,64,-4\); its contents are listed there$/)
  })

  it('find_in_storage：东西在 ME 网络里时写明从哪个终端取；切成几块查时同一个网络不算两遍', async (t) => {
    const s = setup(t)
    // Each part saw a terminal of this network (at different positions) and reported the whole network's numbers
    s.game.handlers['world.stock'] = (p) => ({
      items: [{ id: 'minecraft:coal', meta: 0, total: 70000, places: [{ x: Number(p.x ?? 10), y: 64, z: Number(p.z ?? -4), container: 'ME Terminal', kind: 'me_terminal', side: 'south', network: NET, count: 70000 }] }],
      containersLookedInto: 1,
    })
    const near = await s.run('find_in_storage', { items: [{ id: 'minecraft:coal', meta: 0 }], radius: 32 })
    assert.match(near.content, /\n- minecraft:coal[^\n]*: 70000 in total\n/)
    assert.match(near.content, /ME Terminal \[ME network, through this terminal\]: 70000/)
    const wide = await s.run('find_in_storage', { items: [{ id: 'minecraft:coal', meta: 0 }], radius: 100 })
    assert.ok(s.game.callsOf('world.stock').length > 2, '切成了几块')
    assert.match(wide.content, /: 70000 in total/)
    assert.equal((wide.data as { items: { total: number; places: unknown[] }[] }).items[0]!.total, 70000)
    assert.equal((wide.data as { items: { total: number; places: unknown[] }[] }).items[0]!.places.length, 1)
  })

  it('种数比身体一次给得了的还多的网络：说明只列到这里，不说“身体太旧”', async (t) => {
    const s = setup(t)
    s.game.handlers['world.containers'] = body([terminal(12, { kinds: 2300, items: STORED, moreKinds: 2298 })])
    const res = await s.run('list_stock', {})
    assert.match(res.content, /An ME network holding more than 2000 kinds is counted only as far as that: find_in_storage still finds any particular item in it\./)
    assert.doesNotMatch(res.content, /too old/)
  })
})

describe('大容量存储和共用物品栏：数量按真的算', () => {
  // A GregTech super chest: the contents are in a counter inside, and the slots show only input, output and a copy
  // for display; the body reports it as deep_storage with the real amount
  const superChest = (n: number, count: number): ContainerInfo => ({ x: n, y: 64, z: 0, id: 'gregtech:gt.blockmachines', name: '超级箱 I', kind: 'deep_storage', capacity: 4000000, slots: 1, usedSlots: 1, items: [{ ...STEEL, count }] })
  // Ender chests with the same owner and color: several blocks open the same inventory
  const ender = (n: number, items: ContainerInfo['items']): ContainerInfo => ({ x: n, y: 64, z: 0, id: 'EnderStorage:enderChest', name: 'Ender Chest', slots: 27, usedSlots: items?.length ?? 0, items, shared: 'ender:global/1911' })

  it('list_stock 把超级箱当存货算真实数量；同颜色的末影箱只算一个', async (t) => {
    const s = setup(t)
    s.game.handlers['world.containers'] = paged([superChest(0, 10000), ender(1, [{ ...COAL, count: 30 }]), ender(2, [{ ...COAL, count: 30 }]), chest(3, [{ ...COAL, count: 5 }])])
    const res = await s.run('list_stock', { radius: 32 })
    assert.deepEqual(res.content.split('\n'), [
      'Looked into 3 chest(s) and drawer(s) within 32 blocks of you (1 linked container(s) left out: the same inventory as another one linked to them, counted there): 2 kind(s) of item. 2 item(s), most first:',
      '- 10000× Steel Ingot [gregtech:gt.metaitem.01/11305]: (0,64,0) bulk storage 10000',
      '- 35× Coal [minecraft:coal]: (1,64,0) 30, (3,64,0) 5',
    ])
  })

  it('list_containers 标出超级箱的真实存量和容量，末影箱写明和同颜色的是同一个', async (t) => {
    const s = setup(t)
    s.game.handlers['world.containers'] = () => ({ containers: [superChest(0, 10000), ender(1, [{ ...COAL, count: 30 }])], total: 2 })
    const listed = (await s.run('list_containers')).content.split('\n')
    assert.equal(listed[1], '- (0,64,0) 超级箱 I [gregtech:gt.blockmachines] [bulk storage] 1/1 slots used (holds one kind of item in bulk; real count, room for 4000000 in all): 10000× gregtech:gt.metaitem.01/11305 "Steel Ingot"')
    assert.equal(listed[2], '- (1,64,0) Ender Chest [EnderStorage:enderChest] 1/27 slots used (one inventory shared with the blocks linked to it, such as ender chests of the same colours or linked ender barrels: what it holds is counted once, at one of them): 30× minecraft:coal "Coal"')
  })

  it('find_in_storage 看得远、分块查时，几块里各报一次的同一个末影箱物品栏只算一次', async (t) => {
    const s = setup(t)
    // There is an ender chest of the same color in every part: the body reports it once per part
    s.game.handlers['world.stock'] = (p) => ({
      containersLookedInto: 1,
      items: [{ ...STEEL, total: 30, places: [{ x: Number(p.x), y: 64, z: Number(p.z), container: 'Ender Chest', shared: 'ender:global/1911', count: 30 }] }],
    })
    const res = await s.run('find_in_storage', { items: [{ id: STEEL.id, meta: STEEL.meta }], radius: 128 })
    assert.ok(s.game.callsOf('world.stock').length > 1)
    assert.equal((res.data as StockResult).items![0]!.total, 30)
    assert.equal((res.data as StockResult).items![0]!.places!.length, 1)
  })

  it('find_in_storage 分块查时，每一块都告诉身体合起来盖住的整片：存储总线对着的容器在别的块里也只算一次', async (t) => {
    const s = setup(t)
    s.game.handlers['world.stock'] = () => ({ containersLookedInto: 0, items: [{ ...STEEL, total: 0, places: [] }] })
    await s.run('find_in_storage', { items: [{ id: STEEL.id, meta: STEEL.meta }], radius: 128, at: { x: 0, y: 64, z: 0 } })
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

  it('list_stock 分块读时，每一块都告诉身体合起来盖住的整片', async (t) => {
    const s = setup(t)
    s.game.handlers['world.containers'] = () => ({ containers: [], total: 0, offset: 0 })
    await s.run('list_stock', { radius: 64, at: { x: 0, y: 64, z: 0 } })
    const calls = s.game.callsOf('world.containers') as { areas?: { x1: number; x2: number }[] }[]
    assert.ok(calls.length > 1)
    for (const c of calls) {
      assert.equal(c.areas?.length, 1)
      assert.ok(c.areas![0]!.x1 <= -64 && c.areas![0]!.x2 >= 64)
    }
  })

  it('合起来：同一个键的存放点只留第一处，重复的个数记在 dropped 里（me:、shared:、位置都一样）', () => {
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

  it('合起来：留下那处的 readBy 是各处 readBy 的并集', () => {
    const at = (readBy?: string[]): StockPlace => ({ x: 3, y: 64, z: 0, container: 'Chest', count: 40, ...(readBy ? { readBy } : {}) })
    const merged = mergeStockPlaces([[at(['A'])], [at(['B', 'A'])], [at()]])
    assert.equal(merged.places.length, 1)
    assert.deepEqual(merged.places[0]!.readBy, ['A', 'B'])
    assert.equal(merged.dropped, 80)
  })

  it('find_in_storage 分块查：末影箱在网络和在别的块里各报一次，合起来只算一次', async (t) => {
    const s = setup(t)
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
    const res = await s.run('find_in_storage', { items: [{ id: STEEL.id, meta: STEEL.meta }], radius: 128, at: { x: 0, y: 64, z: 0 } })
    const item = (res.data as StockResult).items![0]!
    assert.equal(item.total, 130)
    assert.deepEqual(item.places!.map((p) => p.count).sort((a, b) => a - b), [30, 100])
  })

  it('find_in_storage：经接口读到的网络：写明是经哪个网络的终端读的', async (t) => {
    const s = setup(t)
    s.game.handlers['world.stock'] = () => ({ containersLookedInto: 1, items: [{ ...STEEL, total: 100, places: [{ x: 5, y: 64, z: 0, container: 'ME Terminal', kind: 'me_terminal', network: 'B', through: 'A', count: 100 }] }] })
    const res = await s.run('find_in_storage', { items: [{ id: STEEL.id, meta: STEEL.meta }], radius: 16 })
    assert.match(res.content, /\(5,64,0\) ME Terminal \[ME network B, through this terminal\]: 100/)
  })

  it('list_stock：共用物品栏里哪一个接着漏斗，整份都算自动化里的，不管列在前面的是哪一个', async (t) => {
    const s = setup(t)
    const hopper = [{ x: 2, y: 65, z: 0, name: 'Hopper', kind: 'hopper' }]
    s.game.handlers['world.containers'] = paged([ender(1, [{ ...COAL, count: 30 }]), { ...ender(2, [{ ...COAL, count: 30 }]), attached: hopper }])
    const res = await s.run('list_stock', { radius: 32 })
    assert.match(res.content, /- 30× Coal \[minecraft:coal\]: \(1,64,0\) AUTOMATED 30 \(30 of them in automated containers\)/)
  })

  const terminalOf = (x: number, network: string, items: ContainerInfo['items'], extra: Partial<ContainerInfo> = {}): ContainerInfo => ({ x, y: 64, z: 0, id: 'appliedenergistics2:tile.BlockCableBus', name: 'ME Terminal', kind: 'me_terminal', side: 'north', online: true, network, items, ...extra })

  it('list_stock：ME 终端只算网络自己存储里的（own），总线对着的超级箱按超级箱算', async (t) => {
    const s = setup(t)
    // The network lists 10500, of which 10000 are in the super chest seen by a storage bus
    s.game.handlers['world.containers'] = paged([{ ...superChest(0, 10000), readBy: ['A'] }, terminalOf(5, 'A', [{ ...STEEL, count: 10500, own: 500 }])])
    const res = await s.run('list_stock', { radius: 32 })
    assert.match(res.content, /^- 10500× Steel Ingot .*: \(0,64,0\) bulk storage 10000, \(5,64,0\) ME network 500$/m)
    const listed = (await s.run('list_containers')).content
    assert.match(listed, /part of it sits in the chests, drawers, barrels or other networks its storage buses read/)
    assert.match(listed, /an ME network's storage bus faces it \(A\)/)
  })

  it('list_stock：没有 own 时终端的东西全算网络自己的', async (t) => {
    const s = setup(t)
    s.game.handlers['world.containers'] = paged([terminalOf(5, 'A', [{ ...COAL, count: 130 }])])
    const res = await s.run('list_stock', { radius: 32 })
    assert.match(res.content, /^- 130× Coal \[minecraft:coal\]: \(5,64,0\) ME network 130$/m)
  })

  it('list_stock：经接口读到的网络（me_network）只算一次：它的终端在别的块里也列着时，留第一个', async (t) => {
    const s = setup(t)
    const reached: ContainerInfo = { x: 5, y: 64, z: 0, id: 'appliedenergistics2:tile.BlockCableBus', name: 'ME Terminal', kind: 'me_network', network: 'B', through: 'A', items: [{ ...COAL, count: 100 }] }
    const a = terminalOf(5, 'A', [{ ...COAL, count: 130, own: 30 }])
    const b = terminalOf(90, 'B', [{ ...COAL, count: 100 }])
    s.game.handlers['world.containers'] = paged([a, reached, b])
    const res = await s.run('list_stock', { radius: 32 })
    assert.match(res.content, /^- 130× Coal \[minecraft:coal\]: \(5,64,0\) ME network 100, \(5,64,0\) ME network 30$/m)
    assert.match((await s.run('list_containers')).content, /ME network B, reached through an interface by the network of the terminal at \(5,64,0\); withdraw there/)
  })

  it('list_stock 分块读：经接口读到的网络和读它的终端同一个位置，两个都留下', async (t) => {
    const s = setup(t)
    // Only in the first part: A's terminal (30 of its own) and B read through A (100, with no terminal here), with
    // entries at the same position; B in turn reads C (20)
    const reached = (network: string, count: number): ContainerInfo => ({ x: 5, y: 64, z: 0, id: 'appliedenergistics2:tile.BlockCableBus', name: 'ME network', kind: 'me_network', network, through: 'A', items: [{ ...COAL, count }] })
    s.game.handlers['world.containers'] = (p) => {
      const first = s.game.callsOf('world.containers').filter((c) => (c as { offset?: number }).offset === 0).length === 1
      const all = first ? [terminalOf(5, 'A', [{ ...COAL, count: 150, own: 30 }]), reached('B', 100), reached('C', 20)] : []
      const offset = Number(p.offset ?? 0)
      return { containers: all.slice(offset), total: all.length, offset }
    }
    const res = await s.run('list_stock', { radius: 64, at: { x: 0, y: 64, z: 0 } })
    assert.match(res.content, /^- 150× Coal \[minecraft:coal\]: /m)
  })

  it('list_containers 分块读：几块都报的范围外的箱子、已有终端的网络只列一次，也不说没读全', async (t) => {
    const s = setup(t)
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
    const res = await s.run('list_containers', { radius: 64, at: { x: 0, y: 64, z: 0 } })
    assert.doesNotMatch(res.content, /Only \d+ of the/)
    assert.doesNotMatch(res.content, /reached through an interface/)
    assert.equal((res.content.match(/\(500,64,0\)/g) ?? []).length, 1)
  })

  it('别的世界里的方块和这里同位置的方块是两处：合并 world.stock、分块读都不会合成一个', async (t) => {
    const here = { x: 1, y: 64, z: 0, container: 'Chest', count: 12 }
    const nether = { x: 1, y: 64, z: 0, container: 'Chest', count: 40, dim: -1, readBy: ['A'] }
    const merged = mergeStockPlaces([[here], [nether], [{ ...nether }]])
    assert.deepEqual(merged.places.map((p) => p.count), [12, 40])
    assert.equal(merged.dropped, 40)
    const s = setup(t)
    s.game.handlers['world.containers'] = paged([chest(1, [{ ...COAL, count: 12 }]), chest(1, [{ ...COAL, count: 40 }], { dim: -1, readBy: ['A'], outOfRange: true })])
    const res = await s.run('list_stock', { radius: 64, at: { x: 0, y: 64, z: 0 } })
    assert.match(res.content, /^- 52× Coal \[minecraft:coal\]: \(1,64,0\) in dim -1 40, \(1,64,0\) 12$/m)
  })

  it('list_containers radius 0：一个终端的东西全列出来', async (t) => {
    const s = setup(t)
    const many = Array.from({ length: 40 }, (_, k) => ({ id: `minecraft:item${k}`, meta: 0, name: `Item ${k}`, count: 100 - k }))
    s.game.handlers['world.containers'] = paged([terminalOf(5, 'A', many)])
    const res = await s.run('list_containers', { radius: 0, at: { x: 5, y: 64, z: 0 } })
    assert.match(res.content, /Item 39/)
    assert.doesNotMatch(res.content, /more kinds/)
  })

  it('list_stock：机器只有在 ME 存储总线对着它时才算存货', async (t) => {
    const s = setup(t)
    const machine = (x: number, extra: Partial<ContainerInfo> = {}): ContainerInfo => ({ x, y: 64, z: 0, id: 'gregtech:gt.blockmachines', name: 'Output Bus', kind: 'machine', slots: 1, usedSlots: 1, items: [{ ...COAL, count: 64 }], ...extra })
    s.game.handlers['world.containers'] = paged([machine(1), machine(2, { readBy: ['A'] })])
    const res = await s.run('list_stock', { radius: 32 })
    assert.match(res.content, /^- 64× Coal \[minecraft:coal\]: \(2,64,0\) 64$/m)
    assert.match(res.content, /the own slots of 1 machine\(s\) and drawer controller\(s\) not counted/)
  })

  it('list_stock：几块里读到的同一个方块（位置相同）只算一次，readBy 合并', async (t) => {
    const s = setup(t)
    // The same chest in two answers: one with A's bus, one without
    s.game.handlers['world.containers'] = paged([chest(1, [{ ...COAL, count: 100 }], { readBy: ['A'] }), chest(1, [{ ...COAL, count: 100 }], { readBy: ['B'] })])
    const res = await s.run('list_stock', { radius: 32 })
    assert.match(res.content, /^- 100× Coal \[minecraft:coal\]: \(1,64,0\) 100$/m)
  })

  it('分块读到的同一个网络：每个别的终端都指向带着东西的那一个，不指向被清空的', () => {
    const term = (x: number, extra: Partial<ContainerInfo>): ContainerInfo => ({ x, y: 64, z: 0, id: 'appliedenergistics2:tile.BlockCableBus', name: 'ME Terminal', kind: 'me_terminal', online: true, network: 'A', ...extra })
    // First part: 1 lists the contents; second part: 3 lists the contents, and 2 points to 3
    const out = oneListPerNetwork([term(1, { items: [{ ...COAL, count: 5 }] }), term(2, { items: [], sameNetworkAs: { x: 3, y: 64, z: 0 } }), term(3, { items: [{ ...COAL, count: 5 }] })])
    assert.equal(out[0]!.items!.length, 1)
    assert.deepEqual(out[1]!.sameNetworkAs, { x: 1, y: 64, z: 0 })
    assert.deepEqual(out[2]!.sameNetworkAs, { x: 1, y: 64, z: 0 })
    assert.equal(out[2]!.items!.length, 0)
  })

  it('list_containers：抽屉管理器的从属方块写明连着哪个管理器', async (t) => {
    const s = setup(t)
    const slave: ContainerInfo = { x: 4, y: 64, z: 0, id: 'StorageDrawers:controllerSlave', name: 'Controller Slave', kind: 'drawer_controller', slaveOf: { x: 5, y: 64, z: 0 }, slots: 0, usedSlots: 0, items: [] }
    s.game.handlers['world.containers'] = () => ({ containers: [slave], total: 1 })
    const listed = (await s.run('list_containers')).content
    assert.match(listed, /opens the drawers of the controller at \(5,64,0\)/)
    assert.doesNotMatch(listed, /manages \? drawer/)
  })

})
