// A tiny "client modpack": only the quest book's files, in the shape of the real GTNH 2.9.0 client pack
// (BetterQuesting's JSON with type suffixes, the chapter directories, QuestLinesOrder.txt, txloader's zh_CN.lang).
// The tests run tools/make-packdata.py on it and have the brain read the data it makes: the file agreement between
// generator and brain is really exercised, instead of each side being tested on its own.
//
// This book is the "client version" of the one the mock bridge has (defaultQuestBook in mock-bridge.ts): 1, 2, 43,
// 47, 4a and the UUID quest
// are in both, so Steve's progress in the mock bridge (1 and 2 completed) fits it.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { makeZip } from './helpers.ts'

const GENERATOR = path.resolve(import.meta.dirname, '../../tools/make-packdata.py')
const ROOT = 'instance/.minecraft/'
const QUESTS = `${ROOT}config/betterquesting/DefaultQuests/`
const GT = 'gregtech:gt.metaitem.01'

export const NIGHT_WATCH = 'a81f1f2c-3d7e-4a4c-9a55-1f2e3d4c5b6a'
export const TRAVEL_LINE = '6c06a5f2-4677-47c7-914f-068781b62428'

type Json = Record<string, unknown>

// ── The ways of writing an id ──

/** The short id used by the packdata and the server → the full UUID. */
function uuidOf(id: string): string {
  return /^[0-9a-f]{1,12}$/.test(id) ? `00000000-0000-0000-0000-${id.padStart(12, '0')}` : id
}

/** As in file names, QuestLinesOrder.txt and questcompletion rewards: the UUID in base64 (URL safe, ending in ==). */
function base64Of(id: string): string {
  return `${Buffer.from(uuidOf(id).replaceAll('-', ''), 'hex').toString('base64url')}==`
}

/** As in quest files: two signed 64-bit integers. */
function halves(id: string): { high: bigint; low: bigint } {
  const hex = uuidOf(id).replaceAll('-', '')
  return { high: BigInt.asIntN(64, BigInt(`0x${hex.slice(0, 16)}`)), low: BigInt.asIntN(64, BigInt(`0x${hex.slice(16)}`)) }
}

/** Like JSON.stringify, but it knows bigint (64-bit integers are written directly as numbers in these files). */
function toJson(v: unknown): string {
  if (typeof v === 'bigint') return v.toString()
  if (Array.isArray(v)) return `[${v.map(toJson).join(',')}]`
  if (v !== null && typeof v === 'object') return `{${Object.entries(v).map(([k, x]) => `${JSON.stringify(k)}:${toJson(x)}`).join(',')}}`
  return JSON.stringify(v)
}

/** BetterQuesting writes lists as objects keyed by position: {"0:10": …, "1:10": …}. */
function list(items: readonly Json[]): Json {
  return Object.fromEntries(items.map((item, i) => [`${i}:10`, item]))
}

function item(id: string, damage: number, count: number, extra: { ore?: string; tag?: Json } = {}): Json {
  return { 'Count:3': count, 'Damage:2': damage, 'OreDict:8': extra.ore ?? '', 'id:8': id, ...(extra.tag ? { 'tag:10': extra.tag } : {}) }
}

function retrieval(items: Json[], opts: { optional?: boolean; consume?: boolean; anyOne?: boolean; ignoreNBT?: boolean } = {}): Json {
  return {
    'autoConsume:1': 0,
    'consume:1': opts.consume ? 1 : 0,
    'groupDetect:1': 0,
    'ignoreNBT:1': opts.ignoreNBT ? 1 : 0,
    'index:3': 0,
    'partialMatch:1': 1,
    'requireOnlyOneItem:1': opts.anyOne ? 1 : 0,
    'requiredItems:9': list(items),
    'taskID:8': opts.optional ? 'bq_standard:optional_retrieval' : 'bq_standard:retrieval',
  }
}

function crafting(items: Json[]): Json {
  return {
    'allowAnvil:1': 0,
    'allowCraft:1': 1,
    'allowCraftedFromStatistics:1': 0,
    'allowSmelt:1': 1,
    'ignoreNBT:1': 1,
    'index:3': 0,
    'partialMatch:1': 1,
    'requiredItems:9': list(items),
    'taskID:8': 'bq_standard:crafting',
  }
}

