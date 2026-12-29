// The in-game guide: read_guide (contents, search by words, search by item, read a page), the line "the guide has a
// page on this" in other tools, the fact stated in the prompt, and the panel's read-only endpoints.
// The data is fixture-guide.ts's small guide; the entry points are the tools the model uses (both lines) and the
// panel's HTTP API.

import assert from 'node:assert/strict'
import { describe, it as base } from 'vitest'
import { DesignWorkspace } from '../src/design/index.ts'
import { setFallbackLanguage } from '../src/i18n/index.ts'
import type { PackData } from '../src/packdata/index.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { LINE_TOOLS, runTool } from '../src/tools/index.ts'
import type { LineName } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/types.ts'
import { FakeGame, chat, helperCalls, lineCalls, makeAgent, modelCalls, reply, told } from './agent-harness.ts'
import { EBF, GUIDE_ITEMS, VF, buildGuidePackdata } from './fixture-guide.ts'
import { writePackdata } from './fixture-dataset.ts'
import { writeStructureFixture } from './fixture-structures.ts'
import { openPackData, reachable, tmpDir } from './helpers.ts'
import { hears, ok, toolContext } from './tool-harness.ts'

const it = base.extend('f', () => setup())

interface Fixture {
  packdata: PackData
  log: string[]
  dir: string
  game: FakeGame
  /** Calls read_guide once as the model does (line: which line; cap: the limit for a single tool result). */
  read(input: unknown, opts?: { line?: LineName; cap?: number }): Promise<{ text: string; data: any; isError: boolean }>
  call(name: string, input: unknown): Promise<{ text: string; data: any; isError: boolean }>
}

function setup(opts: { guide?: boolean } = {}): Fixture {
  const tmp = tmpDir()
  const dir = buildGuidePackdata(tmp.dir, opts)
  writeStructureFixture(dir)
  const log: string[] = []
  const packdata = openPackData(dir, (m) => log.push(m))
  // This is how it is set when the brain starts: items and fluids are both called by their display names
  useLocalNames(packdata.items, packdata.fluids)
  const game = new FakeGame()
  const ctx = (line: LineName, cap: number): ToolContext => toolContext(game, tmp.dir, { line, packdata, maxResultChars: () => cap, now: () => 0 })
  const call = async (name: string, input: unknown, line: LineName = 'work', cap = 20_000) => {
    const res = await runTool(LINE_TOOLS[line], ctx(line, cap), name, input)
    return { text: res.content, data: res.data as any, isError: res.isError === true }
  }
  return { packdata, log, dir, game, read: (input, o = {}) => call('read_guide', input, o.line ?? 'work', o.cap ?? 20_000), call: (name, input) => call(name, input) }
}

const VF_ID = `${VF.id}/${VF.meta}`
const VF_PAGE = 'gregtech:multiblocks/hv/vacuum_freezer.md'
const EBF_PAGE = 'gregtech:multiblocks/lv/electric_blast_furnace.md'

