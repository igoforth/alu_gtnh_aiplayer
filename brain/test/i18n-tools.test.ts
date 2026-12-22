// The tools in English: game names take the English variant packdata carries (items and blocks `en`, quests
// `en`/`descEn`, guide pages their English version, fluids their display item's `en`), search still matches both
// languages, and tool descriptions are translated for each request, so a language change shows at once.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { setFallbackLanguage } from '../src/i18n/index.ts'
import { loadPackData } from '../src/packdata/index.ts'
import type { PackData } from '../src/packdata/index.ts'
import { gameDescription, gameName, otherName, ownName } from '../src/packdata/names.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { spokenTrouble } from '../src/tools/chat.ts'
import { dataWithLocalNames, fluidName, nameOf, useLocalNames } from '../src/tools/format.ts'
import { ALL_TOOLS, modelToolSpecs, runTool } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/index.ts'
import { blockNames } from '../src/tools/pictures.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { tmpDir } from './helpers.ts'

const GT = 'gregtech:gt.metaitem.01'
const FLUID_DISPLAY = 'NotEnoughItems:neiFluidDisplay'

/** A small packdata as the Chinese client exports it: Chinese names with their English originals. */
function writePack(dir: string): void {
  const items = [
    { id: GT, meta: 11305, name: '钢锭', en: 'Steel Ingot', ores: ['ingotSteel'] },
    { id: GT, meta: 17305, name: '钢板', en: 'Steel Plate', ores: ['plateSteel'] },
    { id: 'gregtech:gt.blockmachines', meta: 221, name: '基础卷板机', en: 'Basic Bending Machine' },
    { id: 'minecraft:stick', meta: 0, name: '木棍', en: 'Stick' },
    // NEI's picture of a fluid carries the fluid's English name
    { id: FLUID_DISPLAY, meta: 7, name: '氧气', en: 'Oxygen' },
  ]
  const handlers = [{ key: 'gt.recipe.metalbender', name: '卷板机', mod: 'GregTech', machines: [{ id: 'gregtech:gt.blockmachines', meta: 221 }], recipes: 1, read: 'gregtech' }]
  const recipes = [{ h: 'gt.recipe.metalbender', in: [{ id: GT, meta: 11305, n: 1 }], out: [{ id: GT, meta: 17305, n: 1 }], fin: [{ f: 'oxygen', name: '氧气', mb: 100 }], fout: [{ f: 'nitrogen', name: '氮气', mb: 50 }], eut: 24, ticks: 56 }]
  const quests = [
    { id: '47', name: '基础合成：马达', en: 'Basic Crafting: Motors', desc: '马达是小装置。', descEn: 'Motors are little devices.', lines: ['1'], pre: [], tasks: [], rewards: [] },
    { id: '48', name: 'Untranslated', desc: 'Only English here.', lines: ['1'], pre: ['47'], tasks: [], rewards: [] },
  ]
  const lines = { lines: [{ id: '1', name: '第一章', en: 'Chapter One', desc: '', quests: ['47', '48'] }] }
  const guide = [
    { book: 'gregtech', lang: 'zh_cn', path: 'plates.md', title: '板子', items: [{ id: GT, meta: 17305 }], quests: [], categories: [], text: '# 板子\n\n用 <ItemLink id="gregtech:gt.metaitem.01:11305"/> 做板。' },
    { book: 'gregtech', lang: 'en_us', path: 'plates.md', title: 'Plates', items: [{ id: GT, meta: 17305 }], quests: [], categories: [], text: '# Plates\n\nMake them from <ItemLink id="gregtech:gt.metaitem.01:11305"/>.' },
    { book: 'gregtech', lang: 'zh_cn', path: 'only-zh.md', title: '只有中文', items: [], quests: [], categories: [], text: '中文页。' },
  ]
  const jsonl = (rows: unknown[]): string => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`
  fs.writeFileSync(path.join(dir, 'items.jsonl'), jsonl(items))
  fs.writeFileSync(path.join(dir, 'handlers.json'), JSON.stringify(handlers))
  fs.writeFileSync(path.join(dir, 'recipes.jsonl'), jsonl(recipes))
  fs.writeFileSync(path.join(dir, 'quests.jsonl'), jsonl(quests))
  fs.writeFileSync(path.join(dir, 'questlines.json'), JSON.stringify(lines))
  fs.writeFileSync(path.join(dir, 'guide.jsonl'), jsonl(guide))
}

function setup(t: { onTestFinished(fn: () => void): void }) {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  writePack(tmp.dir)
  const packdata: PackData = loadPackData(tmp.dir)
  t.onTestFinished(() => packdata.recipes?.close())
  useLocalNames(packdata.items, packdata.fluids)
  t.onTestFinished(() => useLocalNames(undefined))
  const game = new FakeGame()
  game.handlers['world.machines'] = () => ({ machines: [], total: 0 })
  game.handlers['world.containers'] = () => ({ containers: [], total: 0 })
  game.handlers['world.find'] = () => ({ matches: [], total: 0 })
  const ctx: ToolContext = {
    botName: 'Alu',
    bridge: new BridgeApi(game),
    memory: new MemoryStore(tmp.dir, () => 300),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, path.join(tmp.dir, 'manuals')),
    packdata,
    reminders: { add: (dueAt) => ({ id: 'r1', dueAt }) },
    hooks: {},
    now: () => 0,
  }
  const run = async (name: string, input: unknown): Promise<{ text: string; data: any }> => {
    const res = await runTool(ALL_TOOLS, ctx, name, input, { maxResultChars: 20_000 })
    assert.equal(res.isError, undefined, res.content)
    return { text: res.content, data: res.data }
  }
  return { packdata, run }
}

describe('tools in English', () => {
  beforeEach(() => setFallbackLanguage('zho'))
  afterEach(() => setFallbackLanguage('eng'))

  it('one choice for every game name: the English variant in English, the Chinese name otherwise', () => {
    const plate = { name: '钢板', en: 'Steel Plate' }
    const same = { name: 'Untranslated' }
    setFallbackLanguage('eng')
    assert.deepEqual([gameName(plate), gameName(same), otherName(plate), otherName(same)], ['Steel Plate', 'Untranslated', '钢板', undefined])
    assert.equal(gameDescription({ desc: '马达是小装置。', descEn: 'Motors are little devices.' }), 'Motors are little devices.')
    assert.equal(ownName('凿子', () => 'Chisel'), 'Chisel')
    assert.equal(ownName('凿子', () => undefined), '凿子')
    setFallbackLanguage('zho')
    assert.deepEqual([gameName(plate), otherName(plate), ownName('凿子', () => 'Chisel')], ['钢板', 'Steel Plate', '凿子'])
  })

  it('what the server names takes the English name from the item table; fluids prefer packdata English, then the body\'s name', (t) => {
    setup(t)
    setFallbackLanguage('eng')
    assert.equal(nameOf({ id: GT, meta: 17305, name: 'gt.metaitem.01.17305.name' }), 'Steel Plate')
    assert.equal(fluidName('oxygen', 'Oxygen Gas'), 'Oxygen')
    // No English for nitrogen in packdata: the body's English name beats the recipe book's Chinese one
    assert.equal(fluidName('nitrogen', 'Nitrogen'), 'Nitrogen')
    assert.equal(fluidName('nitrogen'), '氮气')
    // Data keeps the shape it has in Chinese: a name the server could not translate becomes the English one
    assert.deepEqual(dataWithLocalNames({ id: GT, meta: 17305, count: 2, name: 'gt.metaitem.01.17305.name' }), { id: GT, meta: 17305, count: 2, name: 'Steel Plate' })
    assert.deepEqual(dataWithLocalNames({ id: GT, meta: 17305, count: 2, name: 'Steel Plate' }), { id: GT, meta: 17305, count: 2, name: 'Steel Plate' })
    // The same thing in Chinese, as before
    setFallbackLanguage('zho')
    assert.equal(nameOf({ id: GT, meta: 17305 }), '钢板')
    assert.equal(fluidName('nitrogen', 'Nitrogen'), '氮气')
  })

  it('find_item names items and fluids in English and still finds them by their Chinese names', async (t) => {
    const s = setup(t)
    setFallbackLanguage('eng')
    const english = await s.run('find_item', { query: 'steel plate' })
    assert.match(english.text, /^- Steel Plate \[gregtech:gt\.metaitem\.01\/17305\]: 1 recipe\(s\) make it/m)
    assert.equal(english.data.items[0].name, 'Steel Plate')
    // Asked in Chinese: the Chinese name is shown beside the English one
    const chinese = await s.run('find_item', { query: '钢板' })
    assert.match(chinese.text, /^- Steel Plate \[gregtech:gt\.metaitem\.01\/17305\] \(钢板\): /m)
    const fluid = await s.run('find_item', { query: 'oxygen' })
    assert.match(fluid.text, /^- Oxygen \[fluid oxygen\] \(氧气\): 0 recipe\(s\) make it; used in 1$/m)
    setFallbackLanguage('zho')
    assert.match((await s.run('find_item', { query: 'steel plate' })).text, /^- 钢板 \[gregtech:gt\.metaitem\.01\/17305\] \(Steel Plate\): /m)
  })

  it('find_recipes gives the recipe in English names; a fluid is found and filtered by either name', async (t) => {
    const s = setup(t)
    setFallbackLanguage('eng')
    const made = await s.run('find_recipes', { id: GT, meta: 17305, way: 'gt.recipe.metalbender' })
    assert.match(made.text, /^Steel Plate \[gregtech:gt\.metaitem\.01\/17305\]: 1 recipe\(s\)\./)
    // Nitrogen has no English name in packdata: it keeps the recipe book's Chinese one
    assert.match(made.text, /\n#0: 1× Steel Ingot \[gregtech:gt\.metaitem\.01\/11305\] \(you carry 0\) \+ 100 mB Oxygen \(fluid\) → 1× Steel Plate, 50 mB 氮气 — /)
    for (const word of ['oxygen', '氧气']) assert.match((await s.run('find_recipes', { id: GT, meta: 17305, contains: word })).text, /^Steel Plate \[gregtech:gt\.metaitem\.01\/17305\] with an ingredient containing "[^"]+": 1 recipe\(s\)\./, word)
    const uses = await s.run('find_uses', { fluid: '氧气' })
    assert.match(uses.text, /Oxygen \[fluid oxygen\]/)
    assert.equal(uses.data.fluid.name, 'Oxygen')
  })

  it('the quest book reads its English names and descriptions, with the Chinese title beside it', async (t) => {
    const s = setup(t)
    setFallbackLanguage('eng')
    const quest = await s.run('get_quest', { id: '47' })
    assert.match(quest.text, /^Quest 47 "Basic Crafting: Motors" \(基础合成：马达\), chapter "Chapter One"\./)
    assert.match(quest.text, /\nDescription:\nMotors are little devices\.$/)
    const found = await s.run('find_quests', { query: '马达' })
    assert.match(found.text, /- 47 "Basic Crafting: Motors" \[Chapter One\]/)
    setFallbackLanguage('zho')
    assert.match((await s.run('get_quest', { id: '47' })).text, /^Quest 47 "基础合成：马达" \(Basic Crafting: Motors\), chapter "第一章"\./)
  })

  it('read_guide gives the English version of a page, with English item names; english: false gives the Chinese one', async (t) => {
    const s = setup(t)
    setFallbackLanguage('eng')
    const page = await s.run('read_guide', { path: 'gregtech:plates.md' })
    assert.match(page.text, /^Guide page "Plates" — gregtech:plates\.md, English; english: false gives the Chinese version\./)
    assert.match(page.text, /Make them from Steel Ingot \[gregtech:gt\.metaitem\.01\/11305\]\./)
    const chinese = await s.run('read_guide', { path: 'gregtech:plates.md', english: false })
    assert.match(chinese.text, /^Guide page "板子" — gregtech:plates\.md, the Chinese version\./)
    assert.match(chinese.text, /用 Steel Ingot \[gregtech:gt\.metaitem\.01\/11305\] 做板。/)
    const pages = await s.run('read_guide', { book: 'gregtech' })
    assert.match(pages.text, /\[zh\]: in Chinese only\./)
    assert.match(pages.text, /^- Plates — plates\.md$/m)
    assert.match(pages.text, /^- 只有中文 \[zh\] — only-zh\.md$/m)
    setFallbackLanguage('zho')
    assert.match((await s.run('read_guide', { path: 'gregtech:plates.md' })).text, /^Guide page "板子" — gregtech:plates\.md, Chinese; english: true gives the English version\./)
  })

  it('tool descriptions follow the language at the moment the tool list is built', () => {
    const queryOf = (): string => {
      const spec = modelToolSpecs(ALL_TOOLS, { canSee: false }).find((tool) => tool.name === 'find_item')!
      return (spec.inputSchema as { properties: Record<string, { description: string }> }).properties.query!.description
    }
    setFallbackLanguage('eng')
    assert.equal(queryOf(), 'Words to look for, e.g. "steel plate", "electric motor", "plateSteel".')
    setFallbackLanguage('zho')
    assert.equal(queryOf(), 'Words to look for, e.g. "钢板", "electric motor", "plateSteel".')
  })

  it('what went wrong with a chat message is said in English', () => {
    setFallbackLanguage('eng')
    assert.equal(spokenTrouble({ text: 'x', outcome: 'unsent', cutChars: 0, droppedLines: 2 }), 'Nothing of this was said: too many of your chat lines are still waiting to be sent, so its 2 lines could not be queued. Say it again in a few seconds.')
    assert.equal(
      spokenTrouble({ text: 'x', outcome: 'sent', lines: 1, cutChars: 1, droppedLines: 3 }),
      'Not all of this was said: the last character was cut off (at most 1000 characters at a time, 100 to a line, sent as 1 line this time); the last 3 lines were not sent (too many of your chat lines are still waiting to be sent). What was not said can be said later.',
    )
  })

  it('built-in pixel-art blocks have English names', () => {
    const name = blockNames(undefined)
    setFallbackLanguage('eng')
    assert.deepEqual([name({ id: 'minecraft:wool', meta: 14 }), name({ id: 'minecraft:stained_hardened_clay', meta: 8 })], ['Red Wool', 'Light Gray Stained Clay'])
    setFallbackLanguage('zho')
    assert.equal(name({ id: 'minecraft:wool', meta: 14 }), '红色羊毛')
  })
})