const itemReward = (items: Json[]): Json => ({ 'ignoreDisabled:1': 0, 'index:3': 0, 'rewardID:8': 'bq_standard:item', 'rewards:9': list(items) })
const choiceReward = (items: Json[]): Json => ({ 'choices:9': list(items), 'ignoreDisabled:1': 0, 'index:3': 0, 'rewardID:8': 'bq_standard:choice' })

interface FixtureQuest {
  id: string
  /** Which directory below Quests/ (in the real pack by chapter, plus NoQuestLine and MultipleQuestLine). */
  folder: string
  /** The English original in the quest file, with the game's format codes. */
  name: string
  desc: string
  /** As in zh_CN.lang (%n for a line break, %% for a percent sign). Absent means the pack didn't translate this one. */
  zh?: { name: string; desc: string }
  pre?: string[]
  logic?: string
  taskLogic?: string
  main?: boolean
  visibility?: string
  repeatTime?: number
  tasks: Json[]
  rewards: Json[]
}

interface FixtureLine {
  id: string
  folder: string
  name: string
  desc: string
  zh: { name: string; desc: string }
  /** The quests in this chapter and their positions on the canvas. */
  quests: { id: string; x: number; y: number }[]
}

const QUEST_LIST: FixtureQuest[] = [
  {
    id: '1',
    folder: 'Tier0StoneAge-AAAAAAAAAAAAAAAAAAAAAQ==',
    name: '§9§lThe Beginning',
    desc: 'Welcome to GregTech: New Horizons!\n\nPunch a tree to get some wood.',
    zh: { name: '§9§l万事开头难', desc: '欢迎来到§6格雷科技：新视野§r！%n%n先撸树，弄点木头。[note]木头有 100%% 的用处。[/note]' },
    main: true,
    tasks: [retrieval([item('minecraft:log', 32767, 4, { ore: 'logWood' })])],
    rewards: [itemReward([item('minecraft:apple', 0, 4)])],
  },
  {
    id: '2',
    folder: 'Tier0StoneAge-AAAAAAAAAAAAAAAAAAAAAQ==',
    name: 'Tools of the Trade',
    desc: 'Vanilla tools do not work here. Build a Tinkers Construct pickaxe.',
    zh: { name: '趁手的工具', desc: '原版工具在这里不好使。做一把匠魂的镐子。' },
    pre: ['1'],
    tasks: [crafting([item('TConstruct:pickaxe', 0, 1)])],
    rewards: [choiceReward([item('minecraft:bread', 0, 8), item('minecraft:torch', 0, 16)])],
  },
  {
    id: '43',
    folder: 'Tier05Steam-AAAAAAAAAAAAAAAAAAAAAg==',
    name: '§c§lWired, Weird?!',
    desc: 'Cables carry electricity. Make some tin cables to get started with LV.',
    zh: { name: '§c§l导线，奇怪？', desc: '线缆用来输电。做几根锡线缆，为 LV 做准备。' },
    pre: ['2'],
    main: true,
    tasks: [retrieval([item('gregtech:gt.blockmachines', 1246, 4)], { consume: true })],
    rewards: [itemReward([item(GT, 32000, 5)])],
  },
  {
    id: '47',
    folder: 'Tier05Steam-AAAAAAAAAAAAAAAAAAAAAg==',
    name: '§c§lBasic Crafting: Motors',
    desc: 'Motors are little devices that turn electricity into motion. You will need a lot of them.',
    zh: {
      name: '§c§l基础制作：马达',
      desc: '电动马达把电变成转动，以后要用很多。%n%n[warn]磁化铁杆要用红石。[/warn]%n详见 [url]https://wiki.gtnewhorizons.com[/url]',
    },
    pre: ['43'],
    main: true,
    tasks: [crafting([item(GT, 32600, 2)]), retrieval([item(GT, 23032, 2)], { optional: true })],
    rewards: [itemReward([item(GT, 32000, 15)])],
  },
  {
    id: '4a',
    folder: 'MultipleQuestLine',
    name: 'Take to the Skies',
    desc: 'A Copter Pack lets you hover around your base. Build one and show it to me.',
    zh: { name: '飞向天空', desc: '直升机背包能让你在基地上空悬停。做一个给我看看。' },
    tasks: [retrieval([item('adventurebackpack:copterPack', 0, 1)])],
    rewards: [itemReward([item(GT, 32000, 10)])],
  },
  {
    id: NIGHT_WATCH,
    folder: 'Tier0StoneAge-AAAAAAAAAAAAAAAAAAAAAQ==',
    name: 'Night Watch',
    desc: 'The nights are dangerous. Thin out the zombies, then visit the Nether and bring a bucket of water.',
    zh: { name: '守夜人', desc: '夜里很危险。清一清僵尸，去一趟下界，再带一桶水来。' },
    tasks: [
      { 'damageType:8': '', 'ignoreNBT:1': 1, 'index:3': 0, 'required:3': 10, 'subtypes:1': 1, 'target:8': 'Zombie', 'targetNBT:10': {}, 'taskID:8': 'bq_standard:hunt' },
      {
        'biome:3': -1,
        'dimension:3': -1,
        'hideInfo:1': 0,
        'index:3': 1,
        'invert:1': 0,
        'name:8': 'THE NETHER',
        'posX:3': 0,
        'posY:3': 0,
        'posZ:3': 0,
        'range:3': -1,
        'structure:8': '',
        'taskID:8': 'bq_standard:location',
        'taxiCabDist:1': 0,
        'visible:1': 0,
      },
      {
        'autoConsume:1': 0,
        'consume:1': 0,
        'groupDetect:1': 0,
        'ignoreNBT:1': 0,
        'index:3': 2,
        'requiredFluids:9': list([{ 'Amount:3': 1000, 'FluidName:8': 'water' }]),
        'taskID:8': 'bq_standard:fluid',
      },
    ],
    rewards: [],
  },
  {
    // Prerequisite "any one": unlocked once 2 is completed, even though 47 isn't
    id: '50',
    folder: 'Tier05Steam-AAAAAAAAAAAAAAAAAAAAAg==',
    name: 'Two Roads',
    desc: 'Either way leads here.',
    zh: { name: '条条大路', desc: '哪条路都能到这里。' },
    pre: ['2', '47'],
    logic: 'OR',
    tasks: [{ 'index:3': 0, 'taskID:8': 'bq_standard:checkbox' }],
    rewards: [],
  },
  {
    // Prerequisite "exactly one": 1 and 2 are both completed, so it is locked
    id: '51',
    folder: 'Tier05Steam-AAAAAAAAAAAAAAAAAAAAAg==',
    name: 'One or the Other',
    desc: 'You cannot have both.',
    zh: { name: '二选一', desc: '鱼和熊掌不可兼得。' },
    pre: ['1', '2'],
    logic: 'XOR',
    tasks: [{ 'index:3': 0, 'taskID:8': 'bq_standard:checkbox' }],
    rewards: [],
  },
  {
    // Not in the language file; its prerequisite points to a quest that doesn't exist
    id: '52',
    folder: 'Tier05Steam-AAAAAAAAAAAAAAAAAAAAAg==',
    name: '§2§lTools of the Trade 4 - Rubber Boots',
    desc: 'Some crops do not enjoy being stepped on.\n\n[note]Wear rubber boots.[/note]',
    pre: ['99'],
    tasks: [retrieval([item('dreamcraft:MoldBoots', 0, 1), item('IC2:itemArmorRubBoots', 32767, 1)])],
    rewards: [],
  },
  {
    id: '53',
    folder: 'GettingAround-bAal8kZ3R8eRTwaHgbYkKA==',
    name: 'Daily Bread',
    desc: 'Hand in bread or a cookie, or just tick the box.',
    zh: { name: '每日面包', desc: '交面包或者曲奇，或者直接打个勾。做马达见[questlink]AAAAAAAAAAAAAAAAAAAARw==[/questlink]。' },
    repeatTime: 72000,
    taskLogic: 'OR',
    tasks: [retrieval([item('minecraft:bread', 0, 1), item('minecraft:cookie', 0, 1)], { consume: true, anyOne: true }), { 'index:3': 1, 'taskID:8': 'bq_standard:checkbox' }],
    rewards: [
      { 'amount:3': 3, 'ignoreDisabled:1': 0, 'index:3': 0, 'isLevels:1': 1, 'rewardID:8': 'bq_standard:xp' },
      { 'ignoreDisabled:1': 1, 'index:3': 1, 'isSilent:1': 0, 'questID:8': 'AAAAAAAAAAAAAAAAAAAAYA==', 'rewardID:8': 'bq_standard:questcompletion' },
    ],
  },
  {
    id: '54',
    folder: 'Tier0StoneAge-AAAAAAAAAAAAAAAAAAAAAQ==',
    name: 'Queen of the Hive',
    desc: 'Catch a princess.',
    zh: { name: '蜂后', desc: '抓一只公主蜂。' },
    tasks: [
      retrieval([
        item('Forestry:beePrincessGE', 0, 1, {
          tag: { 'Genome:10': { 'Chromosomes:9': { '0:10': { 'UID0:8': 'forestry.speciesForest', 'UID1:8': 'forestry.speciesForest' } } } },
        }),
      ]),
    ],
    rewards: [],
  },
  {
    // An internal quest in no chapter: players can't see it in the book
    id: '60',
    folder: 'NoQuestLine',
    name: 'Trigger: Skip',
    desc: 'No Description',
    zh: { name: '触发器：跳过', desc: '无描述' },
    visibility: 'HIDDEN',
    tasks: [{ 'index:3': 0, 'taskID:8': 'bq_standard:checkbox' }],
    rewards: [],
  },
]