describe('the in-game guide', () => {
  it('Read in at startup with one line in the log: how many books, how many pages (two languages of the same path count as one)', ({ f }) => {
    assert.deepEqual(f.log.filter((line) => line.includes('guide')), ['In-game guide: 2 books, 7 pages.'])
  })

  it("These data weren't exported: the tool says truthfully that there are none, other tools work as usual without mentioning the guide, and the log doesn't mention it", async () => {
    const f = setup({ guide: false })
    assert.equal(f.packdata.guide, undefined)
    assert.deepEqual(f.log.filter((line) => line.includes('guide')), [])
    const res = await f.read({ query: '冷冻' })
    assert.deepEqual([res.isError, res.text], [true, 'This brain has no in-game guide: its packdata has no guide pages.'])
    assert.equal((await f.call('find_item', { query: '真空冷冻机' })).text.includes('guide'), false)
  })

  it('Without parameters: which books there are, how many pages each has and which chapters are at the top, and nothing else', async ({ f }) => {
    assert.equal(
      (await f.read({})).text,
      [
        'The in-game guide of this pack (the book players open with G): 2 book(s), 7 pages. A page that exists in English is given in English; 2 exist in Chinese only.',
        '- changelog "What\'s New": 1 page (changelog:index.md)',
        '- gregtech "GT New Horizons": 6 pages, 2 of them in Chinese only. Top: Wires and Cables, Multiblock Machines',
      ].join('\n'),
    )
  })

  it("A book's table of contents: a line per page, indented by level; what exists in both languages at the same path is listed only once (by its English name), and what exists only in Chinese is listed as usual and marked [zh]; under looks only at what is below a page", async ({ f }) => {
    const toc = await f.read({ book: 'gregtech' })
    assert.equal(
      toc.text,
      [
        'Pages of the guide book gregtech: 6. Each line is title — path; read one with path: "gregtech:<path>". [zh]: in Chinese only.',
        '- GT New Horizons — index.md',
        '  - Wires and Cables — power/cable.md',
        '  - Multiblock Machines — multiblocks/multiblocks_index.md',
        '    - 工业高炉 [zh] — multiblocks/lv/electric_blast_furnace.md',
        '    - 真空冷冻机 [zh] — multiblocks/hv/vacuum_freezer.md',
        '    - Vacuum Freezer — multiblocks/vacuum_freezer.md',
      ].join('\n'),
    )
    // A program gets all pages of the book, each with its parent
    assert.deepEqual(
      toc.data.pages.map((p: any) => [p.path, p.title, p.lang, p.english ?? false, p.parent ?? null]),
      [
        ['gregtech:index.md', 'GT New Horizons', 'en_us', true, null],
        ['gregtech:power/cable.md', 'Wires and Cables', 'en_us', true, 'gregtech:index.md'],
        ['gregtech:multiblocks/multiblocks_index.md', 'Multiblock Machines', 'en_us', true, 'gregtech:index.md'],
        [EBF_PAGE, '工业高炉', 'zh_cn', false, 'gregtech:multiblocks/multiblocks_index.md'],
        [VF_PAGE, '真空冷冻机', 'zh_cn', false, 'gregtech:multiblocks/multiblocks_index.md'],
        ['gregtech:multiblocks/vacuum_freezer.md', 'Vacuum Freezer', 'en_us', false, 'gregtech:multiblocks/multiblocks_index.md'],
      ],
    )
    const under = await f.read({ book: 'gregtech', under: 'multiblocks/multiblocks_index.md' })
    assert.match(under.text, /^Pages of the guide book gregtech under "Multiblock Machines": 4\. /)
    assert.equal(under.text.includes('power/cable.md'), false)
    // The contents are longer than fits at once: the deeper level is folded, stating how many pages are below and how
    // to see them
    const folded = await f.read({ book: 'gregtech' }, { cap: 450 })
    assert.match(folded.text, /\n {2}- Multiblock Machines — multiblocks\/multiblocks_index\.md \(\+3 below: under: "multiblocks\/multiblocks_index\.md"\)$/)
    assert.equal(folded.text.includes('vacuum_freezer'), false)
    // No such book
    assert.equal((await f.read({ book: 'thaumcraft' })).text, 'There is no book "thaumcraft" in the guide. Its books: changelog, gregtech.')
  })

  it('Reading a page: items are "name [id/meta]", recipe boxes, 3D scenes and pictures are each a sentence on "what the game shows here", layout tags leave only their text, links between pages can be used for reading as they are, and unknown tags and code stay as they are', async ({ f }) => {
    const res = await f.read({ path: VF_PAGE })
    const [head, body] = res.text.split('\n---\n')
    assert.equal(
      head,
      [
        `Guide page "真空冷冻机" — ${VF_PAGE}, Chinese (there is no English version). Written 2026-05-27 by Skorched.`,
        'About: Vacuum Freezer [gregtech:gt.blockmachines/1002].',
        'Under: "Multiblock Machines" (gregtech:multiblocks/multiblocks_index.md).',
        'Other pages about the same item: "Vacuum Freezer" (gregtech:multiblocks/vacuum_freezer.md).',
      ].join('\n'),
    )
    assert.equal(
      body!.split('\n## 故障排查\n')[0],
      [
        '# 真空冷冻机',
        '',
        // GameScene + ImportStructureLib: which machine's structure in 3D, and which tier
        '[3D scene shown here in the game: the structure of Vacuum Freezer [gregtech:gt.blockmachines/1002], tier 2]',
        '',
        // An icon right next to a link to the same item is mentioned only once; links between pages become book:path
        // (keeping #section); web addresses aren't touched;
        // fluid display items are told as fluids; those the item table doesn't have keep just the id; a quest is its
        // name plus its id
        'Vacuum Freezer [gregtech:gt.blockmachines/1002]（俗称“冰箱”）把[工业高炉](gregtech:multiblocks/lv/electric_blast_furnace.md)出的热锭冷却成普通锭，冷却液用Liquid Oxygen [fluid liquidoxygen]，也有人用[gregtech:gt.metaitem.99/5]。电怎么接见[导线](gregtech:power/cable.md#线损)，官网在[这里](https://example.org/vf.md)。任务："冰箱造好了" [quest 531]。',
        '',
        '| 部件 | 数量 |',
        '| --- | --- |',
        // Color keeps only the text; Tooltip is the label plus the tooltip in parentheses; <br> isn't known and stays
        // as it is
        '| Frost Proof Machine Casing [gregtech:gt.blockcasings2/1] | 至少 16 个 |',
        '| 能源仓哪种 (普通的和多安的都行) | 1 个<br>任意位置 |',
        '',
        '## 合成',
        '',
        '[the recipes for Vacuum Freezer [gregtech:gt.blockmachines/1002] are shown here in the game]',
        '',
        '[a recipe for Frost Proof Machine Casing [gregtech:gt.blockcasings2/1] is shown here in the game (handler gt.recipe.assembler; with input Steel Plate [gregtech:gt.metaitem.01/17305])]',
        '',
        // Angle brackets in code are text; tags never seen before are kept as they are
        '指令 `/gt <player> freeze` 里的尖括号是字，`<PlayerName />` 写在代码里也是字。<Mystery kind="x">没见过的标签</Mystery>',
        '',
        '[image shown here in the game: 结构图 (vacuum_freezer.png)]',
        '',
      ].join('\n'),
    )
    // A program gets the whole page as text, where each section begins, the items it is about, and the quests
    // attached to it
    assert.equal(res.data.text, body)
    assert.deepEqual(res.data.sections.map((s: any) => [s.level, s.title]), [[1, '真空冷冻机'], [2, '合成'], [2, '故障排查']])
    assert.deepEqual([res.data.path, res.data.title, res.data.lang, res.data.parent, res.data.items, res.data.quests, res.data.author, res.data.date], [VF_PAGE, '真空冷冻机', 'zh_cn', 'gregtech:multiblocks/multiblocks_index.md', [VF_ID], ['AAAAAAAAAAAAAAAAAAAFMQ=='], 'Skorched', '2026-05-27'])
  })

  it('Reading a page: what is placed in a scene and the text of its annotations are all there, charts keep their title, axes and curve formulas, tabs keep their titles, floating pictures keep title and annotation, and formulas and keys stay as they are', async () => {
    setFallbackLanguage('zho')
    const f = setup()
    const body = (await f.read({ path: EBF_PAGE })).text.split('\n---\n')[1]
    assert.equal(
      body,
      [
        '# 工业高炉',
        '',
        // ImportStructure, Block and RemoveBlocks are what is placed in the scene; IsometricCamera is only the view
        // and isn't kept; lines without text aren't kept
        '[3D scene shown here in the game: a built example (ebf_built.snbt); the block 熔炉 [minecraft:furnace] at (2,1,0) facing north; without the blocks 泥土 [minecraft:dirt]]',
        '- note on the scene, box (0 0 0) to (3 1 3): 底层一圈是隔热机械方块 [gregtech:gt.blockcasings/11]。',
        '- note on the scene, label at (1 3 1): 消声仓放在顶上正中',
        '',
        '[3D scene shown here in the game: an animation (ebf_ponder.json)]',
        '',
        // Row and Column keep only the text inside (without the indentation that was there to fit into the tag)
        '线圈：白铜线圈方块 [gregtech:gt.blockcasings5/0]',
        '[picture of the block 坎塔尔线圈方块 [gregtech:gt.blockcasings5/1] shown here in the game]',
        '',
        '[graph shown here in the game: 炉温与耗电; x: 炉温 (K); y: 耗电倍率; x from 1800..5400]',
        '- curve "每 900K 省 5%": 0.95^((x-1800)/900) (x in 1800..5400)',
        '',
        '配方表',
        '',
        '**按电压分**',
        '',
        '铝要 MV。',
        '',
        '[image shown here in the game: 高炉界面 (ebf_gui.png)] 右上角是炉温',
        '',
        '[the recipes that use 白铜线圈方块 [gregtech:gt.blockcasings5/0] are shown here in the game]',
      ].join('\n'),
    )
    const cable = (await f.read({ path: 'gregtech:power/cable.md' })).text
    assert.ok(cable.includes('电流越大，线损越大：$P = U \\times I$。按 [key binding key.gt.wire] 看导线的参数。'))
  })

  it('Reading a page: <SubPages /> and <Category /> list the pages they point to (which can be read as they are); <PlayerName /> is a neutral word', async () => {
    setFallbackLanguage('zho')
    const f = setup()
    const index = await f.read({ path: 'gregtech:index.md' })
    assert.equal(
      index.text,
      [
        'Guide page "GT 新视野" — gregtech:index.md, Chinese; english: true gives the English version.',
        'Sub-pages: 2 — "导线与线缆" (gregtech:power/cable.md), "多方块机器" (gregtech:multiblocks/multiblocks_index.md).',
        '---',
        '# GT 新视野',
        '',
        '这本书讲 GregTech 的机器。玩家，从这里开始：',
        '',
        '- 导线与线缆 (gregtech:power/cable.md)',
        '- 多方块机器 (gregtech:multiblocks/multiblocks_index.md)',
      ].join('\n'),
    )
    const machines = (await f.read({ path: 'gregtech:multiblocks/multiblocks_index.md' })).text.split('\n---\n')[1]
    assert.equal(machines, ['# 多方块机器', '', '## 机器一览', '', `- 工业高炉 (${EBF_PAGE})`, `- 真空冷冻机 (${VF_PAGE})`, '- Vacuum Freezer [en] (gregtech:multiblocks/vacuum_freezer.md)'].join('\n'))
  })

  it('Language: what exists in both at the same path is given in Chinese, saying that there is an English one and how to ask for it; what is only in English says truthfully that there is no Chinese version', async () => {
    setFallbackLanguage('zho')
    const f = setup()
    const zh = await f.read({ path: 'gregtech:power/cable.md' })
    assert.match(zh.text, /^Guide page "导线与线缆" — gregtech:power\/cable\.md, Chinese; english: true gives the English version\.\n/)
    const en = await f.read({ path: 'gregtech:power/cable.md', english: true })
    assert.equal(en.text, ['Guide page "Wires and Cables" — gregtech:power/cable.md, the English version.', 'Under: "GT 新视野" (gregtech:index.md).', '---', '# Wires and Cables', '', 'Cables lose power over distance.'].join('\n'))
    const only = await f.read({ path: 'gregtech:multiblocks/vacuum_freezer.md' })
    assert.equal(
      only.text,
      [
        'Guide page "Vacuum Freezer" — gregtech:multiblocks/vacuum_freezer.md, English (there is no Chinese version).',
        'About: 真空冷冻机 [gregtech:gt.blockmachines/1002].',
        'Under: "多方块机器" (gregtech:multiblocks/multiblocks_index.md).',
        `Other pages about the same item: "真空冷冻机" (${VF_PAGE}).`,
        '---',
        '# Vacuum Freezer',
        '',
        // On an English page items have their display names too; <PlayerName /> is "player" on an English page
        'The 真空冷冻机 [gregtech:gt.blockmachines/1002] cools hot ingots. Hello, player.',
      ].join('\n'),
    )
  })

  it('A page is longer than the limit of a single result: as much as fits is given, saying from which to which character, how many there are and how to read on, with where each section starts; reading on gets to the end; a program gets the whole text at once', async ({ f }) => {
    const first = await f.read({ path: VF_PAGE }, { cap: 3000 })
    assert.ok(first.text.length <= 3000, `${first.text.length} chars`)
    const total = first.data.text.length
    const tail = /\n---\n\[chars 0–(\d+) of (\d+) of this page\. The rest: the same path with offset: (\d+)\.\]\nIts sections \(offset: heading\): 0: # 真空冷冻机 · (\d+): ## 合成 · (\d+): ## 故障排查$/.exec(first.text)
    assert.ok(tail, first.text.slice(-300))
    const end = Number(tail[1])
    assert.deepEqual([Number(tail[2]), Number(tail[3])], [total, end])
    assert.ok(end > 1500 && end < total)
    // The part that is given is exactly the first end characters of the full text
    assert.equal(first.text.split('\n---\n')[1], first.data.text.slice(0, end).trim())
    // Reading on: from there to the end of the page, without repeating the list of sections
    const rest = await f.read({ path: VF_PAGE, offset: end }, { cap: 3000 })
    assert.match(rest.text, new RegExp(`\\n---\\n\\[chars ${end}–${total} of ${total} of this page\\. This is the end of the page\\.\\]$`))
    assert.equal(rest.text.split('\n---\n')[1], first.data.text.slice(end).trim())
    assert.ok(rest.text.includes('- 第 40 条：'))
    // A section's number can be used directly as offset; #section after path starts from that section as well
    const section = await f.read({ path: VF_PAGE, offset: Number(tail[5]) }, { cap: 3000 })
    assert.ok(section.text.split('\n---\n')[1]!.startsWith('## 故障排查\n\n- 第 1 条：'))
    const anchored = await f.read({ path: `${VF_PAGE}#合成` }, { cap: 3000 })
    assert.ok(anchored.text.split('\n---\n')[1]!.startsWith('## 合成\n\n[the recipes for Vacuum Freezer'))
    const missing = await f.read({ path: `${VF_PAGE}#没有这一节` })
    assert.match(missing.text, /^Guide page "真空冷冻机" — [^\n]+ No heading of this page matches "#没有这一节": this is from the top\.\n/)
  })

  it('Finding by words: in titles, in the text as it reads, and in the names (Chinese and English) of the items a page is about; all words have to be there; title matches come first; a short piece around the match is given', async () => {
    setFallbackLanguage('zho')
    const f = setup()
    // "防冻" isn't in the original (which has <ItemLink id=…>) and appears only once it is turned into text
    const casing = await f.read({ query: '防冻' })
    assert.match(casing.text, new RegExp(`^1 guide page\\(s\\) match "防冻", title matches first\\. Read one with path\\.\\n- 真空冷冻机 — ${VF_PAGE.replace(/[.]/g, '\\.')}\\n    [^\\n]*防冻机械方块 \\[gregtech:gt\\.blockcasings2/1\\][^\\n]*$`))
    // English name: the English page whose title matches comes first; the item the Chinese page is about has this
    // English name too
    const english = await f.read({ query: 'vacuum freezer' })
    assert.deepEqual(english.data.hits.map((h: any) => [h.path, h.score]).slice(0, 2), [['gregtech:multiblocks/vacuum_freezer.md', 3], [VF_PAGE, 2]])
    // Each of the two words is on a page of its own: together they find nothing
    assert.equal((await f.read({ query: '损耗 冰箱' })).text, 'No guide page has all the words of "损耗 冰箱" in its title, its text or the name of the item it is about. The guide is searched in the language of each page (Chinese where there is one).')
    assert.deepEqual((await f.read({ query: '线损' })).data.hits.map((h: any) => h.path), ['gregtech:power/cable.md', VF_PAGE])
    // Search in only one book
    assert.deepEqual((await f.read({ query: '久等', book: 'changelog' })).data.hits.map((h: any) => h.path), ['changelog:index.md'])
    assert.equal((await f.read({ query: '久等', book: 'gregtech' })).data.matched, 0)
  })

  it("Finding the pages about an item: those in the bot's language first, and those only in the other one are listed too; when no page is about it, that is said truthfully", async ({ f }) => {
    assert.equal(
      (await f.read({ query: VF_ID })).text,
      ['2 guide page(s) about Vacuum Freezer [gregtech:gt.blockmachines/1002]. Read one with path.', '- Vacuum Freezer — gregtech:multiblocks/vacuum_freezer.md', '- 真空冷冻机 [zh] — gregtech:multiblocks/hv/vacuum_freezer.md'].join('\n'),
    )
    assert.equal(
      (await f.read({ query: 'gregtech:gt.metaitem.01/17305' })).text,
      'No guide page names Steel Plate [gregtech:gt.metaitem.01/17305] as its subject. A page can still mention it in its text: its name as "query" searches the text.',
    )
    // Another meta of this id has a page
    assert.equal(
      (await f.read({ query: `${VF.id}/5` })).text,
      'No guide page names gregtech:gt.blockmachines/5 as its subject (other metas of gregtech:gt.blockmachines have pages: "query" gregtech:gt.blockmachines alone lists them). A page can still mention it in its text: its name as "query" searches the text.',
    )
  })

  it('query read as an item id or as words: "mod:name/meta" is the pages about that item, "mod:name" alone or with "/*" the pages about any meta of it, and anything else is searched for as words', async ({ f }) => {
    const about = await f.read({ query: ` ${VF_ID} ` })
    assert.match(about.text, /^2 guide page\(s\) about Vacuum Freezer \[gregtech:gt\.blockmachines\/1002\]\. Read one with path\.\n/)
    assert.deepEqual(about.data.pages.map((p: any) => p.path), ['gregtech:multiblocks/vacuum_freezer.md', VF_PAGE])
    // The id alone: every page about an item of that id, whichever meta (the freezer's two and the furnace's one)
    const any = await f.read({ query: VF.id })
    assert.match(any.text, /^3 guide page\(s\) about /)
    assert.deepEqual(any.data.pages.map((p: any) => p.path).sort(), [EBF_PAGE, VF_PAGE, 'gregtech:multiblocks/vacuum_freezer.md'].sort())
    assert.deepEqual((await f.read({ query: `${VF.id}/*` })).data, any.data)
    // An id no page is about, with and without a meta: said as it is, and nothing is searched for
    const none = await f.read({ query: 'minecraft:stick' })
    assert.deepEqual([none.isError, none.data], [false, { pages: [] }])
    assert.match(none.text, /^No guide page names minecraft:stick as its subject\. A page can still mention it in its text: its name as "query" searches the text\.$/)
    // Words, the item's name among them: a search of titles, text and item names
    const words = await f.read({ query: 'vacuum freezer' })
    assert.match(words.text, /^3 guide page\(s\) match "vacuum freezer", title matches first\. Read one with path\.\n/)
    assert.equal(words.data.matched, 3)
    assert.equal('pages' in words.data, false)
  })

  it('A wrong page: it says truthfully that there is none and lists pages with the same file name', async ({ f }) => {
    const res = await f.read({ path: 'gregtech:multiblocks/mv/vacuum_freezer.md' })
    assert.equal(res.isError, true)
    assert.equal(
      res.text,
      `There is no guide page "gregtech:multiblocks/mv/vacuum_freezer.md". A page is written book:path, e.g. "gregtech:index.md". Pages with that file name: ${VF_PAGE} "真空冷冻机", gregtech:multiblocks/vacuum_freezer.md "Vacuum Freezer". read_guide {book} lists a book's pages; {query} searches.`,
    )
  })

  it('When other tools mention an item they add a line "the guide has a page on this" (the page\'s name and how to read it): find_item, find_structure, inspect_block, find_machines; what the guide doesn\'t have gets none', async ({ f }) => {
    const note = `in the guide: "Vacuum Freezer" — read_guide {path: "gregtech:multiblocks/vacuum_freezer.md"} (+1 more: read_guide {query: "gregtech:gt.blockmachines/1002"})`
    // find_item: when more than one page is about it, the first is written, with how many more there are and how to
    // list them
    const items = await f.call('find_item', { query: '真空冷冻机' })
    assert.ok(items.text.includes(`- Vacuum Freezer [gregtech:gt.blockmachines/1002] (真空冷冻机): `) && items.text.includes(`; ${note}`), items.text)
    assert.equal((await f.call('find_item', { query: '钢板' })).text.includes('guide'), false)
    // When find_item finds many items (more than five) it doesn't add the line to each, and the end says how many of
    // them have a page in the guide and how to see it for one
    // The seven gregtech items of the item table, and what only the structure data has: three controllers and eight
    // blocks they are built of
    const many = await f.call('find_item', { query: 'gregtech' })
    assert.equal(many.data.total, 18)
    assert.equal(many.text.includes('in the guide:'), false)
    // The structure data brings tooltips, so the line about them follows
    assert.ok(many.text.endsWith('\n3 of these have a page in the in-game guide: read_guide {query: "id/meta"} lists the pages about one.\nTooltips are given when 5 or fewer items are listed: find_item {query: "<id/meta>"} is that one item.'), many.text)
    // find_structure
    const structure = await f.call('find_structure', { query: '工业高炉' })
    assert.ok(structure.text.includes(`\nIn the guide: "工业高炉" [zh] — read_guide {path: "${EBF_PAGE}"}\n`), structure.text)
    assert.equal((await f.call('find_structure', { query: '大型蒸汽离心机' })).text.includes('guide'), false)
    // inspect_block: a machine's meta in the world isn't the item's meta, and which item it is follows from the
    // English name the body gives
    f.game.handlers['world.block'] = (p) =>
      p.x === 1
        ? { id: VF.id, meta: 3, name: 'Vacuum Freezer', solid: true, tileEntity: true }
        : p.x === 2
          ? // A machine whose name isn't in the item table: its meta in the world happens to be 1002, which isn't used to recognize it (a machine's meta isn't the item's)
            { id: VF.id, meta: 1002, name: 'Some Unknown Machine', solid: true, tileEntity: true }
          : // An ordinary block (no tile entity): its meta in the world is the item's meta
            { id: 'gregtech:gt.blockcasings5', meta: 0, solid: true }
    const block = await f.call('inspect_block', { x: 1, y: 64, z: 1 })
    assert.equal(block.text, `(1,64,1): gregtech:gt.blockmachines/3 "Vacuum Freezer" [solid, tileEntity]\nI${note.slice(1)}`)
    assert.equal((await f.call('inspect_block', { x: 2, y: 64, z: 1 })).text.includes('guide'), false)
    assert.equal((await f.call('inspect_block', { x: 3, y: 64, z: 1 })).text, `(3,64,1): gregtech:gt.blockcasings5 [solid]\nIn the guide: "工业高炉" [zh] — read_guide {path: "${EBF_PAGE}"}`)
    // find_machines: two machines of the same kind, with the line only below the first
    f.game.handlers['world.machines'] = () => ({
      machines: [
        // The id + meta the body gives for a machine is the pair it has as an item
        { x: 1, y: 64, z: 1, name: 'Vacuum Freezer', ...VF, kind: 'multiblock', formed: true, recipes: 'Vacuum Freezer', tier: 'HV', active: false, storedEU: 100 },
        { x: 9, y: 64, z: 1, name: 'Vacuum Freezer', ...VF, kind: 'multiblock', formed: true, recipes: 'Vacuum Freezer', tier: 'HV', active: false, storedEU: 100 },
        { x: 5, y: 64, z: 5, name: 'Electric Blast Furnace', ...EBF, kind: 'multiblock', formed: true, recipes: 'Blast Furnace', tier: 'MV', active: false, storedEU: 100 },
      ],
      total: 3,
    })
    f.game.handlers['world.containers'] = () => ({ containers: [], total: 0, offset: 0 })
    const machines = (await f.call('find_machines', {})).text
    assert.equal(machines.split(note).length - 1, 1, machines)
    assert.ok(machines.includes(`    in the guide: "工业高炉" [zh] — read_guide {path: "${EBF_PAGE}"}`), machines)
    assert.ok(machines.indexOf(note) < machines.indexOf('(9,64,1)'), 'under the first of the two freezers')
  })
})

