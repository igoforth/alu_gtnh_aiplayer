// Item tooltips (the lines a player sees when pointing at an item): find_item includes them when there are few items
// and can find items by words in them; the panel's read-only endpoints.
// The data is a small set made up here (a dozen items with their tooltips, in the format under "Item tooltips" in
// docs/PACKDATA.en.md); the entry points are the tools the model uses and the panel's HTTP API.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { itemLines } from '../src/packdata/icons.ts'
import { loadPackData } from '../src/packdata/index.ts'
import type { PackData } from '../src/packdata/index.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { LINE_TOOLS, runTool } from '../src/tools/index.ts'
import type { LineName } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/types.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { tmpDir } from './helpers.ts'

const GT = 'gregtech:gt.metaitem.01'
const M = 'gregtech:gt.blockmachines'
const FRAMES = [
  [6, '锂'],
  [8, '铍'],
  [10, '碳'],
  [18, '镁'],
  [19, '铝'],
  [20, '生硅'],
] as const

const ITEMS = [
  { id: GT, meta: 32380, name: '基础槽位扩展', en: 'Basic Item Holder' },
  { id: GT, meta: 32381, name: '优质槽位扩展', en: 'Good Item Holder' },
  { id: M, meta: 221, name: '基础卷板机', en: 'Basic Bending Machine' },
  // Another machine whose meta begins with 221 (without a tooltip)
  { id: M, meta: 2210, name: '高级卷板机', en: 'Advanced Bending Machine' },
  { id: M, meta: 31080, name: '大型蒸汽离心机', en: 'Steam Separator' },
  { id: 'minecraft:apple', meta: 0, name: '苹果', en: 'Apple' },
  { id: 'Thaumcraft:WandCap', meta: 0, name: '铁杖端', en: 'Iron Wand Cap' },
  { id: 'IC2:itemCellEmpty', meta: 1, name: '冷却单元', en: 'Coolant Cell' },
  { id: 'Ztones:tile.auroraBlock', meta: 0, name: '极光方块', en: 'Aurora Block' },
  { id: GT, meta: 32500, name: '小型锂电池', en: 'Small Lithium Battery' },
  { id: 'minecraft:stone', meta: 0, name: '石头', en: 'Stone' },
  ...FRAMES.map(([meta, name]) => ({ id: 'gregtech:gt.blockframes', meta, name: `${name}框架`, en: 'Frame Box' })),
]

/**
 * The version of the large steam centrifuge while Shift is held: sixteen lines (more than the twelve given per
 * version on a page).
 */
const SEPARATOR_SHIFT = [
  '长按 [G] 打开指南',
  '大小: 5x5x5 (LxWxH)',
  '结构:',
  '   控制器: 第二层，正面中央',
  '   1 蒸汽仓: 任意机械方块',
  '   1+ 蒸汽输入总线: 任意机械方块',
  '   1+ 输出总线（蒸汽）或普通输出仓: 任意机械方块',
  '',
  '   基础（T1）',
  '   60-65 镀铜砖块',
  '   8 青铜齿轮箱机械方块',
  '   4 青铜管道方块',
  '   3 青铜燃烧室',
  '投影仪堆叠数量确定结构等级',
  '---',
  '使用多方块机器全息投影仪来查看或建造整体结构！',
]