// The order of the chapter directories in the archive (alphabetical) and the order in the book (QuestLinesOrder.txt)
// differ on purpose
const LINE_LIST: FixtureLine[] = [
  {
    id: '1',
    folder: 'Tier0StoneAge-AAAAAAAAAAAAAAAAAAAAAQ==',
    name: 'Tier 0 - Stone Age',
    desc: 'The basics, until your first steam machine.',
    zh: { name: '第0阶 - 石器时代', desc: '打基础，直到做出第一台蒸汽机器。' },
    quests: [
      { id: '2', x: 48, y: 0 },
      { id: '1', x: 0, y: 0 },
      { id: NIGHT_WATCH, x: 0, y: 48 },
      { id: '54', x: 0, y: 96 },
    ],
  },
  {
    id: '2',
    folder: 'Tier05Steam-AAAAAAAAAAAAAAAAAAAAAg==',
    name: 'Tier 0.5 - Steam',
    desc: 'Steam power.',
    zh: { name: '第0.5阶 - 蒸汽时代', desc: '蒸汽动力。' },
    quests: [
      { id: '47', x: 24, y: 0 },
      { id: '43', x: 0, y: 0 },
      { id: '4a', x: 0, y: 24 },
      { id: '50', x: 48, y: 24 },
      { id: '51', x: 48, y: 48 },
      { id: '52', x: 48, y: 72 },
    ],
  },
  {
    id: TRAVEL_LINE,
    folder: 'GettingAround-bAal8kZ3R8eRTwaHgbYkKA==',
    name: 'Getting Around...',
    desc: 'Ways to travel.',
    zh: { name: '游历四方……', desc: '出行的办法。' },
    quests: [
      { id: '4a', x: 0, y: 0 },
      { id: '53', x: 24, y: 0 },
    ],
  },
]