describe('finding machines by name: Chinese and English names both count', () => {
  it("find_structure's name: the Chinese name in the structure data and the English name of the controller in the item table both count, and several words have to be in the same name", async ({ f }) => {
    const zh = await f.call('find_structure', { query: '工业高炉' })
    const en = await f.call('find_structure', { query: 'electric blast furnace' })
    assert.match(zh.text, /^Electric Blast Furnace \[gregtech:gt\.blockmachines\/1000\]: a multiblock machine with 6 tier\(s\)/)
    assert.equal(en.text, zh.text)
    // Part of the name will do too (ignoring case in English)
    assert.equal((await f.call('find_structure', { query: 'Blast' })).text, zh.text)
    // In neither kind of name
    assert.equal(
      (await f.call('find_structure', { query: 'fusion reactor' })).text,
      'No multiblock machine whose Chinese or English name contains "fusion reactor" is in the structure data. Try a shorter part of the name, or find the controller with find_item and give its id.',
    )
  })

  it("find_machines' name: filtering by the Chinese name works too (the body knows only the English names, so everything in range is asked for and filtered here); an English name is left to the body to filter as before", async ({ f }) => {
    const machines = [
      { x: 1, y: 64, z: 1, name: 'Vacuum Freezer', ...VF, kind: 'multiblock', formed: true, recipes: 'Vacuum Freezer', recipeKey: 'gt.recipe.vacuumfreezer', tier: 'HV', active: false, storedEU: 100 },
      { x: 5, y: 64, z: 5, name: 'Electric Blast Furnace', ...EBF, kind: 'multiblock', formed: true, recipes: 'Blast Furnace', tier: 'MV', active: false, storedEU: 100 },
    ]
    // The body filters by its own English names
    f.game.handlers['world.machines'] = (p) => {
      const word = typeof p.name === 'string' ? p.name.toLowerCase() : undefined
      const kept = machines.filter((m) => word === undefined || m.name.toLowerCase().includes(word))
      return { machines: kept, total: kept.length }
    }
    f.game.handlers['world.containers'] = () => ({ containers: [], total: 0, offset: 0 })
    const zh = await f.call('find_machines', { query: '高炉' })
    assert.match(zh.text, /^1 GregTech machine\(s\) whose name or recipe type contains "高炉" within 32 blocks of you, nearest first\./)
    assert.ok(zh.text.includes('- (5,64,5) "Electric Blast Furnace"') && !zh.text.includes('Vacuum Freezer'), zh.text)
    // The Chinese name wasn't given to the body (which doesn't know it): everything in range was asked for
    assert.deepEqual(f.game.callsOf('world.machines').at(-1), { bot: 'Alu', radius: 32, limit: 60 })
    // The Chinese name of the recipe page counts too: the page the freezer runs is called "急冻", which isn't in its
    // own name
    assert.deepEqual((await f.call('find_machines', { query: '急冻' })).data.machines.map((m: any) => m.name), ['Vacuum Freezer'])
    // English name: given to the body as before
    const en = await f.call('find_machines', { query: 'Blast' })
    assert.deepEqual(f.game.callsOf('world.machines').at(-1), { bot: 'Alu', radius: 32, name: 'Blast' })
    assert.ok(en.text.includes('- (5,64,5) "Electric Blast Furnace"') && !en.text.includes('真空冷冻机'))
    // There are more machines in range than one request returns: say truthfully that only the nearest so many were
    // looked at
    f.game.handlers['world.machines'] = () => ({ machines, total: 75 })
    assert.ok((await f.call('find_machines', { query: '高炉' })).text.endsWith('\nOnly the nearest 2 of the 75 machines in range were looked at for that Chinese name: a smaller radius, or the English name, covers the others.'))
  })
})