const TOOLTIPS = [
  { id: GT, meta: 32380, tip: ['作为覆盖板在机器GUI中使用，可容纳9个物品'] },
  { id: GT, meta: 32381, tip: ['作为覆盖板在机器GUI中使用，可容纳12个物品'] },
  { id: M, meta: 221, tip: ['嘘,他是坏的!我们要本德! ! !', '机器类型: 卷板机', '电压输入：32 (LV)', '容量：2,048 EU'] },
  { id: M, meta: 31080, tip: ['长按 [G] 打开指南', '机器类型: 离心机', '并行：8'], shift: SEPARATOR_SHIFT },
  // Food: the two lines Spice of Life says for a new account that hasn't eaten anything, and the empty line before
  // them
  { id: 'minecraft:apple', meta: 0, tip: ['饥饿值：2', '饱和度：0.3', '', '食物恢复的饥饿值递减开始在', '食用任何食物超过 10次 之后'] },
  { id: 'Thaumcraft:WandCap', meta: 0, tip: ['按住CTRL以显示神秘时代法杖信息'], ctrl: ['魔力减免：-10%', '无法保留节点！'] },
  // Nothing without a key, something only while Shift is held
  { id: 'IC2:itemCellEmpty', meta: 1, tip: [], shift: ['容器大小：1,000 L = 6 * 144 L + 136 L', '冷却剂'] },
  // Only hints about keys: with those removed there is no tooltip
  { id: 'Ztones:tile.auroraBlock', meta: 0, tip: ['Alt/Ctrl+Scroll to', 'Cycle Between Blocks'] },
  { id: GT, meta: 32500, tip: ['0 / 100,000 EU', '电压：32 (LV)'] },
  ...FRAMES.map(([meta]) => ({ id: 'gregtech:gt.blockframes', meta, tip: ['只是一个能安装覆盖板的方块'] })),
]

const FACT =
  "A tooltip is what a new player reads hovering over a fresh sample of the item: lines about charge, stored amount, bindings or a tool's level are the sample's, not those of the one you hold."

interface Fixture {
  packdata: PackData
  log: string[]
  find(input: unknown, line?: LineName): Promise<{ text: string; data: any; isError: boolean }>
}

/**
 * tooltips: false writes no tooltips.jsonl; sha: "taken by which item table" in meta.json, where same is the current
 * one, other another one, and none not recorded.
 */
