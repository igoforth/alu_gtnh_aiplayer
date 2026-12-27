// Local packdata: generator (tools/make-packdata.py) → data files → loaded by the brain → quest book tools.
// The client pack used is fixture-pack.ts's small sample; the real modpack isn't touched.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeAll, describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeError } from '../src/bridge/protocol.ts'
import { setFallbackLanguage } from '../src/i18n/index.ts'
import { loadPackData } from '../src/packdata/index.ts'
import type { PackData } from '../src/packdata/index.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { ALL_TOOLS, QuestProgressCache, runTool } from '../src/tools/index.ts'
import type { ToolContext, ToolResult } from '../src/tools/index.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { NIGHT_WATCH, TRAVEL_LINE, buildFixturePackdata, pythonMissing, runGenerator } from './fixture-pack.ts'
import { has, sharedTmpDir, tmpDir } from './helpers.ts'

type Json = Record<string, any>

function readJsonLines(file: string): Json[] {
  return fs
    .readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Json)
}

describe.skipIf(pythonMissing())('local packdata', () => {
  /** Generated once; the tests only read it. */
  let made: { zip: string; packdata: string }
  let quests: Map<string, Json>
  let lines: Json[]
  const shared = sharedTmpDir('aiplayer-packdata-')
  afterAll(shared.cleanup)
  beforeAll(() => {
    made = buildFixturePackdata(shared.dir)
    quests = new Map(readJsonLines(path.join(made.packdata, 'quests.jsonl')).map((q) => [q.id as string, q]))
    lines = (JSON.parse(fs.readFileSync(path.join(made.packdata, 'questlines.json'), 'utf8')) as Json).lines
  })

  describe('the generator: make-packdata.py quests', () => {
    it('One line per quest, with the id the server uses: a hexadecimal number without leading zeros for old quests, a full lowercase UUID for new ones', () => {
      assert.deepEqual([...quests.keys()].sort(), ['1', '2', '43', '47', '4a', '50', '51', '52', '53', '54', '60', NIGHT_WATCH].sort())
    })

    it("Names and descriptions are in Chinese, with the English originals kept separately; quests the modpack hasn't translated use the English from the quest file", () => {
      const motors = quests.get('47')!
      has(motors, { name: '基础制作：马达', en: 'Basic Crafting: Motors', descEn: 'Motors are little devices that turn electricity into motion. You will need a lot of them.' })
      const untranslated = quests.get('52')!
      has(untranslated, { name: 'Tools of the Trade 4 - Rubber Boots', desc: 'Some crops do not enjoy being stepped on.\n\nWear rubber boots.' })
      const steam = lines.find((l) => l.id === '2')!
      assert.deepEqual([steam.name, steam.en, steam.desc], ['第0.5阶 - 蒸汽时代', 'Tier 0.5 - Steam', '蒸汽动力。'])
    })

    it("Formatting marks in descriptions become plain text: color codes and [note] [warn] [url] are removed, %n is a line break, %% a percent sign, and [questlink] becomes that quest's name and id", () => {
      assert.equal(quests.get('1')!.desc, '欢迎来到格雷科技：新视野！\n\n先撸树，弄点木头。木头有 100% 的用处。')
      assert.equal(quests.get('47')!.desc, '电动马达把电变成转动，以后要用很多。\n\n磁化铁杆要用红石。\n详见 https://wiki.gtnewhorizons.com')
      assert.equal(quests.get('53')!.desc, '交面包或者曲奇，或者直接打个勾。做马达见“基础制作：马达”（任务 47）。')
    })

    it('Prerequisites and how they combine follow the quest file; chapters are in the order of QuestLinesOrder.txt, with prerequisite quests first within a chapter', () => {
      assert.deepEqual(quests.get('47')!.pre, ['43'])
      assert.deepEqual([quests.get('50')!.pre, quests.get('50')!.logic], [['2', '47'], 'OR'])
      assert.deepEqual([quests.get('51')!.pre, quests.get('51')!.logic], [['1', '2'], 'XOR'])
      assert.deepEqual([quests.get('1')!.pre, quests.get('1')!.logic], [[], 'AND'])
      // In the archive the directories are ordered alphabetically, GettingAround, Tier05Steam, Tier0StoneAge; the
      // order in the book is another matter
      assert.deepEqual(lines.map((l) => l.id), ['1', TRAVEL_LINE, '2'])
      const stone = lines[0]!.quests as string[]
      assert.deepEqual([...stone].sort(), ['1', '2', '54', NIGHT_WATCH].sort())
      assert.ok(stone.indexOf('1') < stone.indexOf('2'), 'quest 2 needs quest 1, so it comes after it')
      const steam = lines[2]!.quests as string[]
      assert.ok(steam.indexOf('43') < steam.indexOf('47'))
      // A quest can be in two chapters; an internal quest in no chapter is there too, just with empty lines
      assert.deepEqual(quests.get('4a')!.lines, [TRAVEL_LINE, '2'])
      assert.deepEqual([quests.get('60')!.lines, quests.get('60')!.visibility], [[], 'HIDDEN'])
    })

    it('Tasks and rewards: item id, meta and count, ore names, whether it is handed over, and hunting, locations, fluids, choose one, experience and quests completed along with it', () => {
      // One for which any variant will do (Damage 32767) has no meta
      assert.deepEqual(quests.get('1')!.tasks, [{ type: 'retrieval', items: [{ id: 'minecraft:log', count: 4, ore: 'logWood' }], consume: false }])
      assert.deepEqual(quests.get('43')!.tasks, [{ type: 'retrieval', items: [{ id: 'gregtech:gt.blockmachines', meta: 1246, count: 4 }], consume: true }])
      assert.deepEqual(quests.get('47')!.tasks, [
        { type: 'crafting', items: [{ id: 'gregtech:gt.metaitem.01', meta: 32600, count: 2 }], ignoreNBT: true, allow: ['craft', 'smelt'] },
        { type: 'optional_retrieval', items: [{ id: 'gregtech:gt.metaitem.01', meta: 23032, count: 2 }], consume: false },
      ])
      assert.deepEqual(quests.get(NIGHT_WATCH)!.tasks, [
        { type: 'hunt', target: 'Zombie', count: 10 },
        { type: 'location', location: { name: 'THE NETHER', dim: -1 } },
        { type: 'fluid', consume: false, fluids: [{ fluid: 'water', mb: 1000 }] },
      ])
      assert.deepEqual(quests.get('54')!.tasks[0].items, [
        { id: 'Forestry:beePrincessGE', meta: 0, count: 1, nbt: { Genome: { Chromosomes: [{ UID0: 'forestry.speciesForest', UID1: 'forestry.speciesForest' }] } } },
      ])
      assert.deepEqual(quests.get('2')!.rewards, [{ type: 'choice', items: [{ id: 'minecraft:bread', meta: 0, count: 8 }, { id: 'minecraft:torch', meta: 0, count: 16 }] }])
      const daily = quests.get('53')!
      assert.deepEqual([daily.repeat, daily.taskLogic], [72000, 'OR'])
      assert.deepEqual(daily.tasks[0], { type: 'retrieval', items: [{ id: 'minecraft:bread', meta: 0, count: 1 }, { id: 'minecraft:cookie', meta: 0, count: 1 }], anyOne: true, consume: true })
      assert.deepEqual(daily.rewards, [{ type: 'xp', amount: 3, levels: true }, { type: 'questcompletion', quest: '60' }])
    })

    it("meta.json records the source pack's name, the time of generation and the counts; what other subcommands recorded stays as it is", () => {
      const tmp = tmpDir()
      fs.writeFileSync(path.join(tmp.dir, 'meta.json'), JSON.stringify({ items: { source: 'nei-export', items: 12345 }, quests: { quests: 1 } }))
      const run = runGenerator(made.zip, tmp.dir)
      assert.equal(run.status, 0, run.stderr)
      const meta = JSON.parse(fs.readFileSync(path.join(tmp.dir, 'meta.json'), 'utf8')) as Json
      assert.deepEqual(meta.items, { source: 'nei-export', items: 12345 })
      assert.equal(meta.quests.source, 'Fixture-client.zip')
      assert.deepEqual([meta.quests.quests, meta.quests.lines], [12, 3])
      assert.ok(Math.abs(Date.parse(meta.quests.generatedAt) - Date.now()) < 60_000, `generatedAt is now: ${meta.quests.generatedAt}`)
    })
  })

  // ── The brain's side ──

  const NOW = 1_800_000_000_000

  /**
   * The context for the tools: real tools, real local packdata, and for the game a fake server that answers by method
   * name.
   */
  function setup(packdata: PackData) {
    const tmp = tmpDir()
    const game = new FakeGame()
    const clock = { now: NOW }
    const who: { defaultPlayer: string | undefined } = { defaultPlayer: 'Steve' }
    const bridge = new BridgeApi(game)
    const ctx: ToolContext = {
      botName: 'Alu',
      bridge,
      memory: new MemoryStore(tmp.dir, () => 300),
      manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals')),
      packdata,
      questProgress: new QuestProgressCache(bridge, () => clock.now),
      defaultPlayer: () => who.defaultPlayer,
      reminders: { add: (dueAt) => ({ id: 'r1', dueAt }) },
      hooks: {},
      now: () => clock.now,
    }
    // Steve has completed 1 and 2 (the same as the progress that comes with the mock bridge)
    game.handlers['quest.progress'] = (p) => ({ player: p.player, completed: ['1', '2'] })
    const run = (name: string, input: unknown = {}): Promise<ToolResult> => runTool(ALL_TOOLS, ctx, name, input)
    return { game, clock, who, run }
  }

  /** The quest ids in the lines of a search result, in order of appearance. */
  function idsIn(content: string): string[] {
    return content
      .split('\n')
      .filter((l) => l.startsWith('- '))
      .map((l) => l.slice(2).split(' ')[0]!)
  }

  describe('loading', () => {
    it("The packdata directory doesn't exist: there is nothing, the log says that the quest book asks the server instead, and the tools go through the server's three methods as before", async () => {
      const said: string[] = []
      const packdata = loadPackData(path.join(made.packdata, 'no-such-dir'), (m) => said.push(m))
      has(packdata, { quests: undefined, items: undefined })
      assert.match(said.join('\n'), /No packdata.*the quest book is asked of the server/)

      const s = setup(packdata)
      s.game.handlers['quest.lines'] = () => ({ lines: [{ name: 'Tier 0 - Stone Age', quests: 52, complete: 45, available: 3 }], quests: 3814 })
      const res = await s.run('list_quest_lines')
      assert.deepEqual(s.game.calls.map((c) => c.method), ['quest.lines'])
      assert.match(res.content, /^- Tier 0 - Stone Age: 45 \/ 3 \/ 52$/m)
    })

    it('With a quest book and without items.jsonl: the quest book loads as usual, and the log says that items show only id and meta', () => {
      const said: string[] = []
      const packdata = loadPackData(made.packdata, (m) => said.push(m))
      assert.equal(packdata.quests?.size, 12)
      assert.equal(packdata.items, undefined)
      assert.match(said.join('\n'), /Quest book: 12 quests, 3 chapters \(from Fixture-client\.zip/)
      assert.match(said.join('\n'), /No item table \(items\.jsonl\)/)
    })
  })

  describe('the quest book tools read the local packdata', () => {
    let packdata: PackData
    beforeAll(() => {
      packdata = loadPackData(made.packdata)
    })

    it('list_quest_lines: chapters in the book\'s order with their names; for progress the server is only asked "which are complete", and what can be done is worked out here', async () => {
      const s = setup(packdata)
      const res = await s.run('list_quest_lines')
      assert.equal(res.isError, undefined, res.content)
      assert.deepEqual(s.game.calls, [{ method: 'quest.progress', params: { player: 'Steve' } }])
      assert.deepEqual(res.content.split('\n'), [
        "The quest book has 12 quests in 3 chapters, in the book's order. Progress of Steve per chapter: done / can be done now / total.",
        // 1 and 2 are complete; the night watch and the queen bee have no prerequisites and are available now
        '- Tier 0 - Stone Age (第0阶 - 石器时代): 2 / 2 / 4',
        '- Getting Around... (游历四方……): 0 / 2 / 2',
        // 43 (its prerequisite 2 is complete), 4a (no prerequisites) and 50 (any one prerequisite) are available; 47,
        // 51 and 52 are locked
        '- Tier 0.5 - Steam (第0.5阶 - 蒸汽时代): 0 / 3 / 6',
      ])
    })

    it("find_quests by state only: it lists what the owner can do now, without locked ones, completed ones and internal quests the book doesn't show", async () => {
      const s = setup(packdata)
      const res = await s.run('find_quests', { state: 'available' })
      assert.equal(res.isError, undefined, res.content)
      assert.match(res.content, /^6 quest\(s\) match \(state available\) for Steve:/)
      assert.deepEqual(idsIn(res.content).sort(), ['43', '4a', '50', '53', '54', NIGHT_WATCH].sort())
      assert.match(res.content, /^- 43 "Wired, Weird\?!" \[Tier 0\.5 - Steam\] \(main\): available \{hand in\}$/m)
      // "每日面包" (daily bread) needs something handed in (taken) and a checkbox ticked: both have to be pressed in the
      // book by hand, which is marked at the end of the line, with the meaning of the marks explained at the
      // beginning
      assert.match(res.content, /^- 53 "Daily Bread" \[Getting Around\.\.\.\]: available \{hand in, tick\}$/m)
      assert.match(res.content.split('\n')[0]!, /\{…\}: what is done by hand in the quest book: "hand in" \(Detect\/Submit takes items\), "tick" \(a checkbox\), "pick one" \(a reward to choose\)\)$/)
      // 60 has no prerequisites and so is "available" too, but it is in no chapter
      assert.match(res.content, /^1 more fit but are left out: internal quests that are in no chapter/m)

      const locked = await s.run('find_quests', { state: 'locked' })
      // 51's prerequisite is "exactly one", so with both complete it is locked; 52's prerequisite points to a quest
      // that doesn't exist
      assert.deepEqual(idsIn(locked.content).sort(), ['47', '51', '52'])
      assert.deepEqual(idsIn((await s.run('find_quests', { state: 'complete' })).content).sort(), ['1', '2'])
      assert.deepEqual(s.game.calls.map((c) => c.method), ['quest.progress'], 'nothing but the progress is asked of the server, and only once')
    })

    it('find_quests by words: Chinese or English, in names and descriptions, with matches in the name first', async () => {
      const s = setup(packdata)
      // "马达" (motor) is in the name of 47 and also in the description of 53
      assert.deepEqual(idsIn((await s.run('find_quests', { query: '马达' })).content), ['47', '53'])
      assert.deepEqual(idsIn((await s.run('find_quests', { query: 'motors' })).content), ['47'])
      // A word that only the English original name has
      assert.deepEqual(idsIn((await s.run('find_quests', { query: 'skies' })).content), ['4a'])
      // Words that only occur in descriptions: a Chinese description, an English description
      assert.deepEqual(idsIn((await s.run('find_quests', { query: '红石' })).content), ['47'])
      assert.deepEqual(idsIn((await s.run('find_quests', { query: 'hover' })).content), ['4a'])
      // Several words all have to match; a quest the pack didn't translate can be found in English
      assert.deepEqual(idsIn((await s.run('find_quests', { query: '面包 曲奇' })).content), ['53'])
      assert.deepEqual(idsIn((await s.run('find_quests', { query: 'Rubber boots' })).content), ['52'])
      const none = await s.run('find_quests', { query: '核聚变' })
      assert.equal(none.content, 'No quest matches (words "核聚变") for Steve.')
    })

    it("find_quests by chapter: a part of the chapter's Chinese or English name; it can be combined with words and state; when no chapter matches it says so", async () => {
      const s = setup(packdata)
      assert.deepEqual(idsIn((await s.run('find_quests', { line: '蒸汽' })).content).sort(), ['43', '47', '4a', '50', '51', '52'])
      assert.deepEqual(idsIn((await s.run('find_quests', { line: 'steam', state: 'available' })).content).sort(), ['43', '4a', '50'])
      // 4a is in two chapters: the result names the chapter that was filtered for
      const travel = await s.run('find_quests', { line: 'Getting Around', query: '背包' })
      assert.deepEqual(travel.content.split('\n').slice(1), ['- 4a "Take to the Skies" [Getting Around...]: available'])
      const wrong = await s.run('find_quests', { line: '核物理' })
      assert.equal(wrong.isError, true)
      assert.match(wrong.content, /No chapter of the quest book has "核物理" in its name/)
    })

    it('find_quests pages when there are many results: how many there are and which page this is, with none missing and none twice over all pages', async () => {
      const s = setup(packdata)
      const first = await s.run('find_quests', { limit: 5 })
      // The book has 11 quests in all (not counting the internal one)
      assert.match(first.content, /^11 quests match for Steve\. This is page 1 of 3 \(quests 1-5\); pass page 2 for the next ones/)
      const second = await s.run('find_quests', { limit: 5, page: 2 })
      assert.match(second.content, /^11 quests match for Steve\. This is page 2 of 3 \(quests 6-10\); pass page 3 for the next ones/)
      const third = await s.run('find_quests', { limit: 5, page: 3 })
      assert.match(third.content, /^11 quests match for Steve\. This is page 3 of 3 \(quests 11-11\)\. /)
      const all = [...idsIn(first.content), ...idsIn(second.content), ...idsIn(third.content)]
      assert.deepEqual([idsIn(first.content).length, idsIn(second.content).length, idsIn(third.content).length], [5, 5, 1])
      assert.deepEqual([...all].sort(), ['1', '2', '43', '47', '4a', '50', '51', '52', '53', '54', NIGHT_WATCH].sort())
      // Without words, in the order of the book: the Stone Age chapter first, and within a chapter prerequisites
      // first
      assert.deepEqual(all.slice(0, 4).sort(), ['1', '2', '54', NIGHT_WATCH].sort())
      assert.ok(all.indexOf('43') < all.indexOf('47'))

      const beyond = await s.run('find_quests', { limit: 5, page: 4 })
      assert.equal(beyond.isError, true)
      assert.match(beyond.content, /There is no page 4: 11 quest\(s\) match for Steve, which is 3 page\(s\) of 5\./)
    })

    it('get_quest: everything about a quest in Chinese: the Chinese name and the English original, chapter, state, prerequisites (done or not), what each task wants, rewards, description', async () => {
      setFallbackLanguage('zho')
      const s = setup(packdata)
      const res = await s.run('get_quest', { id: ' 47 ' })
      assert.equal(res.isError, undefined, res.content)
      assert.deepEqual(res.content.split('\n'), [
        'Quest 47 "基础制作：马达" (Basic Crafting: Motors), chapter "第0.5阶 - 蒸汽时代". On the main line. State for Steve: locked (its requirements are not met yet).',
        'Requires these quests to be complete first:',
        '- 43 "导线，奇怪？": NOT done',
        'Tasks (what the quest asks for):',
        '- task 1: crafting, the player has to make it (craft or smelt): 2× gregtech:gt.metaitem.01/32600',
        '- task 2: optional_retrieval, optional, the items are kept: 2× gregtech:gt.metaitem.01/23032',
        'Rewards:',
        '- reward 1: item: 15× gregtech:gt.metaitem.01/32000',
        'Description:',
        '电动马达把电变成转动，以后要用很多。',
        '',
        '磁化铁杆要用红石。',
        '详见 https://wiki.gtnewhorizons.com',
      ])
      // The content is local; the server is asked which quests Steve completed and how this one looks for him
      // (progress of its tasks, buttons; this fake server can't answer that, so it is left out)
      assert.deepEqual(s.game.calls, [
        { method: 'quest.progress', params: { player: 'Steve' } },
        { method: 'quest.get', params: { id: '47', player: 'Steve' } },
      ])
    })

    it('get_quest: hunting, locations, fluids, choose one, items that must match NBT, repeatable, experience and rewards that complete another quest are all explained', async () => {
      const s = setup(packdata)
      const watch = (await s.run('get_quest', { id: NIGHT_WATCH })).content.split('\n')
      assert.equal(watch[0], `Quest ${NIGHT_WATCH} "Night Watch" (守夜人), chapter "Tier 0 - Stone Age". State for Steve: available (unlocked, not complete yet).`)
      assert.deepEqual(watch.slice(1, 5), [
        'Tasks (what the quest asks for):',
        '- task 1: hunt: kill 10× Zombie',
        '- task 2: location: be in nether (dim -1) "THE NETHER"',
        '- task 3: fluid, the fluid is kept: 1000 mB water',
      ])

      const daily = (await s.run('get_quest', { id: '53' })).content.split('\n')
      assert.equal(daily[0], 'Quest 53 "Daily Bread" (每日面包), chapter "Getting Around...". Repeatable: can be done again 1 h after it was completed. State for Steve: available (unlocked, not complete yet).')
      assert.deepEqual(daily.slice(1, 7), [
        'Tasks (any one of them completes the quest):',
        '- task 1: retrieval, the items are taken when handed in, any one of these is enough: 1× minecraft:bread, 1× minecraft:cookie',
        '- task 2: checkbox: nothing to bring: the player ticks it in the quest book',
        'Rewards:',
        '- reward 1: xp: 3 level(s)',
        '- reward 2: questcompletion: also completes quest 60 "Trigger: Skip"',
      ])

      const first = (await s.run('get_quest', { id: '1' })).content
      assert.match(first, /^- task 1: retrieval, the items are kept: 4× minecraft:log \(any meta\) \(or any logWood\)$/m)
      assert.match(first, /State for Steve: complete\./)
      const bee = (await s.run('get_quest', { id: '54' })).content
      assert.match(bee, /^- task 1: retrieval, the items are kept: 1× Forestry:beePrincessGE with NBT \{"Genome":\{"Chromosomes":\[\{"UID0":"forestry\.speciesForest"/m)
      const choice = (await s.run('get_quest', { id: '2' })).content
      // A reward to choose: the options are numbered, and that number is choice in quest_book's claim
      assert.match(choice, /^- reward 1: choice \(the player picks one\): option 1: 8× minecraft:bread, option 2: 16× minecraft:torch$/m)
    })

    it('get_quest: prerequisites combined as "any one" or "exactly one", and those pointing to a quest that doesn\'t exist, each have their state worked out their own way', async () => {
      const s = setup(packdata)
      const either = (await s.run('get_quest', { id: '50' })).content.split('\n')
      assert.match(either[0]!, /State for Steve: available/)
      assert.deepEqual(either.slice(1, 4), ['Requires any one of these quests to be complete first:', '- 2 "Tools of the Trade": done', '- 47 "Basic Crafting: Motors": NOT done'])
      const exactlyOne = (await s.run('get_quest', { id: '51' })).content.split('\n')
      assert.match(exactlyOne[0]!, /State for Steve: locked/)
      assert.deepEqual(exactlyOne.slice(1, 4), ['Requires exactly one of these quests to be complete (no more than one):', '- 1 "The Beginning": done', '- 2 "Tools of the Trade": done'])
      const dangling = (await s.run('get_quest', { id: '52' })).content.split('\n')
      assert.match(dangling[0]!, /^Quest 52 "Tools of the Trade 4 - Rubber Boots", chapter "Tier 0\.5 - Steam"\. State for Steve: locked/)
      assert.equal(dangling[2], '- 99 (not in the quest book, so it can never be complete)')
      // An internal quest can still be found by id, stating that it isn't in the book
      assert.match((await s.run('get_quest', { id: '60' })).content, /^Quest 60 "Trigger: Skip" \(触发器：跳过\), in no chapter \(an internal quest the book never shows\)\./)

      const missing = await s.run('get_quest', { id: '7777' })
      assert.equal(missing.isError, true)
      assert.match(missing.content, /There is no quest with id 7777 in the quest book/)
    })

    it("With an item table (items.jsonl) the items a quest wants and rewards have their display names; items the table doesn't have show only the id", async () => {
      const tmp = tmpDir()
      fs.cpSync(made.packdata, tmp.dir, { recursive: true })
      fs.writeFileSync(
        path.join(tmp.dir, 'items.jsonl'),
        [
          { id: 'gregtech:gt.metaitem.01', meta: 32600, name: '电动马达（LV）', en: 'Electric Motor (LV)' },
          { id: 'gregtech:gt.metaitem.01', meta: 32000, name: '铜币', en: 'Copper Coin', ores: ['coinCopper'] },
          { id: 'minecraft:log', meta: 0, name: '橡木' },
        ]
          .map((i) => `${JSON.stringify(i)}\n`)
          .join(''),
      )
      const said: string[] = []
      const withItems = loadPackData(tmp.dir, (m) => said.push(m))
      assert.match(said.join('\n'), /Item table: 3 items/)
      const s = setup(withItems)
      const motors = (await s.run('get_quest', { id: '47' })).content
      assert.match(motors, /^- task 1: crafting, the player has to make it \(craft or smelt\): 2× gregtech:gt\.metaitem\.01\/32600 "Electric Motor \(LV\)"$/m)
      assert.match(motors, /^- task 2: optional_retrieval, optional, the items are kept: 2× gregtech:gt\.metaitem\.01\/23032$/m)
      assert.match(motors, /^- reward 1: item: 15× gregtech:gt\.metaitem\.01\/32000 "Copper Coin"$/m)
      // Where any variant will do, the name is that of the one with meta 0
      assert.match((await s.run('get_quest', { id: '1' })).content, /4× minecraft:log \(any meta\) "橡木" \(or any logWood\)/)
    })

    it("Whose progress: the owner's by default, someone's when named; with no one to look at the server isn't asked and the results have no state", async () => {
      const s = setup(packdata)
      s.game.handlers['quest.progress'] = (p) => ({ player: p.player, completed: p.player === 'Alex' ? ['1', '2', '43'] : ['1'] })
      assert.match((await s.run('get_quest', { id: '47' })).content, /State for Steve: locked/)
      assert.match((await s.run('get_quest', { id: '47', player: 'Alex' })).content, /State for Alex: available/)
      assert.deepEqual(s.game.callsOf('quest.progress'), [{ player: 'Steve' }, { player: 'Alex' }])

      s.who.defaultPlayer = undefined
      const calls = s.game.calls.length
      const lines = await s.run('list_quest_lines')
      assert.match(lines.content, /no player given, so no progress/)
      assert.match(lines.content, /^- Tier 0 - Stone Age \(第0阶 - 石器时代\): 4$/m)
      const found = await s.run('find_quests', { query: '马达' })
      // It isn't known whose progress to look at: everything that has to be pressed by hand is marked by the content
      assert.deepEqual(found.content.split('\n').slice(1), ['- 47 "Basic Crafting: Motors" [Tier 0.5 - Steam] (main)', '- 53 "Daily Bread" [Getting Around...] {hand in, tick}'])
      const byState = await s.run('find_quests', { state: 'available' })
      assert.equal(byState.isError, true)
      assert.match(byState.content, /needs a player whose progress to look at: give "player"/)
      assert.equal(s.game.calls.length, calls)
    })

    it('Progress is kept for a little while: several queries in a row ask the server only once, and again after the time limit', async () => {
      const s = setup(packdata)
      let completed = ['1', '2']
      s.game.handlers['quest.progress'] = (p) => ({ player: p.player, completed })
      assert.match((await s.run('get_quest', { id: '43' })).content, /State for Steve: available/)
      // The owner has just handed in 43
      completed = ['1', '2', '43']
      s.clock.now += 5_000
      await s.run('find_quests', { state: 'available' })
      assert.equal(s.game.callsOf('quest.progress').length, 1)
      s.clock.now += 60_000
      assert.match((await s.run('get_quest', { id: '43' })).content, /State for Steve: complete/)
      assert.equal(s.game.callsOf('quest.progress').length, 2)
    })

    it('Quests with unclaimed rewards: details and search results say so, they can be listed on their own, and listing chapters mentions how many there are', async () => {
      const s = setup(packdata)
      // 1 and 2 are both complete; the reward of 2 hasn't been claimed yet
      s.game.handlers['quest.progress'] = (p) => ({ player: p.player, completed: ['1', '2'], unclaimed: ['2'] })
      assert.match((await s.run('get_quest', { id: '2' })).content, /State for Steve: complete, reward unclaimed \(done; the reward has not been collected\)\./)
      assert.match((await s.run('get_quest', { id: '1' })).content, /State for Steve: complete\./)
      const done = (await s.run('find_quests', { state: 'complete' })).content
      assert.match(done, /^- 1 "The Beginning" \[Tier 0 - Stone Age\] \(main\): complete$/m)
      // The reward is one to choose and unclaimed: marked pick one; what was claimed or done isn't marked any more
      assert.match(done, /^- 2 "Tools of the Trade" \[Tier 0 - Stone Age\]: complete, reward unclaimed \{pick one\}$/m)
      assert.deepEqual(idsIn((await s.run('find_quests', { state: 'unclaimed' })).content), ['2'])
      assert.match((await s.run('list_quest_lines')).content, /^1 finished quest\(s\) still have a reward Steve has not collected: find_quests with state "unclaimed" lists them\.$/m)
      // A quest that can be done over and is waiting to be: the quest book keeps it as completed with its claim taken
      // away, and there is nothing to claim. It is available, not unclaimed, and still counts as done for what follows it
      s.game.handlers['quest.progress'] = (p) => ({ player: p.player, completed: ['1', '2'], unclaimed: [], repeatable: ['2'] })
      s.clock.now += 60_000
      assert.match((await s.run('get_quest', { id: '2' })).content, /State for Steve: available, repeatable \(done before, can be done again\)\./)
      assert.deepEqual(idsIn((await s.run('find_quests', { state: 'unclaimed' })).content), [])
      assert.match((await s.run('find_quests', { state: 'available' })).content, /^- 2 "Tools of the Trade" \[Tier 0 - Stone Age\]: available, repeatable \(done before, can be done again\)/m)
      assert.doesNotMatch((await s.run('list_quest_lines')).content, /still have a reward/)
    })

    it("The server has never seen this player (known:false): the quests' content is given as usual without progress, which is explained; filtering by state isn't possible", async () => {
      const s = setup(packdata)
      s.who.defaultPlayer = 'Ghost'
      s.game.handlers['quest.progress'] = (p) => ({ player: p.player, completed: [], known: false })
      const res = await s.run('get_quest', { id: '47' })
      assert.equal(res.isError, undefined, res.content)
      assert.match(res.content, /^Quest 47 "Basic Crafting: Motors" \(基础制作：马达\), chapter "Tier 0\.5 - Steam"\. On the main line\.$/m)
      assert.match(res.content, /^- 43 "Wired, Weird\?!"$/m)
      assert.match(res.content, /Note: the game server has never seen a player named Ghost, so no progress is shown\./)
      const byState = await s.run('find_quests', { state: 'available' })
      assert.equal(byState.isError, true)
      assert.match(byState.content, /Cannot filter by state: the game server has never seen a player named Ghost\./)
    })

    it("Progress can't be asked for (not connected to the game, mod too old): the quest book's content can still be looked up, with the reason why there is no progress", async () => {
      const s = setup(packdata)
      s.game.connected = false
      const offline = await s.run('find_quests', { query: '马达' })
      assert.equal(offline.isError, undefined, offline.content)
      assert.deepEqual(idsIn(offline.content), ['47', '53'])
      assert.match(offline.content, /Note: the game server could not be asked who completed what \(disconnected: [^)]+\), so no progress is shown\. What the quests say is still right\./)

      s.game.connected = true
      s.game.handlers['quest.progress'] = () => {
        throw new BridgeError('unknown_method', 'unknown method: quest.progress')
      }
      const old = await s.run('list_quest_lines')
      assert.equal(old.isError, undefined, old.content)
      assert.match(old.content, /^- Tier 0 - Stone Age \(第0阶 - 石器时代\): 4$/m)
      assert.match(old.content, /Note: the game server's mod is too old to report quest progress, so no progress is shown\./)
    })
  })
})