describe('the in-game guide: the work line and helpers', () => {
  function agents(opts: { guide?: boolean } = {}) {
    const tmp = tmpDir()
    const dir = buildGuidePackdata(tmp.dir, opts)
    writeStructureFixture(dir)
    const packdata = openPackData(dir)
    useLocalNames(packdata.items, packdata.fluids)
    const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir, packdata }), packdata, helper: true })
    return h
  }

  it("The work line and a helper have read_guide and get the same thing from it; the talk line doesn't have it and asks; it can be called in programs too (it only looks things up), with the full text in data", async () => {
    const h = agents()
    const work = await modelCalls(h, 'read_guide', { query: VF_ID })
    const helper = await helperCalls(h, 'read_guide', { query: VF_ID }, 'Alu how does the freezer work')
    assert.deepEqual([work.isError, helper.isError], [false, false])
    assert.equal(work.content, helper.content)
    assert.match(work.content, /^2 guide page\(s\) about Vacuum Freezer /)
    for (const llm of [h.llm, h.helper!]) assert.ok(reachable(llm.requests[0]!.tools).includes('read_guide'))
    assert.equal(reachable(h.talk.requests[0]!.tools).includes('read_guide'), false)
    const talk = await lineCalls(h, 'talk', 'read_guide', { query: VF_ID }, 'Alu how does the freezer work')
    assert.deepEqual([talk.isError, talk.content], [true, `Not done: "read_guide" is a helper's tool, not the talk line's. Put what you want to know to ask: a helper looks it up with read_guide.`])
    // Called in a program written by a helper: it gets the whole page, without the limit for a single result
    await ok(helperCalls(h, 'run_program', { code: `const r = await tool('read_guide', { path: '${VF_PAGE}' }); return [r.ok, r.data.text.length, r.data.text.includes('第 40 条')]` }, 'Alu look again'), /\[true,\d{4},true\]/)
    // data.structure in a program takes machines by name: the Chinese name and the item table's English name
    // (ignoring case) both count
    await ok(modelCalls(h, 'run_program', { code: `return [data.structure('工业高炉').id, data.structure('electric blast furnace').name, data.structure('Fusion Reactor')]` }, 'Alu check the structure'), /\["gregtech:gt\.blockmachines\/1000","工业高炉",null\]/)
  })

  it("When the guide was read, both lines' prompts have the same statement of facts: the pack has this guide, the owner sees the same one, it was written by people, and for recipes and structures the exported data counts; without the guide there is no such section", async () => {
    const h = agents()
    await hears(h, chat('Steve', 'Alu are you there'), told('Go to the storage'))
    const section =
      '# In-game guide\nThe in-game guide (the book players open with G, 7 pages; read_guide) was written by people for version 2.9, around May 2026; for recipes and multiblock structures, the data exported from this client is what counts (find_recipes, find_structure).'
    for (const llm of [h.llm, h.talk]) assert.ok(llm.requests[0]!.system.includes(`\n\n${section}\n\n`), llm.requests[0]!.system.slice(-600))

    const bare = agents({ guide: false })
    bare.llm.enqueue(reply('OK'))
    await hears(bare, told('Go to the storage'))
    assert.equal(bare.llm.requests[0]!.system.includes('# In-game guide'), false)
  })
})

