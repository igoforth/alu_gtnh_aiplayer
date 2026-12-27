// A tiny "in-game guide" (rows for writePackdata), with the pages of the real GuideNH guide in miniature: Markdown
// with GuideNH tags, and what the pack's front matter says of each page (title, parent, position, items, quests,
// categories, author, date) in the row's fields.
// A few small pieces of other data are written alongside (item table, a recipe with a fluid, a quest), from which the
// guide gets the names of items, fluids and quests.
//
// Two books:
//   gregtech   index.md (Chinese and English)
//              ├ power/cable.md (Chinese and English)
//              └ multiblocks/multiblocks_index.md (Chinese and English)
//                  ├ multiblocks/lv/electric_blast_furnace.md (Chinese only, about the electric blast furnace 1000
//                  and cupronickel coil blocks)
//                  ├ multiblocks/hv/vacuum_freezer.md (Chinese only, about the vacuum freezer 1002; a very long page)
//                  └ multiblocks/vacuum_freezer.md (English only, also about 1002)
//   changelog  index.md (Chinese and English, its only page)

import path from 'node:path'
import { writePackdata } from './fixture-dataset.ts'

const M = 'gregtech:gt.blockmachines'
const NEI = 'NotEnoughItems:neiFluidDisplay'

export const VF = { id: M, meta: 1002 }
export const EBF = { id: M, meta: 1000 }
/** How the guide writes quest 531: its UUID in base64. */
export const QUEST_531 = 'AAAAAAAAAAAAAAAAAAAFMQ=='

export const GUIDE_ITEMS = [
  { ...VF, name: '真空冷冻机', en: 'Vacuum Freezer' },
  { ...EBF, name: '工业高炉', en: 'Electric Blast Furnace' },
  { id: 'gregtech:gt.blockcasings2', meta: 1, name: '防冻机械方块', en: 'Frost Proof Machine Casing' },
  { id: 'gregtech:gt.blockcasings', meta: 11, name: '隔热机械方块', en: 'Heat Proof Machine Casing' },
  { id: 'gregtech:gt.blockcasings5', meta: 0, name: '白铜线圈方块', en: 'Cupronickel Coil Block' },
  { id: 'gregtech:gt.blockcasings5', meta: 1, name: '坎塔尔线圈方块', en: 'Kanthal Coil Block' },
  { id: 'gregtech:gt.metaitem.01', meta: 17305, name: '钢板', en: 'Steel Plate' },
  { id: 'minecraft:furnace', meta: 0, name: '熔炉', en: 'Furnace' },
  { id: 'minecraft:dirt', meta: 0, name: '泥土', en: 'Dirt' },
  // The "fluid display" item NEI makes for a fluid
  { id: NEI, meta: 7, name: '液氧', en: 'Liquid Oxygen' },
]

/**
 * A long passage at the end of the vacuum freezer page: forty similar sentences that make the page longer than what
 * is read at a time.
 */
const TROUBLE = Array.from({ length: 40 }, (_, n) => `- 第 ${n + 1} 条：检查能源仓、维护仓和输入输出总线有没有装反，再数一数防冻机械方块够不够 16 个。`).join('\n')