function setup(t: { onTestFinished(fn: () => void): void }, opts: { tooltips?: boolean; sha?: 'same' | 'other' | 'none' } = {}): Fixture {
  const tmp = tmpDir()
  const dir = path.join(tmp.dir, 'packdata')
  fs.mkdirSync(dir, { recursive: true })
  const lines = (rows: unknown[]) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`
  fs.writeFileSync(path.join(dir, 'items.jsonl'), lines(ITEMS))
  if (opts.tooltips !== false) {
    fs.writeFileSync(path.join(dir, 'tooltips.jsonl'), lines(TOOLTIPS))
    const sha = opts.sha === 'other' ? '0000000000000000000000000000000000000000' : opts.sha === 'none' ? undefined : itemLines(lines(ITEMS)).sha1
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify({ tooltips: { format: 1, items: TOOLTIPS.length, ...(sha !== undefined ? { itemsSha1: sha } : {}) } }))
  }
  const log: string[] = []
  const packdata = loadPackData(dir, (m) => log.push(m))
  useLocalNames(packdata.items, packdata.fluids)
  t.onTestFinished(() => {
    useLocalNames(undefined)
    tmp.cleanup()
  })
  const ctx = (line: LineName): ToolContext => ({
    botName: 'Alu',
    line,
    bridge: new BridgeApi(new FakeGame()),
    memory: new MemoryStore(tmp.dir, () => 4000),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals')),
    reminders: { add: (dueAt) => ({ id: 'r1', dueAt }) },
    packdata,
    hooks: {},
    now: () => 0,
  })
  const find = async (input: unknown, line: LineName = 'work') => {
    const res = await runTool(LINE_TOOLS[line], ctx(line), 'find_item', input)
    return { text: res.content, data: res.data as any, isError: res.isError === true }
  }
  return { packdata, log, find }
}

describe('the tooltips of items', () => {
  it("Read at startup with one line in the log: how many items have a tooltip (those with nothing left but interface hints don't count), and how many have a Shift and a Ctrl version", (t) => {
    const f = setup(t)
    assert.deepEqual(f.log.filter((line) => line.includes('tooltip')), ['Item tooltips: 14 items have them (2 with another version while Shift is held, 1 while Ctrl is held; that is what is left of the 15 lines of the file after dropping the lines that are only interface hints).'])
  })

  it("It wasn't taken from the item table of now: the log mentions it and it is used by id/meta as usual; when it doesn't record which one it was taken from, nothing is said", async (t) => {
    const other = setup(t, { sha: 'other' })
    assert.match(other.log.find((line) => line.includes('tooltip'))!, /^Item tooltips: 14 items have them \([^)]*\); they were not taken against the current item table \(itemsSha1 differs\), so they are matched by id\/meta anyway\.$/)
    assert.ok((await other.find({ query: '基础槽位扩展' })).text.includes('      | 作为覆盖板在机器GUI中使用，可容纳9个物品'))
    assert.equal(setup(t, { sha: 'none' }).log.find((line) => line.includes('tooltip'))!.includes('itemsSha1 differs'), false)
  })

  it("These data weren't exported: find_item finds items as usual without tooltips; searching by words in tooltips says truthfully that the data isn't there", async (t) => {
    const f = setup(t, { tooltips: false })
    assert.deepEqual(f.log.filter((line) => line.includes('tooltip')), [])
    assert.equal((await f.find({ query: '基础卷板机' })).text, '"基础卷板机" matches 1 item(s), most alike first.\n- Basic Bending Machine [gregtech:gt.blockmachines/221] (基础卷板机)')
    const res = await f.find({ tip: '覆盖板' })
    assert.deepEqual([res.isError, res.text], [true, 'This brain has no tooltips of the items: its packdata has none. "query" searches names.'])
  })

  it('Few items found (at most five): each has its tooltip below it, the lines as they are; the end says once who saw these words and on what; items without a tooltip are listed as usual', async (t) => {
    const f = setup(t)
    const res = await f.find({ query: '基础' })
    assert.equal(
      res.text,
      [
        '"基础" matches 2 item(s), most alike first.',
        '- Basic Bending Machine [gregtech:gt.blockmachines/221] (基础卷板机)',
        '    tooltip:',
        '      | 嘘,他是坏的!我们要本德! ! !',
        '      | 机器类型: 卷板机',
        '      | 电压输入：32 (LV)',
        '      | 容量：2,048 EU',
        '- Basic Item Holder [gregtech:gt.metaitem.01/32380] (基础槽位扩展)',
        '    tooltip:',
        '      | 作为覆盖板在机器GUI中使用，可容纳9个物品',
        FACT,
      ].join('\n'),
    )
    // An item without a tooltip: an ordinary line, and without that sentence
    assert.equal((await f.find({ query: '石头' })).text, '"石头" matches 1 item(s), most alike first.\n- Stone [minecraft:stone] (石头)')
    // The same in both lines
    assert.equal((await f.find({ query: '基础' }, 'talk')).text, res.text)
  })

  it('The three versions are given separately, each marked: without a key, the one Shift changes it to, and the one Ctrl changes it to; when there is nothing without a key, only the version with the key is given', async (t) => {
    const f = setup(t)
    assert.equal(
      (await f.find({ query: '铁杖端' })).text,
      [
        '"铁杖端" matches 1 item(s), most alike first.',
        '- Iron Wand Cap [Thaumcraft:WandCap] (铁杖端)',
        '    tooltip:',
        '      | 按住CTRL以显示神秘时代法杖信息',
        '    tooltip while Ctrl is held (it replaces the lines above):',
        '      | 魔力减免：-10%',
        '      | 无法保留节点！',
        FACT,
      ].join('\n'),
    )
    assert.equal(
      (await f.find({ query: '冷却单元' })).text,
      ['"冷却单元" matches 1 item(s), most alike first.', '- Coolant Cell [IC2:itemCellEmpty/1] (冷却单元)', '    tooltip while Shift is held (it replaces the lines above):', '      | 容器大小：1,000 L = 6 * 144 L + 136 L', '      | 冷却剂', FACT].join('\n'),
    )
  })

  it('Lines that are only interface hints and not about the item aren\'t given: "hold [G] to open the guide", the two lines Spice of Life shows new players, and Ztones\' scroll wheel hint; an item with nothing left after that counts as having no tooltip', async (t) => {
    const f = setup(t)
    // Food: hunger and saturation stay, and those two lines with the empty line before them are gone
    const apple = await f.find({ query: '苹果' })
    assert.equal(apple.text, ['"苹果" matches 1 item(s), most alike first.', '- Apple [minecraft:apple] (苹果)', '    tooltip:', '      | 饥饿值：2', '      | 饱和度：0.3', FACT].join('\n'))
    assert.deepEqual(apple.data.items[0].tooltip, { tip: ['饥饿值：2', '饱和度：0.3'] })
    // A block with only a hint about the mouse wheel: no tooltip
    const aurora = await f.find({ query: '极光方块' })
    assert.equal(aurora.text, '"极光方块" matches 1 item(s), most alike first.\n- Aurora Block [Ztones:tile.auroraBlock] (极光方块)')
    assert.equal('tooltip' in aurora.data.items[0], false)
    // Multiblock controller: "长按 [G] 打开指南" (hold [G] for the guide) is in neither version; indentation and separators
    // are unchanged
    const separator = await f.find({ query: '大型蒸汽离心机' })
    assert.equal(separator.text.includes('长按 [G]'), false)
    assert.ok(separator.text.includes('    tooltip:\n      | 机器类型: 离心机\n      | 并行：8\n    tooltip while Shift is held (it replaces the lines above):\n      | 大小: 5x5x5 (LxWxH)\n      | 结构:\n      |    控制器: 第二层，正面中央\n'))
    assert.ok(separator.text.includes('\n      | \n      |    基础（T1）\n'))
    assert.ok(separator.text.endsWith(`\n      | ---\n      | 使用多方块机器全息投影仪来查看或建造整体结构！\n${FACT}`))
  })

  it('With a single item the whole tooltip is given; with several, at most twelve lines per version, saying how many lines are left and how to see all; a query written as id/meta is that one item', async (t) => {
    const f = setup(t)
    // Searching for "机" (machine): three machines
    const two = await f.find({ query: '机' })
    assert.deepEqual(two.data.items.map((i: any) => i.name), ['Basic Bending Machine', 'Advanced Bending Machine', 'Steam Separator'])
    // The version while Shift is held has fifteen lines without the GUI hints: twelve are given, three are left
    assert.ok(two.text.includes('      |    3 青铜燃烧室\n      | … 3 more line(s): find_item {query: "gregtech:gt.blockmachines/31080"} gives all of it\n'), two.text)
    assert.equal(two.text.includes('使用多方块机器全息投影仪'), false)
    // Programs get all of it
    assert.equal(two.data.items[2].tooltip.shift.length, 15)
    // Asking the way it said: just this one item, everything given
    const one = await f.find({ query: 'gregtech:gt.blockmachines/31080' })
    assert.deepEqual([one.data.total, one.data.items.map((i: any) => i.name)], [1, ['Steam Separator']])
    assert.ok(one.text.includes('      | 使用多方块机器全息投影仪来查看或建造整体结构！'))
    assert.equal(one.text.includes('more line(s)'), false)
    // Even when it is the beginning of another item's id/meta it is only itself: 221 doesn't bring 2210 along
    assert.deepEqual((await f.find({ query: 'gregtech:gt.blockmachines/221' })).data.items.map((i: any) => i.name), ['Basic Bending Machine'])
    // What isn't any item's id/meta (here the beginning of three metas) is still searched for as a word
    assert.deepEqual((await f.find({ query: 'gregtech:gt.blockframes/1' })).data.items.map((i: any) => i.meta), [10, 18, 19])
    // An item with meta 0 is written without "/0" elsewhere; written in full it is recognized too
    assert.deepEqual((await f.find({ query: 'minecraft:apple/0' })).data.items.map((i: any) => i.name), ['Apple'])
  })

  it("Many items found (more than five): they don't come with tooltips, and the end says that tooltips come only with few items and how to see one; in a program every item's tooltip is complete as before", async (t) => {
    const f = setup(t)
    const res = await f.find({ query: '框架' })
    assert.equal(
      res.text,
      [
        '"框架" matches 6 item(s), most alike first.',
        '- Frame Box [gregtech:gt.blockframes/6] (锂框架)',
        '- Frame Box [gregtech:gt.blockframes/8] (铍框架)',
        '- Frame Box [gregtech:gt.blockframes/10] (碳框架)',
        '- Frame Box [gregtech:gt.blockframes/18] (镁框架)',
        '- Frame Box [gregtech:gt.blockframes/19] (铝框架)',
        '- Frame Box [gregtech:gt.blockframes/20] (生硅框架)',
        'Tooltips (what a player reads hovering over an item) are given when 5 or fewer items are listed: find_item {query: "<id/meta>"} is that one item.',
      ].join('\n'),
    )
    assert.deepEqual(res.data.items.map((i: any) => i.tooltip), Array.from({ length: 6 }, () => ({ tip: ['只是一个能安装覆盖板的方块'] })))
    assert.deepEqual([res.data.total, res.data.page, res.data.pages], [6, 1, 1])
  })

  it('Finding items by words in the tooltip (tip) is separate from finding by name: things without "覆盖板" in their name are found too, and searching by name doesn\'t bring up a pile through tooltips; when there are many, each comes with the line that matched', async (t) => {
    const f = setup(t)
    // No name has "覆盖板" (cover) in it: not found by name
    assert.match((await f.find({ query: '覆盖板' })).text, /^No item or fluid matches "覆盖板"\./)
    // Found by tooltip: eight (two slot extensions, six frames), in the order of the item table; each has the line
    // that matched
    const byTip = await f.find({ tip: '覆盖板' })
    assert.equal(
      byTip.text,
      [
        '"覆盖板" in its tooltip matches 8 item(s).',
        '- Basic Item Holder [gregtech:gt.metaitem.01/32380]: tooltip has: "作为覆盖板在机器GUI中使用，可容纳9个物品"',
        '- Good Item Holder [gregtech:gt.metaitem.01/32381]: tooltip has: "作为覆盖板在机器GUI中使用，可容纳12个物品"',
        ...FRAMES.map(([meta, name]) => `- Frame Box [gregtech:gt.blockframes/${meta}] (${name}框架): tooltip has: "只是一个能安装覆盖板的方块"`),
        'Tooltips (what a player reads hovering over an item) are given when 5 or fewer items are listed: find_item {query: "<id/meta>"} is that one item.',
      ].join('\n'),
    )
    // Several words all have to be in the same item's tooltip; the version shown only while a key is held is searched
    // as well, saying which version it is
    assert.deepEqual((await f.find({ tip: '覆盖板 12个' })).data.items.map((i: any) => i.name), ['Good Item Holder'])
    const held = await f.find({ tip: '青铜燃烧室', limit: 1, page: 1 })
    assert.equal(held.data.items[0].name, 'Steam Separator')
    // With both name and tooltip given both have to match, and with few items left the whole tooltip is included
    const both = await f.find({ query: '槽位', tip: '覆盖板' })
    assert.equal(
      both.text,
      [
        '"覆盖板" in its tooltip and "槽位" in its name matches 2 item(s), most alike first.',
        '- Basic Item Holder [gregtech:gt.metaitem.01/32380] (基础槽位扩展)',
        '    tooltip:',
        '      | 作为覆盖板在机器GUI中使用，可容纳9个物品',
        '- Good Item Holder [gregtech:gt.metaitem.01/32381] (优质槽位扩展)',
        '    tooltip:',
        '      | 作为覆盖板在机器GUI中使用，可容纳12个物品',
        FACT,
      ].join('\n'),
    )
    // Lines that are only GUI hints aren't found (they weren't read in)
    assert.equal((await f.find({ tip: '打开指南' })).text, 'No item has "打开指南" in its tooltip (every word must be there; a tooltip is the text a player reads hovering over the item, in Chinese here).')
    assert.equal((await f.find({ query: '石头', tip: '覆盖板' })).text, 'No item has "覆盖板" in its tooltip and "石头" in its name (every word must be there; a tooltip is the text a player reads hovering over the item, in Chinese here). 8 item(s) have "覆盖板" in their tooltip under any name.')
  })

  it('Many found by tooltip, with the matching line in the version shown while a key is held: it says which version', async (t) => {
    const f = setup(t)
    // More than five results: six frames plus a centrifuge, all of which have "方块" (block)
    const res = await f.find({ tip: '方块' })
    assert.equal(res.data.total, 7)
    assert.ok(res.text.includes('- Steam Separator [gregtech:gt.blockmachines/31080]: tooltip while Shift is held has: "1 蒸汽仓: 任意机械方块"'), res.text)
  })
})