function questFile(q: FixtureQuest): string {
  const { high, low } = halves(q.id)
  return toJson({
    'preRequisites:9': list((q.pre ?? []).map((id) => ({ 'questIDHigh:4': halves(id).high, 'questIDLow:4': halves(id).low }))),
    'properties:10': {
      'betterquesting:10': {
        'autoClaim:1': 0,
        'desc:8': q.desc,
        'globalShare:1': 1,
        'icon:10': item('minecraft:stick', 0, 1),
        'isMain:1': q.main ? 1 : 0,
        'isSilent:1': 0,
        'lockedProgress:1': 0,
        'name:8': q.name,
        'questLogic:8': q.logic ?? 'AND',
        'repeatTime:3': q.repeatTime ?? -1,
        'repeat_relative:1': 1,
        'simultaneous:1': 0,
        'snd_complete:8': 'random.levelup',
        'taskLogic:8': q.taskLogic ?? 'AND',
        'visibility:8': q.visibility ?? 'NORMAL',
      },
    },
    'questIDHigh:4': high,
    'questIDLow:4': low,
    'rewards:9': list(q.rewards),
    'tasks:9': list(q.tasks),
  })
}

/** All files of that small client pack. */
export function fixturePackEntries(): { name: string; data: string }[] {
  const entries: { name: string; data: string }[] = [
    { name: `${ROOT}options.txt`, data: 'lang:zh_CN\n' },
    { name: `${QUESTS}QuestSettings.json`, data: toJson({ 'betterquesting:10': { 'editMode:1': 0, 'pack_name:8': 'GT-New-Horizons' }, 'format:8': '3.1.0' }) },
    // The order in the book: Stone Age, travel, steam
    { name: `${QUESTS}QuestLinesOrder.txt`, data: [LINE_LIST[0]!, LINE_LIST[2]!, LINE_LIST[1]!].map((l) => `${base64Of(l.id)}: ${l.name}\n`).join('') },
  ]
  for (const line of [...LINE_LIST].sort((a, b) => a.folder.localeCompare(b.folder))) {
    const { high, low } = halves(line.id)
    entries.push({
      name: `${QUESTS}QuestLines/${line.folder}/QuestLine.json`,
      data: toJson({
        'properties:10': { 'betterquesting:10': { 'bg_image:8': '', 'bg_size:3': 256, 'desc:8': line.desc, 'icon:10': item('minecraft:stick', 0, 1), 'name:8': line.name, 'visibility:8': 'UNLOCKED' } },
        'questLineIDHigh:4': high,
        'questLineIDLow:4': low,
      }),
    })
    for (const member of line.quests) {
      entries.push({
        name: `${QUESTS}QuestLines/${line.folder}/Quest-${base64Of(member.id)}.json`,
        data: toJson({ 'questIDHigh:4': halves(member.id).high, 'questIDLow:4': halves(member.id).low, 'sizeX:3': 24, 'sizeY:3': 24, 'x:3': member.x, 'y:3': member.y }),
      })
    }
  }
  for (const q of QUEST_LIST) entries.push({ name: `${QUESTS}Quests/${q.folder}/Quest-${base64Of(q.id)}.json`, data: questFile(q) })

  const key = (id: string) => base64Of(id).replace(/=+$/, '')
  const lang: string[] = ['### Quest Lines ###', '']
  for (const line of LINE_LIST) {
    lang.push(`## Quest Line: ${line.name}`, `betterquesting.questline.${key(line.id)}.name=${line.zh.name}`, `betterquesting.questline.${key(line.id)}.desc=${line.zh.desc}`, '')
  }
  for (const q of QUEST_LIST) {
    if (q.zh) lang.push(`# Quest: ${q.name}`, `betterquesting.quest.${key(q.id)}.name=${q.zh.name}`, `betterquesting.quest.${key(q.id)}.desc=${q.zh.desc}`, '')
  }
  entries.push({ name: `${ROOT}config/txloader/forceload/betterquesting/lang/zh_CN.lang`, data: lang.join('\n') })
  return entries
}