/** The pages, one per language. */
export const GUIDE_PAGES: Record<string, unknown>[] = [
  { "book": "changelog", "lang": "en_us", "path": "index.md", "title": "What's New",
    text: `# What's New

The wait is over, <PlayerName />.` },
  { "book": "changelog", "lang": "zh_cn", "path": "index.md", "title": "2.9 新内容",
    text: `# 2.9 新内容

久等了，<PlayerName />。` },
  { "book": "gregtech", "lang": "en_us", "path": "index.md", "title": "GT New Horizons",
    text: `# GT New Horizons

Welcome, <PlayerName />.` },
  { "book": "gregtech", "lang": "en_us", "path": "multiblocks/multiblocks_index.md", "title": "Multiblock Machines", "position": 20, "parent": "index.md",
    text: `# Multiblock Machines

<Category name="machines" rows="4" />` },
  { "book": "gregtech", "lang": "en_us", "path": "multiblocks/vacuum_freezer.md", "title": "Vacuum Freezer", "items": [{"id": "gregtech:gt.blockmachines", "meta": 1002}], "categories": ["machines"], "parent": "multiblocks/multiblocks_index.md",
    text: `# Vacuum Freezer

The <ItemLink id="gregtech:gt.blockmachines:1002" /> cools hot ingots. Hello, <PlayerName />.` },
  { "book": "gregtech", "lang": "en_us", "path": "power/cable.md", "title": "Wires and Cables", "position": 10, "parent": "index.md",
    text: `# Wires and Cables

Cables lose power over distance.` },
  { "book": "gregtech", "lang": "zh_cn", "path": "index.md", "title": "GT 新视野", "icon": {"id": "gregtech:gt.blockmachines", "meta": 1000},
    text: `# GT 新视野

这本书讲 GregTech 的机器。<PlayerName />，从这里开始：

<SubPages />` },
  { "book": "gregtech", "lang": "zh_cn", "path": "multiblocks/hv/vacuum_freezer.md", "title": "真空冷冻机", "position": 10, "icon": {"id": "gregtech:gt.blockmachines", "meta": 1002}, "items": [{"id": "gregtech:gt.blockmachines", "meta": 1002}], "quests": ["AAAAAAAAAAAAAAAAAAAFMQ=="], "categories": ["machines"], "author": "Skorched", "date": "2026-05-27", "parent": "multiblocks/multiblocks_index.md",
    text: `# 真空冷冻机

<GameScene interactive={true} wrap="square" align="right" width ="320" height="280">
  <ImportStructureLib controller="gregtech:gt.blockmachines:1002" tier={2} />
</GameScene>

<ItemImage id="gregtech:gt.blockmachines:1002" /><ItemLink id="gregtech:gt.blockmachines:1002" showIcon="left" />（俗称“冰箱”）把[工业高炉](../lv/electric_blast_furnace.md)出的热锭冷却成普通锭，冷却液用<ItemLink id="NotEnoughItems:neiFluidDisplay:7" />，也有人用<ItemLink id="gregtech:gt.metaitem.99:5" />。电怎么接见[导线](/power/cable.md#线损)，官网在[这里](https://example.org/vf.md)。任务：<QuestLink id="AAAAAAAAAAAAAAAAAAAFMQ==" />。

| 部件 | 数量 |
| --- | --- |
| <ItemLink id="gregtech:gt.blockcasings2:1" showIcon="left" /> | <Color id="RED">至少 16 个</Color> |
| 能源仓<Tooltip label="哪种">普通的和多安的都行</Tooltip> | 1 个<br>任意位置 |

## 合成

<RecipesFor id="gregtech:gt.blockmachines:1002" />

<RecipeFor id="gregtech:gt.blockcasings2:1" handlerId="gt.recipe.assembler" input="gregtech:gt.metaitem.01:17305" />

指令 \`/gt <player> freeze\` 里的尖括号是字，\`<PlayerName />\` 写在代码里也是字。<Mystery kind="x">没见过的标签</Mystery>

![结构图](../../assets/vacuum_freezer.png)

## 故障排查

${TROUBLE}` },
  { "book": "gregtech", "lang": "zh_cn", "path": "multiblocks/lv/electric_blast_furnace.md", "title": "工业高炉", "position": 5, "items": [{"id": "gregtech:gt.blockmachines", "meta": 1000}, {"id": "gregtech:gt.blockcasings5", "meta": 0}], "categories": ["machines"], "parent": "multiblocks/multiblocks_index.md",
    text: `# 工业高炉

<GameScene zoom="2">
  <ImportStructure src="../../assets/ebf_built.snbt" />
  <IsometricCamera yaw="195" pitch="30" />
  <Block id="minecraft:furnace" x="2" y="1" z="0" facing="north" />
  <RemoveBlocks id="minecraft:dirt" />
  <BoxAnnotation min="0 0 0" max="3 1 3" color="#00ff1a">
    底层一圈是<ItemLink id="gregtech:gt.blockcasings:11" />。
  </BoxAnnotation>
  <TextAnnotation pos="1 3 1" text="消声仓放在顶上正中" />
  <LineAnnotation from="0 0 0" to="0 3 0" color="#ff0000" />
</GameScene>

<GameScene>
  <ImportPonder src="../../assets/ebf_ponder.json" />
</GameScene>

<Row gap="20">
  <Column>
    线圈：<ItemImage id="gregtech:gt.blockcasings5:0" scale="4" />
    <BlockImage id="gregtech:gt.blockcasings5" meta="1" scale="4" />
  </Column>
</Row>

<FunctionGraph title="炉温与耗电" xLabel="炉温 (K)" yLabel="耗电倍率" xRange="1800..5400">
  <Function expr="0.95^((x-1800)/900)" label="每 900K 省 5%" domain="1800..5400" />
</FunctionGraph>

<ContentTabs title="配方表">
<Tab title="按电压分">
铝要 MV。
</Tab>
</ContentTabs>

<FloatingImage src="../../assets/ebf_gui.png" title="高炉界面" align="left">
  <ImageAnnotation>右上角是炉温</ImageAnnotation>
</FloatingImage>

<RecipesUsage id="gregtech:gt.blockcasings5:0" />` },
  { "book": "gregtech", "lang": "zh_cn", "path": "multiblocks/multiblocks_index.md", "title": "多方块机器", "position": 20, "parent": "index.md",
    text: `# 多方块机器

## 机器一览

<Category name="machines" rows="4" />` },
  { "book": "gregtech", "lang": "zh_cn", "path": "power/cable.md", "title": "导线与线缆", "position": 10, "parent": "index.md",
    text: `# 导线与线缆

电流越大，线损越大：<Latex formula="P = U \\times I" />。按 <KeyBind id="key.gt.wire" /> 看导线的参数。

## 线损

每一格导线都会损耗电压。` },
]

/**
 * Writes packdata with a guide into dir/packdata and returns that directory: the pages above, an item table, a recipe
 * that uses liquid oxygen and a quest, from which the guide gets the names of items, fluids and quests. With
 * opts.guide false no guide is written (for looking at "this data isn't there").
 */
export function buildGuidePackdata(dir: string, opts: { guide?: boolean } = {}): string {
  return writePackdata(path.join(dir, 'packdata'), {
    ...(opts.guide !== false ? { guide: GUIDE_PAGES } : {}),
    items: GUIDE_ITEMS,
    handlers: [{ key: 'gt.recipe.vacuumfreezer', name: '急冻', mod: 'GregTech', machines: [VF], read: 'gregtech' }],
    recipes: [{ h: 'gt.recipe.vacuumfreezer', in: [{ id: 'gregtech:gt.metaitem.01', meta: 17305, n: 1 }], out: [{ id: 'gregtech:gt.metaitem.01', meta: 17305, n: 1 }], fin: [{ f: 'liquidoxygen', name: '液氧', mb: 1000 }], eut: 480, ticks: 100 }],
    quests: [{ id: '531', name: '冰箱造好了', desc: '', lines: ['hv'], pre: [], tasks: [], rewards: [] }],
    questLines: [{ id: 'hv', name: 'HV', desc: '', quests: ['531'] }],
  })
}
