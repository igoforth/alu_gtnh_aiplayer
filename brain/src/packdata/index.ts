// 本地资料：从客户端整合包导出的、不随游戏进行变化的内容（任务书的名称、描述、前置、要求、奖励；物品的中英文名和矿辞名；
// 配方册；方块颜色和贴图）。静态的在这里查，实时的（谁完成了哪些任务、箱子里有什么、附近有哪些机器）才问服务器。
// 文件由 tools/make-packdata.py 和 tools/export-packdata 生成，放在 brain/packdata/（不进 git），格式见 docs/PACKDATA.md。
//
// 这一层只读文件、建索引、回答查询，不碰 bridge。启动时读一次；目录或某个文件不在、读不了时，对应的那一项是 undefined，
// 用它的工具自己退回去问服务器。

import { CarvingBook } from './carving.ts'
import { GuideBook } from './guide.ts'
import { itemLines } from './icons.ts'
import type { ItemIcons } from './icons.ts'
import { loadPackDataSqlite } from './sqlite.ts'
import { TooltipTable } from './tooltips.ts'
import { FluidTable } from './fluids.ts'
import { StructureBook } from './structures.ts'
import fs from 'node:fs'
import path from 'node:path'
import { BUILTIN_BLOCK_COLORS, parseBlockColor } from './blocks.ts'
import type { BlockColor } from './blocks.ts'
import { RecipeBook } from './recipes.ts'
import { parseAtlas } from './textures.ts'
import type { TextureAtlas } from './textures.ts'
import { ItemTable, parseItem } from './items.ts'
import type { PackItemInfo } from './items.ts'
import { QuestBook, parseQuest, parseQuestLine } from './quests.ts'
import type { PackQuest, PackQuestLine } from './quests.ts'
import { errorText, isRecord } from '../util.ts'

export { BUILTIN_BLOCK_COLORS } from './blocks.ts'
export type { BlockColor } from './blocks.ts'
export type { TextureAtlas } from './textures.ts'
export { ANY_META, CIRCUIT_ID, RecipeBook } from './recipes.ts'
export type { Recipe, RecipeFluid, RecipeHandler, RecipeSlot, RecipeStack } from './recipes.ts'
export { ItemTable } from './items.ts'
export { StructureBook, structureCells } from './structures.ts'
export { CarvingBook } from './carving.ts'
export { GuideBook } from './guide.ts'
export { TooltipTable } from './tooltips.ts'
export type { ItemTooltip } from './tooltips.ts'
export type { GuideEntry, GuideHit, GuidePage } from './guide.ts'
export { FLUID_DISPLAY_ID, FluidTable } from './fluids.ts'
export type { FluidInfo } from './fluids.ts'
export type { CarvingGroup, CarvingMatch, CarvingVariant } from './carving.ts'
export type { Structure, StructurePart, StructureRow } from './structures.ts'
export type { PackItemInfo } from './items.ts'
export { QuestBook, isQuestId, logicHolds, normalizeQuestId } from './quests.ts'
export { englishNames, gameDescription, gameName, localName } from './names.ts'
export type { PackItem, PackQuest, PackQuestLine, PackQuestReward, PackQuestTask, QuestFilter, QuestMatch, QuestSearchResult, QuestState } from './quests.ts'

export interface PackData {
  /** 资料目录。 */
  dir: string
  /** 任务书（quests.jsonl + questlines.json）。 */
  quests?: QuestBook
  /** 物品表（items.jsonl）。 */
  items?: ItemTable
  /** 方块颜色表（blocks.jsonl）。没有时用 blockColors() 拿内置的小表。 */
  blocks?: BlockColor[]
  /** 方块贴图的图集（textures/）。没有时面板的三维预览按颜色画。 */
  textures?: TextureAtlas
  /** 配方册（handlers.json、recipes.jsonl）。没有时查做法、合成退回去问服务器。 */
  recipes?: RecipeBook
  /** 多方块机器怎么搭（structures.jsonl）。没有时查不了结构。 */
  structures?: StructureBook
  /** 凿子的组（carving.jsonl）：哪些方块能用凿子互相变。没有时查做法、查用途里不提凿子。 */
  carving?: CarvingBook
  /** 流体表（从配方册和物品表拼出来的）：注册名 ↔ 中文名、英文名。没有配方册时没有。 */
  fluids?: FluidTable
  /** 游戏内指南（guide.jsonl）：玩家在游戏里按 G 看到的那本。没有时 read_guide 照实说这份资料没导出。 */
  guide?: GuideBook
  /** 物品的提示文字（tooltips.jsonl）：玩家把鼠标放到物品上看到的那几行。没有时 find_item 不带提示、也不能按提示里的字找。 */
  tooltips?: TooltipTable
  /** Item icons loaded alongside packdata (SQLite mode loads them from images.sqlite). */
  icons?: ItemIcons
  /** Which storage backend was selected (`sqlite` when data.sqlite is present, else `flat`). */
  source?: 'sqlite' | 'flat'
  /** Key/value metadata from data.sqlite's `dataset` table (SQLite mode only). */
  datasetInfo?: Record<string, string>
  /** Close any database handles held by this PackData instance. */
  close?(): void
}