/**
 * Whether this machine has python3 (the generator is written in Python; without it the tests that need it are
 * skipped).
 */
export function pythonMissing(): string | false {
  const probe = spawnSync('python3', ['--version'], { encoding: 'utf8' })
  return probe.error || probe.status !== 0 ? 'python3 is not available, so tools/make-packdata.py cannot run' : false
}

export interface GeneratorRun {
  status: number | null
  stdout: string
  stderr: string
}

/** Runs tools/make-packdata.py quests once. */
export function runGenerator(clientZip: string, outDir: string): GeneratorRun {
  const run = spawnSync('python3', [GENERATOR, 'quests', '--client', clientZip, '--out', outDir], { encoding: 'utf8' })
  if (run.error) throw run.error
  return { status: run.status, stdout: run.stdout, stderr: run.stderr }
}

/**
 * Writes that small client pack into dir and makes the packdata in dir/packdata with the generator. Returns both
 * paths.
 */
export function buildFixturePackdata(dir: string): { zip: string; packdata: string } {
  const zip = path.join(dir, 'Fixture-client.zip')
  fs.writeFileSync(zip, makeZip(fixturePackEntries()))
  const packdata = path.join(dir, 'packdata')
  const run = runGenerator(zip, packdata)
  if (run.status !== 0) throw new Error(`make-packdata.py failed (${run.status}): ${run.stderr || run.stdout}`)
  return { zip, packdata }
}