describe('wiki pages and redirects merged into the guide', () => {
  it('Prefers curated pack pages over wiki pages for items, rewrites wiki.gtnewhorizons.com links, and resolves redirects in path and search', async () => {
    const tmp = tmpDir()
    writePackdata(tmp.dir, {
      items: GUIDE_ITEMS,
      guide: [
        {
          book: 'gregtech',
          path: 'multiblocks/vacuum_freezer.md',
          lang: 'en_US',
          title: 'Vacuum Freezer',
          items: [VF],
          source: 'pack',
          text: '# Vacuum Freezer\n\nSee [Wiki VF](https://wiki.gtnewhorizons.com/wiki/Vacuum_Freezer) and [LV Goals](https://wiki.gtnewhorizons.com/wiki/Low_Voltage_(LV)#Goals).',
        },
        {
          book: 'wiki',
          path: 'multiblocks/vacuum_freezer.md',
          lang: 'en_US',
          title: 'Vacuum Freezer',
          items: [VF],
          source: 'wiki',
          text: '# Vacuum Freezer\n\n## Cooling\n\nUses liquid oxygen.',
        },
        {
          book: 'wiki',
          path: 'tiers/low_voltage_lv.md',
          lang: 'en_US',
          title: 'Low Voltage (LV)',
          items: [{ id: 'gregtech:gt.metaitem.01', meta: 17305 }],
          source: 'wiki',
          text: '# Low Voltage (LV)\n\nIntro.\n\n## Goals\n\nBuild a Bending Machine.',
        },
      ],
      guideRedirects: [
        { title: 'Vacuum Freezer', book: 'wiki', path: 'multiblocks/vacuum_freezer.md' },
        { title: 'VF', book: 'wiki', path: 'multiblocks/vacuum_freezer.md' },
        { title: 'Low Voltage (LV)', book: 'wiki', path: 'tiers/low_voltage_lv.md' },
        { title: 'LV', book: 'wiki', path: 'tiers/low_voltage_lv.md' },
        { title: 'LV Goals', book: 'wiki', path: 'tiers/low_voltage_lv.md', fragment: 'goals' },
      ],
    })
    const packdata = openPackData(tmp.dir)
    useLocalNames(packdata.items, packdata.fluids)
    const game = new FakeGame()
    const call = (name: string, input: unknown) => runTool(LINE_TOOLS.work, toolContext(game, tmp.dir, { line: 'work', packdata, now: () => 0 }), name, input)

    // 1. Pack page wins ahead of Wiki page for an item covered by both; Wiki-only item still surfaces its Wiki page
    const aboutVf = await call('read_guide', { query: VF_ID })
    assert.deepEqual((aboutVf.data as any).pages.map((p: any) => p.path), ['gregtech:multiblocks/vacuum_freezer.md', 'wiki:multiblocks/vacuum_freezer.md'])
    const steelItem = await call('find_item', { query: 'gregtech:gt.metaitem.01/17305' })
    assert.ok(steelItem.content.includes('in the guide: "Low Voltage (LV)" — read_guide {path: "wiki:tiers/low_voltage_lv.md"}'), steelItem.content)

    // 2. External wiki.gtnewhorizons.com URLs (including parentheses and #Section) rewrite to direct guide paths
    const packVf = await call('read_guide', { path: 'gregtech:multiblocks/vacuum_freezer.md' })
    assert.ok(packVf.content.includes('[Wiki VF](wiki:multiblocks/vacuum_freezer.md) and [LV Goals](wiki:tiers/low_voltage_lv.md#goals)'), packVf.content)

    // 3. Redirect titles and section redirects resolve in `path` and score as title matches in `query`
    const byAlias = await call('read_guide', { path: 'wiki:VF' })
    assert.equal((byAlias.data as any).path, 'wiki:multiblocks/vacuum_freezer.md')
    const byFragRedirect = await call('read_guide', { path: 'LV Goals' })
    assert.ok(byFragRedirect.content.split('\n---\n')[1]!.startsWith('## Goals\n\nBuild a Bending Machine.'), byFragRedirect.content)
    const searchAlias = await call('read_guide', { query: 'VF' })
    assert.deepEqual((searchAlias.data as any).hits.map((h: any) => [h.path, h.score]), [
      ['wiki:multiblocks/vacuum_freezer.md', 3],
      ['gregtech:multiblocks/vacuum_freezer.md', 1],
    ])
  })
})