/** 像素画用的方块颜色表：blocks.jsonl 加载到了就用它，否则是内置的 16 色羊毛和 16 色染色粘土。 */
export function blockColors(data: PackData | undefined): readonly BlockColor[] {
  return data?.blocks ?? BUILTIN_BLOCK_COLORS
}

/** "1 recipe", "2 recipes": counts in the log lines. */
const counted = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`
const skipped = (bad: number, of = ''): string => `skipped ${counted(bad, 'unreadable line')}${of}`

/** 这个大脑读得懂的 quests.jsonl / questlines.json 的格式版本（meta.json 的 quests.format）。 */
export const QUESTS_FORMAT = 1

/** 文件不存在时返回 undefined；别的读取错误照抛。 */
function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw e
  }
}

/** 一行一个 JSON 的文件：认得出来的行，和认不出来的行数。 */
function parseJsonLines<T>(content: string, parse: (raw: unknown) => T | undefined): { rows: T[]; bad: number } {
  const rows: T[] = []
  let bad = 0
  for (const line of content.split('\n')) {
    if (line.trim().length === 0) continue
    let row: T | undefined
    try {
      row = parse(JSON.parse(line))
    } catch {
      row = undefined
    }
    if (row === undefined) bad++
    else rows.push(row)
  }
  return { rows, bad }
}

function loadQuests(dir: string, meta: Record<string, unknown>, log: (message: string) => void): QuestBook | undefined {
  const fallback = 'the quest book is asked of the server instead (its content is in English)'
  try {
    const questsText = readText(path.join(dir, 'quests.jsonl'))
    const linesText = readText(path.join(dir, 'questlines.json'))
    if (questsText === undefined || linesText === undefined) {
      const missing = [questsText === undefined ? 'quests.jsonl' : '', linesText === undefined ? 'questlines.json' : ''].filter((n) => n.length > 0)
      log(`No quest book data (${dir} lacks ${missing.join(' and ')}); ${fallback}.`)
      return undefined
    }
    const info = isRecord(meta.quests) ? meta.quests : {}
    if (typeof info.format === 'number' && info.format !== QUESTS_FORMAT) {
      log(`The quest book data is in format version ${info.format}, but this brain reads only version ${QUESTS_FORMAT}; ${fallback}. Regenerate it with tools/make-packdata.py.`)
      return undefined
    }
    const { rows: quests, bad } = parseJsonLines<PackQuest>(questsText, parseQuest)
    const rawLines: unknown = JSON.parse(linesText)
    const lines = (isRecord(rawLines) && Array.isArray(rawLines.lines) ? rawLines.lines : []).map(parseQuestLine).filter((l): l is PackQuestLine => l !== undefined)
    if (quests.length === 0 || lines.length === 0) {
      log(`The quest book data is empty (${counted(quests.length, 'quest')}, ${counted(lines.length, 'chapter')}); ${fallback}.`)
      return undefined
    }
    const book = new QuestBook(quests, lines)
    const from = [typeof info.source === 'string' ? `from ${info.source}` : '', typeof info.generatedAt === 'string' ? `generated ${info.generatedAt}` : ''].filter((s) => s.length > 0)
    log(`Quest book: ${counted(book.size, 'quest')}, ${counted(book.lines.length, 'chapter')}${from.length > 0 ? ` (${from.join(', ')})` : ''}${bad > 0 ? `; ${skipped(bad, ' of quests.jsonl')}` : ''}.`)
    return book
  } catch (e) {
    log(`Cannot read the quest book data (${errorText(e)}); ${fallback}.`)
    return undefined
  }
}

function loadItems(dir: string, log: (message: string) => void): ItemTable | undefined {
  try {
    const content = readText(path.join(dir, 'items.jsonl'))
    if (content === undefined) {
      log('No item table (items.jsonl): items are searched on the server instead (English names only), and item names are the English ones the server gives.')
      return undefined
    }
    const { rows, bad } = parseJsonLines<PackItemInfo>(content, parseItem)
    if (rows.length === 0) {
      log('The item table (items.jsonl) is empty: items are searched on the server instead (English names only), and item names are the English ones the server gives.')
      return undefined
    }
    const table = new ItemTable(rows)
    log(`Item table: ${counted(table.size, 'item')}${bad > 0 ? `; ${skipped(bad, ' of items.jsonl')}` : ''}.`)
    return table
  } catch (e) {
    log(`Cannot read the item table (${errorText(e)}): items are searched on the server instead (English names only), and item names are the English ones the server gives.`)
    return undefined
  }
}

function loadBlocks(dir: string, log: (message: string) => void): BlockColor[] | undefined {
  const builtin = `pixel art uses the ${BUILTIN_BLOCK_COLORS.length} built-in blocks (wool and stained clay)`
  try {
    const content = readText(path.join(dir, 'blocks.jsonl'))
    if (content === undefined) {
      log(`No block color table (blocks.jsonl); ${builtin}.`)
      return undefined
    }
    const { rows, bad } = parseJsonLines<BlockColor>(content, parseBlockColor)
    if (rows.length === 0) {
      log(`The block color table (blocks.jsonl) is empty; ${builtin}.`)
      return undefined
    }
    log(`Block color table: ${counted(rows.length, 'block')}${bad > 0 ? `; ${skipped(bad, ' of blocks.jsonl')}` : ''}.`)
    return rows
  } catch (e) {
    log(`Cannot read the block color table (${errorText(e)}); ${builtin}.`)
    return undefined
  }
}

function loadRecipes(dir: string, log: (message: string) => void): RecipeBook | undefined {
  const fallback = 'how things are made and used is asked of the server instead (English only, and incomplete)'
  try {
    const loaded = RecipeBook.load(dir)
    if (!loaded) {
      log(`No recipe book (recipes.jsonl); ${fallback}.`)
      return undefined
    }
    const { book, bad, ms } = loaded
    if (book.size - bad <= 0) {
      book.close()
      log(`The recipe book (recipes.jsonl) is empty; ${fallback}.`)
      return undefined
    }
    log(`Recipe book: ${counted(book.size - bad, 'recipe')}, ${counted(book.handlers.length, 'recipe page')}, ${counted(book.counts.products, 'item')} made (read in ${ms} ms${book.fake > 0 ? `; ${book.fake} of the recipes the game marks as "shown in NEI for display", looked up as usual` : ''}${bad > 0 ? `; ${skipped(bad)}` : ''}).`)
    return book
  } catch (e) {
    log(`Cannot read the recipe book (${errorText(e)}); ${fallback}.`)
    return undefined
  }
}

function loadTextures(dir: string, log: (message: string) => void): TextureAtlas | undefined {
  const flat = "the panel's 3D preview is drawn in block colors"
  try {
    const index = readText(path.join(dir, 'textures', 'atlas.json'))
    const file = path.join(dir, 'textures', 'atlas.png')
    if (index === undefined || !fs.existsSync(file)) {
      log(`No block textures (textures/atlas.json and atlas.png); ${flat}. docs/PACKDATA.md says how to generate them.`)
      return undefined
    }
    const atlas = parseAtlas(JSON.parse(index), file)
    log(`Block textures: ${counted(atlas.tiles.size, 'tile')} (${atlas.tile} pixels each).`)
    return atlas
  } catch (e) {
    log(`Cannot read the block textures (${errorText(e)}); ${flat}.`)
    return undefined
  }
}

/** 读本地资料。什么情况下都不抛错：读到多少算多少，没读到的在 log 里各说一句。 */
export function loadPackData(dir: string, log: (message: string) => void = () => {}): PackData {
  if (fs.existsSync(path.join(dir, 'data.sqlite'))) {
    return loadPackDataSqlite(dir, log)
  }
  const data: PackData = { dir, source: 'flat' }
  if (!fs.existsSync(dir)) {
    log(`No packdata (${dir} does not exist): the quest book is asked of the server, in English. docs/PACKDATA.md says how to generate it.`)
    return data
  }
  let meta: Record<string, unknown> = {}
  try {
    const raw: unknown = JSON.parse(readText(path.join(dir, 'meta.json')) ?? '{}')
    if (isRecord(raw)) meta = raw
  } catch (e) {
    log(`Cannot read meta.json (${errorText(e)}); going on without it.`)
  }
  const quests = loadQuests(dir, meta, log)
  if (quests) data.quests = quests
  const items = loadItems(dir, log)
  if (items) data.items = items
  const blocks = loadBlocks(dir, log)
  if (blocks) data.blocks = blocks
  const textures = loadTextures(dir, log)
  if (textures) data.textures = textures
  const recipes = loadRecipes(dir, log)
  if (recipes) {
    data.recipes = recipes
    // 流体没有单独的文件：配方册里出现过的流体，加上物品表里“流体展示”物品的英文名
    const fluids = new FluidTable(recipes.fluidEntries(), items)
    if (fluids.size > 0) {
      data.fluids = fluids
      log(`Fluids: ${counted(fluids.size, 'fluid')} in the recipe book.`)
    }
  }
  try {
    const loaded = StructureBook.load(dir)
    // 文件不在就当没有，不用说
    if (loaded) {
      data.structures = loaded.book
      log(`Multiblock structures: ${counted(loaded.book.machines.length, 'machine')}, ${counted(loaded.rows, 'tier structure')}${loaded.bad > 0 ? ` (${skipped(loaded.bad)})` : ''}.`)
    }
  } catch (e) {
    log(`Cannot read the multiblock structures in structures.jsonl (${errorText(e)}); going on without them.`)
  }
  try {
    const loaded = CarvingBook.load(dir)
    // 文件不在就当没有，不用说
    if (loaded) {
      data.carving = loaded.book
      log(`Chisel groups: ${counted(loaded.book.groups.length, 'group')}, ${counted(loaded.book.variants, 'block')}${loaded.bad > 0 ? ` (${skipped(loaded.bad)})` : ''}.`)
    }
  } catch (e) {
    log(`Cannot read the chisel groups in carving.jsonl (${errorText(e)}); going on without them.`)
  }
  try {
    const loaded = GuideBook.load(dir)
    // 文件不在就当没有，不用说
    if (loaded) {
      // 指南里的物品、任务叫什么名字，从上面读到的物品表、流体表、任务书来；哪样没有，那里就原样留 id
      loaded.guide.bind({ items: data.items, fluids: data.fluids, quests: data.quests })
      data.guide = loaded.guide
      const books = loaded.guide.books()
      const english = books.reduce((n, b) => n + b.englishOnly, 0)
      log(`In-game guide: ${counted(books.length, 'book')}, ${counted(loaded.guide.size, 'page')} (${english > 0 ? `${english} of them in English only; ` : ''}${counted(loaded.rows, 'line')} in the file for both languages${loaded.bad > 0 ? `, ${skipped(loaded.bad)}` : ''}).`)
    }
  } catch (e) {
    log(`Cannot read the in-game guide in guide.jsonl (${errorText(e)}); going on without it.`)
  }
  try {
    const loaded = TooltipTable.load(dir)
    // 文件不在就当没有，不用说
    if (loaded) {
      data.tooltips = loaded.table
      const { shift, ctrl } = loaded.table.counts()
      // 它是按 id + meta 认的，和物品表不是同一次导出的也照用；对不上只说一声（可能有物品缺提示、有提示对不上物品）
      const info = isRecord(meta.tooltips) ? meta.tooltips : {}
      const itemsText = typeof info.itemsSha1 === 'string' && info.itemsSha1.length > 0 ? readText(path.join(dir, 'items.jsonl')) : undefined
      const other = itemsText !== undefined && itemLines(itemsText).sha1 !== String(info.itemsSha1).toLowerCase()
      log(
        `Item tooltips: ${counted(loaded.table.size, 'item has them', 'items have them')} (${shift} with another version while Shift is held, ${ctrl} while Ctrl is held; that is what is left of the ${counted(loaded.rows, 'line')} of the file after dropping the lines that are only interface hints${loaded.bad > 0 ? `; ${skipped(loaded.bad)}` : ''})${other ? '; they were not taken against the current item table (itemsSha1 differs), so they are matched by id/meta anyway' : ''}.`,
      )
    }
  } catch (e) {
    log(`Cannot read the item tooltips in tooltips.jsonl (${errorText(e)}); going on without them.`)
  }
  return data
}
