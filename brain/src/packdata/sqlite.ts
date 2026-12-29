// Reads packdata from gtnh-almanac's data.sqlite and images.sqlite (Node >=24 node:sqlite).
//
// Design notes:
// - Opens both DBs strictly read-only, validates PRAGMA application_id (1196707400 = "GTNH") and user_version.
// - Never loads the ~299k recipes or ~1.24M slots into JS heap: RecipeBook queries on demand with prepared statements
//   against the `slots_by_subject` index and a small LRU cache.
// - Optional M8 (recipe_overclocks, ore_veins, ...) and M9 (zh_CN names, search_cjk) tables/rows are tolerated.
// - Queries base tables directly (not DESIGN §5.5's slot_view) so slots.nbt and stacks.nbt are preserved.
// - Uses `recipes.id` as numeric `ref` (in tools/materials.ts a ref < 0 marks a chisel step) and exposes stable
//   `recipes.key` on Recipe, RecipeBook.getByKey/refOfKey, and planner LocalRecipeBinding.recipeKey.
// - Composes item icon sheets and the block texture atlas as PNGs on demand from images.sqlite using node:zlib
//   (png.ts): the panel and the vision renderer are handed whole sheets.

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SQLInputValue, StatementSync } from 'node:sqlite'
import { partition, pipe } from 'rambda'
import { RecentMap, counted, errorText, isRecord, parseJson, pushTo, stringsOf } from '../util.ts'
import { BUILTIN_BLOCK_COLORS } from './blocks.ts'
import type { BlockColor } from './blocks.ts'
import { CarvingBook } from './carving.ts'
import type { CarvingGroup, CarvingVariant } from './carving.ts'
import { FluidTable } from './fluids.ts'
import { GuideBook } from './guide.ts'
import type { GuideItemRef, GuidePage, GuideRedirect } from './guide.ts'
import type { ItemIcons } from './icons.ts'
import { ItemTable } from './items.ts'
import type { PackItemInfo } from './items.ts'
import { composeAtlasPng } from './png.ts'
import { QuestBook } from './quests.ts'
import type { PackItem, PackQuest, PackQuestLine, PackQuestReward, PackQuestTask } from './quests.ts'
import { ANY_META, RecipeBook, VENDING_HANDLER, choiceStack, uniquePairs } from './recipes.ts'
import type { GamePage, Recipe, RecipeFluid, RecipeHandler, RecipeSlot, RecipeStack } from './recipes.ts'
import { StructureBook } from './structures.ts'
import type { Structure, StructurePart } from './structures.ts'
import type { TextureAtlas } from './textures.ts'
import { TooltipTable } from './tooltips.ts'
import type { ItemTooltip } from './tooltips.ts'
import type { PackData } from './index.ts'

/** ASCII "GTNH" — written by gtnh-almanac into PRAGMA application_id. */
export const ALMANAC_APP_ID = 1196707400
/** Schema versions this loader knows how to read. Additive changes stay under user_version = 1. */
export const KNOWN_SCHEMA_VERSIONS: ReadonlySet<number> = new Set([1])

const RECIPE_CACHE_SIZE = 256
const ICON_SHEET_COLUMNS = 64
const ICON_SHEET_ROWS = 64
const ICON_SHEET_CELL = 32
const ICON_SHEET_CACHE_SIZE = 4
const BLOCK_TILE_SIZE = 16


/** Split an almanac item/stack key (`<registry>@<meta>` or `<registry>@<meta>#<h16>`) into id and meta. */
export function splitItemKey(key: string): { id: string; meta: number; stackKey?: string } {
  const [base = key, hash] = key.split('#', 2)
  const at = base.lastIndexOf('@')
  const metaText = at > 0 ? base.slice(at + 1) : ''
  return { id: at > 0 ? base.slice(0, at) : base, meta: /^\d+$/.test(metaText) ? Number(metaText) : 0, ...(hash !== undefined ? { stackKey: key } : {}) }
}

function fileStamp(file: string): string | undefined {
  try {
    const s = fs.statSync(file)
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
  } catch {
    return undefined
  }
}

/** The strings of a JSON array; undefined when the column holds no array. */
function parseStrings(text: string | null | undefined): string[] | undefined {
  const parsed = parseJson(text)
  return Array.isArray(parsed) ? stringsOf(parsed) : undefined
}

function colorTuple(rgb: number): [number, number, number] {
  return [(rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff]
}

export function hasTable(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name)
  return row !== undefined
}

/** The rows a query gives, or none when one of the tables it needs is not in this build. */
function rowsOf<T>(db: DatabaseSync, tables: readonly string[], sql: string, ...params: SQLInputValue[]): T[] {
  return tables.every((name) => hasTable(db, name)) ? (db.prepare(sql).all(...params) as unknown as T[]) : []
}

/** Values gathered in lists under a key, in the order of their rows. */
function gathered<R, K, V>(rows: readonly R[], entry: (row: R) => readonly [K, V]): Map<K, V[]> {
  const lists = new Map<K, V[]>()
  for (const row of rows) pushTo(lists, ...entry(row))
  return lists
}

/** Closes a database that may be closed already, or was never opened. */
function closeQuietly(db: DatabaseSync | undefined): void {
  try { db?.close() } catch { /* already closed */ }
}

/** Open a gtnh-almanac SQLite file read-only and validate its application_id and user_version. */
export function openAlmanacDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true })
  const pragma = (name: string): number => Number((db.prepare(`PRAGMA ${name}`).get() as Record<string, number> | undefined)?.[name] ?? 0)
  try {
    const appId = pragma('application_id')
    if (appId !== ALMANAC_APP_ID) {
      throw new Error(`${path.basename(file)} has unexpected application_id ${appId} (expected ${ALMANAC_APP_ID})`)
    }
    const version = pragma('user_version')
    if (!KNOWN_SCHEMA_VERSIONS.has(version)) {
      throw new Error(`${path.basename(file)} uses schema user_version ${version}; supported: ${[...KNOWN_SCHEMA_VERSIONS].join(', ')}`)
    }
    return db
  } catch (e) {
    closeQuietly(db)
    throw e
  }
}

export function readDatasetMeta(db: DatabaseSync): Record<string, string> {
  return Object.fromEntries(rowsOf<{ key: string; value: string }>(db, ['dataset'], 'SELECT key, value FROM dataset').map((row) => [row.key, row.value]))
}

/**
 * Load localized names for every subject: `en_US` is always primary, and when `zh_CN` exists (M9)
 * `name` uses `zh_CN` while `en` preserves `en_US` (matching PackData's bilingual contract).
 */
interface LocalizedName {
  name: string
  en?: string
}

type NamesMap = Map<number, LocalizedName>

function loadNamesMap(db: DatabaseSync): NamesMap {
  const names: NamesMap = new Map()
  const english = new Map<number, string>()
  for (const row of rowsOf<{ subject: number; lang: string; name: string }>(db, ['names'], "SELECT subject, lang, name FROM names WHERE lang IN ('en_US', 'zh_CN')")) {
    if (row.lang === 'zh_CN') names.set(row.subject, { name: row.name })
    else english.set(row.subject, row.name)
  }
  for (const [subject, en] of english) {
    const own = names.get(subject)
    if (!own) names.set(subject, { name: en })
    else if (en && own.name !== en) own.en = en
  }
  return names
}

// ── Shared lookup indices (lightweight integer maps avoiding full scans on unindexed tables) ──

interface SubjectIndices {
  itemSubject: Map<string, number>
  fluidSubject: Map<string, number>
  oreSubject: Map<string, number>
  /** The NBT stacks of an item, in key order. */
  stacksOfItem: Map<number, number[]>
  choicesOfMember: Map<number, number[]>
  oresOfItem: Map<string, string[]>
  fluidNames: Map<string, string>
}

function buildIndices(db: DatabaseSync, names: NamesMap): SubjectIndices {
  const subjects = (where: string, ...params: SQLInputValue[]) => rowsOf<{ id: number; key: string }>(db, ['subjects'], `SELECT id, key FROM subjects WHERE ${where}`, ...params)
  const itemSubject = new Map(rowsOf<ItemRow>(db, ['items'], 'SELECT subject, registry, meta FROM items').map((r) => [`${r.registry}/${r.meta}`, r.subject]))
  // "Any meta of this item" is a subject of its own, with no row in items
  for (const r of subjects("kind = 'item' AND key LIKE ?", `%@${ANY_META}`)) {
    const { id, meta } = splitItemKey(r.key)
    itemSubject.set(`${id}/${meta}`, r.id)
  }
  const fluids = subjects("kind = 'fluid'")
  const stacks = rowsOf<{ item: number; subject: number }>(db, ['stacks'], 'SELECT st.item, st.subject FROM stacks st JOIN subjects s ON s.id = st.subject ORDER BY s.key')
  const choices = rowsOf<{ member: number; choice: number }>(db, ['choice_members'], 'SELECT member, choice FROM choice_members')
  const ores = rowsOf<{ ore: string; registry: string; meta: number }>(db, ['ore_members'], 'SELECT s.key AS ore, om.registry, om.meta FROM ore_members om JOIN subjects s ON s.id = om.ore ORDER BY s.key')
  return {
    itemSubject,
    fluidSubject: new Map(fluids.map((r) => [r.key, r.id])),
    oreSubject: new Map(subjects("kind = 'ore'").map((r) => [r.key, r.id])),
    stacksOfItem: gathered(stacks, (r) => [r.item, r.subject]),
    choicesOfMember: gathered(choices, (r) => [r.member, r.choice]),
    oresOfItem: gathered(ores, (r) => [`${r.registry}/${r.meta}`, r.ore]),
    fluidNames: new Map(fluids.map((r) => [r.key, names.get(r.id)?.name ?? r.key])),
  }
}

/** What identifies an item in the rows below. */
interface ItemRow {
  subject: number
  registry: string
  meta: number
}

/** Optional FTS5 lookup returning matching subject keys for queries >= 3 chars (or CJK via search_cjk). */
export interface SqliteSearchHelper {
  itemKeysMatching(query: string, limit: number): string[] | undefined
}

/** Overlapping pairs of characters from each run of Chinese, Japanese or Korean text. */
function buildCjkGrams(text: string): string[] {
  return (text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? []).flatMap((run) =>
    run.length === 1 ? [run] : Array.from({ length: run.length - 1 }, (_, i) => run.slice(i, i + 2)),
  )
}

function createSearchHelper(db: DatabaseSync): SqliteSearchHelper | undefined {
  /** Looks up quoted words in one FTS table; undefined when the build lacks it. */
  const finder = (table: 'search' | 'search_cjk') => {
    if (!hasTable(db, table)) return undefined
    const stmt = db.prepare(`SELECT DISTINCT key FROM ${table} WHERE kind IN ('item', 'stack') AND ${table} MATCH ? LIMIT ?`)
    return (words: readonly string[], limit: number): string[] | undefined => {
      try {
        const rows = stmt.all(words.map((w) => `"${w.replaceAll('"', '""')}"`).join(' AND '), limit) as { key: string }[]
        return rows.map((r) => r.key)
      } catch {
        return undefined
      }
    }
  }
  const findText = finder('search')
  const findCjk = finder('search_cjk')
  if (!findText && !findCjk) return undefined
  return {
    itemKeysMatching(query: string, limit: number): string[] | undefined {
      const trimmed = query.trim()
      if (/[^\x00-\x7f]/.test(trimmed)) {
        const grams = findCjk ? buildCjkGrams(trimmed) : []
        return grams.length > 0 ? findCjk?.(grams, limit) : undefined
      }
      return trimmed.length < 3 ? undefined : findText?.([trimmed], limit)
    },
  }
}

// ── Domain loaders ──

/**
 * The subject whose name and tooltip stand for an item: the item itself, or for one that only has names with NBT
 * (tool parts, assembled tools) its first named stack. Undefined when nothing names it.
 */
function formOfItem(subject: number, names: NamesMap, indices: SubjectIndices): number | undefined {
  if (names.has(subject)) return subject
  return indices.stacksOfItem.get(subject)?.find((stack) => names.has(stack))
}

function loadSqliteItems(db: DatabaseSync, names: NamesMap, indices: SubjectIndices): ItemTable | undefined {
  // Order NEI-listed items first by nei_index, then non-NEI items by subject id.
  const rows = rowsOf<ItemRow>(db, ['items'], 'SELECT subject, registry, meta FROM items ORDER BY CASE WHEN in_nei = 1 THEN 0 ELSE 1 END, COALESCE(nei_index, 0), subject')
  if (rows.length === 0) return undefined
  return new ItemTable(rows.map((r): PackItemInfo => {
    const form = formOfItem(r.subject, names, indices)
    const localized = form === undefined ? undefined : names.get(form)
    const name = localized?.name ?? (r.meta === 0 ? r.registry : `${r.registry}@${r.meta}`)
    const exactOres = indices.oresOfItem.get(`${r.registry}/${r.meta}`)
    const wildOres = r.meta === ANY_META ? undefined : indices.oresOfItem.get(`${r.registry}/${ANY_META}`)
    const ores = exactOres && wildOres ? [...new Set([...exactOres, ...wildOres])] : (exactOres ?? wildOres)
    const variants = (indices.stacksOfItem.get(r.subject) ?? []).filter((stack) => {
      const other = names.get(stack)?.name
      return stack !== form && other !== undefined && other !== name
    }).length
    return {
      id: r.registry,
      meta: r.meta,
      name,
      ...(localized ? {} : { unnamed: true as const }),
      ...(localized?.en ? { en: localized.en } : {}),
      ...(ores ? { ores } : {}),
      ...(variants > 0 ? { variants } : {}),
    }
  }))
}

function loadSqliteFluids(db: DatabaseSync, names: NamesMap, items: ItemTable | undefined): FluidTable | undefined {
  const rows = rowsOf<{ subject: number; key: string }>(db, ['fluids'], 'SELECT f.subject, s.key FROM fluids f JOIN subjects s ON s.id = f.subject ORDER BY s.key')
  if (rows.length === 0) return undefined
  const table = new FluidTable(rows.map((r) => [r.key, names.get(r.subject)?.name ?? r.key]), items)
  // Attach English name from names table when zh_CN is primary.
  for (const r of rows) {
    const en = names.get(r.subject)?.en
    const info = en ? table.get(r.key) : undefined
    if (info) info.en ??= en
  }
  return table
}

function loadSqliteBlocks(db: DatabaseSync, names: NamesMap): BlockColor[] | undefined {
  const rows = rowsOf<ItemRow & { color: number; color_top: number | null; texture: string; texture_top: string | null }>(
    db,
    ['blocks'],
    'SELECT b.subject, i.registry, i.meta, b.color, b.color_top, b.texture, b.texture_top FROM blocks b JOIN items i ON i.subject = b.subject WHERE i.meta >= 0 AND i.meta <= 15 ORDER BY i.registry, i.meta',
  )
  if (rows.length === 0) return undefined
  return rows.map((r): BlockColor => ({
    id: r.registry,
    meta: r.meta,
    color: colorTuple(r.color),
    ...names.get(r.subject),
    ...(r.color_top !== null ? { top: colorTuple(r.color_top) } : {}),
    ...(r.texture ? { tex: r.texture } : {}),
    ...(r.texture_top ? { texTop: r.texture_top } : {}),
  }))
}

function loadSqliteStructures(db: DatabaseSync, names: NamesMap, items: ItemTable | undefined): { book: StructureBook; rows: number } | undefined {
  const rows = rowsOf<ItemRow & Record<'tiers' | 'size' | 'origin' | 'palette' | 'runs', string> & { max_tier: number }>(
    db,
    ['structures'],
    'SELECT st.controller AS subject, i.registry, i.meta, st.tiers, st.max_tier, st.size, st.origin, st.palette, st.runs FROM structures st JOIN items i ON i.subject = st.controller ORDER BY i.registry, i.meta',
  )
  if (rows.length === 0) return undefined

  // Attach controller tooltips (plain -> info, shift -> structureInfo) when tooltips table is present; Chinese ones,
  // which come last, replace the English.
  const tips = new Map<string, string[]>()
  for (const r of rowsOf<Pick<TooltipRow, 'subject' | 'mode' | 'lines'>>(
    db,
    ['tooltips'],
    "SELECT t.subject, t.mode, t.lines FROM tooltips t WHERE t.subject IN (SELECT DISTINCT controller FROM structures) AND t.mode IN ('plain', 'shift') AND t.lang IN ('en_US', 'zh_CN') ORDER BY t.lang",
  )) {
    const lines = parseStrings(r.lines)
    if (lines) tips.set(`${r.subject}:${r.mode}`, lines)
  }

  const byKey = new Map<string, Structure>()
  let count = 0
  for (const r of rows) {
    const tiers = parseJson(r.tiers)
    const size = parseJson(r.size)
    const origin = parseJson(r.origin)
    const rawPalette = parseJson(r.palette)
    const rawRuns = parseJson(r.runs)
    if (!Array.isArray(tiers) || !isTriple(size) || !isTriple(origin) || !Array.isArray(rawPalette) || !Array.isArray(rawRuns)) continue
    const palette = rawPalette.map((p): StructurePart => {
      const ref = isRecord(p) ? [p.item, p.block].find((x) => typeof x === 'string' && x.length > 0) : undefined
      const { id, meta } = splitItemKey(typeof ref === 'string' ? ref : 'minecraft:air@0')
      // A part is named as its item is; one the item table has no name for stays without
      const item = items?.get(id, meta)
      return { id, meta, ...(item && !item.unnamed ? { name: item.name, ...(item.en ? { en: item.en } : {}) } : {}) }
    })
    const runs = Int32Array.from(rawRuns.map((n) => (typeof n === 'number' ? n : 0)))
    const cells = new Map<number, number>()
    for (let i = 0; i + 1 < runs.length; i += 2) {
      const idx = runs[i]!
      const n = runs[i + 1]!
      if (idx > 0 && n > 0) cells.set(idx, (cells.get(idx) ?? 0) + n)
    }
    const blocks = [...cells.entries()].sort((a, b) => a[0] - b[0]).flatMap(([idx, n]) => {
      const part = palette[idx]
      return part ? [{ ...part, n }] : []
    })
    const key = `${r.registry}/${r.meta}`
    let machine = byKey.get(key)
    if (!machine) {
      machine = {
        id: r.registry,
        meta: r.meta,
        name: names.get(r.subject)?.name ?? key,
        maxTier: r.max_tier,
        rows: [],
        info: tips.get(`${r.subject}:plain`) ?? [],
        structureInfo: tips.get(`${r.subject}:shift`) ?? [],
      }
      byKey.set(key, machine)
    }
    const tierNums = tiers.filter((t): t is number => typeof t === 'number')
    machine.maxTier = Math.max(machine.maxTier, r.max_tier, ...tierNums)
    machine.rows.push({ tiers: tierNums, size: size.map(Number) as Triple, controller: origin.map(Number) as Triple, blocks, palette, runs })
    count++
  }
  if (count === 0) return undefined
  for (const m of byKey.values()) m.rows.sort((a, b) => (a.tiers[0] ?? 0) - (b.tiers[0] ?? 0))
  return { book: new StructureBook([...byKey.values()]), rows: count }
}

type Triple = [number, number, number]
const isTriple = (v: unknown): v is unknown[] => Array.isArray(v) && v.length === 3

function loadSqliteCarving(db: DatabaseSync, names: NamesMap): CarvingBook | undefined {
  const tables = ['carving_groups', 'carving_members']
  const members = rowsOf<{ grp: string; subject: number; key: string }>(
    db,
    tables,
    'SELECT cm.grp, cm.subject, s.key FROM carving_members cm JOIN subjects s ON s.id = cm.subject ORDER BY cm.grp, s.key',
  )
  const membersByGrp = gathered(members, (r): [string, CarvingVariant] => {
    const name = names.get(r.subject)?.name
    const { id, meta } = splitItemKey(r.key)
    return [r.grp, { id, meta, ...(name ? { name } : {}) }]
  })
  const groups = rowsOf<{ grp: string; ore: string | null }>(db, tables, 'SELECT grp, ore FROM carving_groups ORDER BY grp').flatMap((g): CarvingGroup[] => {
    const variants = membersByGrp.get(g.grp)
    return variants ? [{ group: g.grp, ...(g.ore ? { ore: g.ore } : {}), variants }] : []
  })
  return groups.length > 0 ? new CarvingBook(groups) : undefined
}

const stripBqPrefix = (type: string): string => type.replace(/^bq_standard:/, '')

/** One item (or fluid) a quest task asks for or a reward gives. */
interface QuestItemRow {
  /** Which task or reward it belongs to: quest, line break, number. */
  owner: string
  kind: string
  key: string
  amount: number
  ore: string | null
  nbt: string | null
  stack_nbt: string | null
}

function loadQuestItems(db: DatabaseSync, table: 'quest_task_items' | 'quest_reward_items', part: 'task' | 'reward'): QuestItemRow[] {
  return rowsOf(
    db,
    [table],
    `SELECT qi.quest || char(10) || qi.${part} AS owner, s.kind, s.key, qi.amount, qi.ore, qi.nbt, st.nbt AS stack_nbt FROM ${table} qi JOIN subjects s ON s.id = qi.subject LEFT JOIN stacks st ON st.subject = qi.subject ORDER BY qi.quest, qi.${part}, qi.slot`,
  )
}

function questItem(r: QuestItemRow): PackItem {
  const { id, meta } = splitItemKey(r.key)
  const nbt = parseJson(r.nbt ?? r.stack_nbt)
  return {
    id,
    ...(meta !== ANY_META ? { meta } : {}),
    count: r.amount,
    ...(r.ore ? { ore: r.ore } : {}),
    ...(nbt !== undefined ? { nbt } : {}),
  }
}

/**
 * The names and descriptions of quests or of quest lines, as fields of their records: the Chinese text when there is
 * any, with a differing English one beside it.
 */
function loadQuestTexts(db: DatabaseSync, table: 'quest_text' | 'quest_line_text', column: 'quest' | 'line'): (id: string) => Pick<PackQuest, 'name' | 'en' | 'desc' | 'descEn'> {
  type TextRow = { id: string; lang: 'en_US' | 'zh_CN'; title: string; description: string }
  const texts = new Map<string, Partial<Record<TextRow['lang'], TextRow>>>()
  for (const r of rowsOf<TextRow>(db, [table], `SELECT ${column} AS id, lang, title, description FROM ${table} WHERE lang IN ('en_US', 'zh_CN')`)) {
    texts.set(r.id, { ...texts.get(r.id), [r.lang]: r })
  }
  return (id) => {
    const { en_US: en, zh_CN: zh } = texts.get(id) ?? {}
    const name = zh?.title || en?.title || id
    const desc = zh?.description || en?.description || ''
    return {
      name,
      ...(en?.title && en.title !== name ? { en: en.title } : {}),
      desc,
      ...(en?.description && en.description !== desc ? { descEn: en.description } : {}),
    }
  }
}

function loadSqliteQuests(db: DatabaseSync): QuestBook | undefined {
  const tables = ['quests', 'quest_lines']
  const lineRows = rowsOf<{ line: string }>(db, tables, 'SELECT line FROM quest_lines ORDER BY ordinal')
  const questRows = rowsOf<{ quest: string; main: number; visibility: string | null; logic: string; task_logic: string; repeat: number | null; auto_claim: number }>(
    db,
    tables,
    'SELECT quest, main, visibility, logic, task_logic, repeat, auto_claim FROM quests ORDER BY quest',
  )
  if (lineRows.length === 0 || questRows.length === 0) return undefined

  const lineText = loadQuestTexts(db, 'quest_line_text', 'line')
  const questText = loadQuestTexts(db, 'quest_text', 'quest')
  const lineMembers = gathered(rowsOf<{ line: string; quest: string }>(db, ['quest_line_members'], 'SELECT line, quest FROM quest_line_members ORDER BY line, ordinal'), (r) => [r.line, r.quest])
  const prereqs = gathered(rowsOf<{ quest: string; prerequisite: string }>(db, ['quest_prerequisites'], 'SELECT quest, prerequisite FROM quest_prerequisites ORDER BY quest, ordinal'), (r) => [r.quest, r.prerequisite])

  const [wantedFluids, wantedItems] = pipe(loadQuestItems(db, 'quest_task_items', 'task'), partition((r) => r.kind === 'fluid'))
  const taskItems = gathered(wantedItems, (r) => [r.owner, questItem(r)])
  const taskFluids = gathered(wantedFluids, (r) => [r.owner, { fluid: r.key, mb: r.amount }])
  const tasksByQuest = new Map<string, PackQuestTask[]>()
  for (const r of rowsOf<{
    quest: string; task: number; type: string; consume: number | null; any_one: number; ignore_nbt: number
    allow: string | null; target: string | null; count: number | null; range: number | null; location: string | null
  }>(db, ['quest_tasks'], 'SELECT quest, task, type, consume, any_one, ignore_nbt, allow, target, count, range, location FROM quest_tasks ORDER BY quest, task')) {
    const items = taskItems.get(`${r.quest}\n${r.task}`)
    const fluids = taskFluids.get(`${r.quest}\n${r.task}`)
    const allow = parseStrings(r.allow)
    const location = parseJson(r.location)
    pushTo(tasksByQuest, r.quest, {
      type: stripBqPrefix(r.type),
      ...(items ? { items } : {}),
      ...(fluids ? { fluids } : {}),
      ...(r.any_one === 1 ? { anyOne: true } : {}),
      ...(r.ignore_nbt === 1 ? { ignoreNBT: true } : {}),
      ...(r.consume !== null ? { consume: r.consume === 1 } : {}),
      ...(allow ? { allow } : {}),
      ...(r.target ? { target: r.target } : {}),
      ...(r.count !== null ? { count: r.count } : {}),
      ...(r.range !== null ? { range: r.range } : {}),
      ...(isRecord(location) ? { location: location as NonNullable<PackQuestTask['location']> } : {}),
    })
  }

  const rewardItems = gathered(loadQuestItems(db, 'quest_reward_items', 'reward'), (r) => [r.owner, questItem(r)])
  const rewardsByQuest = new Map<string, PackQuestReward[]>()
  for (const r of rowsOf<{ quest: string; reward: number; type: string; completes: string | null; amount: number | null; levels: number | null }>(
    db,
    ['quest_rewards'],
    'SELECT quest, reward, type, completes, amount, levels FROM quest_rewards ORDER BY quest, reward',
  )) {
    const items = rewardItems.get(`${r.quest}\n${r.reward}`)
    pushTo(rewardsByQuest, r.quest, {
      type: stripBqPrefix(r.type),
      ...(items ? { items } : {}),
      ...(r.completes ? { quest: r.completes } : {}),
      ...(r.amount !== null ? { amount: r.amount, levels: r.levels === 1 } : {}),
    })
  }

  const lines = lineRows.map((r): PackQuestLine => ({ id: r.line, ...lineText(r.line), quests: lineMembers.get(r.line) ?? [] }))
  const quests = questRows.map((r): PackQuest => ({
    id: r.quest,
    ...questText(r.quest),
    lines: [],
    main: r.main === 1,
    ...(r.visibility && r.visibility !== 'NORMAL' ? { visibility: r.visibility } : {}),
    pre: prereqs.get(r.quest) ?? [],
    logic: r.logic || 'AND',
    taskLogic: r.task_logic || 'AND',
    ...(r.repeat !== null && r.repeat >= 0 ? { repeat: r.repeat } : {}),
    ...(r.auto_claim === 1 ? { autoClaim: true } : {}),
    tasks: tasksByQuest.get(r.quest) ?? [],
    rewards: rewardsByQuest.get(r.quest) ?? [],
  }))
  return new QuestBook(quests, lines)
}

/** A machine's tier written after its name ("Advanced Bending Machine II"). */
const TIER_NUMERAL = /\s+[IVX]+$/

/**
 * What a kind of recipe is called when the dataset has no name for it, from its machines' names: with three or more,
 * the ending most of them share ("Basic Bending Machine", "Advanced Bending Machine II" → "Bending Machine");
 * otherwise, or when no ending is shared by most, the first machine's name. undefined when no machine has a name.
 */
export function machinesName(machines: readonly string[]): string | undefined {
  const named = machines.map((name) => name.replace(TIER_NUMERAL, '').trim()).filter((name) => name.length > 0)
  if (named.length === 0) return undefined
  const words = named.map((name) => name.split(/\s+/))
  for (let length = Math.max(...words.map((w) => w.length)); named.length >= 3 && length > 0; length--) {
    const endings = new Map<string, number>()
    for (const w of words) if (w.length >= length) endings.set(w.slice(-length).join(' '), (endings.get(w.slice(-length).join(' ')) ?? 0) + 1)
    const [ending, count] = [...endings].sort((x, y) => y[1] - x[1])[0] ?? ['', 0]
    if (count * 2 > named.length) return ending
  }
  return named[0]
}

function loadSqliteGuide(db: DatabaseSync): GuideBook | undefined {
  if (!hasTable(db, 'guide_pages')) return undefined
  const columns = new Set((db.prepare("SELECT name FROM pragma_table_info('guide_pages')").all() as { name: string }[]).map((c) => c.name))
  const sourceCol = columns.has('source') ? ', source' : ''
  const rows = rowsOf<{
    book: string; path: string; lang: string; title: string | null; parent: string | null; position: number | null
    items: string; quests: string; categories: string; author: string | null; date: string | null; markdown: string; source?: string | null
  }>(db, ['guide_pages'], `SELECT book, path, lang, title, parent, position, items, quests, categories, author, date, markdown${sourceCol} FROM guide_pages ORDER BY book, path, lang`)
  if (rows.length === 0) return undefined
  const redirects = rowsOf<{ title: string; book: string; path: string; fragment: string | null }>(
    db,
    ['guide_redirects'],
    'SELECT title, book, path, fragment FROM guide_redirects ORDER BY title',
  ).map((r): GuideRedirect => ({
    title: r.title,
    book: r.book,
    path: r.path,
    ...(r.fragment ? { fragment: r.fragment } : {}),
  }))
  return new GuideBook(rows.map((r): GuidePage => {
    const items = parseJson(r.items)
    return {
      book: r.book,
      lang: r.lang,
      path: r.path,
      title: r.title?.trim() || r.path,
      ...(r.parent ? { parent: r.parent } : {}),
      ...(r.position !== null ? { position: r.position } : {}),
      items: Array.isArray(items) ? items.filter((x): x is GuideItemRef => isRecord(x) && typeof x.id === 'string') : [],
      quests: parseStrings(r.quests) ?? [],
      categories: parseStrings(r.categories) ?? [],
      ...(r.author ? { author: r.author } : {}),
      ...(r.date ? { date: r.date } : {}),
      ...(r.source ? { source: r.source } : {}),
      text: r.markdown,
    }
  }), redirects)
}

interface TooltipRow {
  subject: number
  key: string
  lang: string
  mode: string
  lines: string
}

/** Which field of an item's tooltip each view of it goes in. */
const TOOLTIP_FIELDS: Readonly<Record<string, 'tip' | 'shift' | 'ctrl'>> = { plain: 'tip', shift: 'shift', ctrl: 'ctrl' }

function loadSqliteTooltips(db: DatabaseSync, names: NamesMap, indices: SubjectIndices): { table: TooltipTable; rows: number } | undefined {
  const rows = rowsOf<TooltipRow>(db, ['tooltips'], "SELECT t.subject, s.key, t.lang, t.mode, t.lines FROM tooltips t JOIN subjects s ON s.id = t.subject WHERE s.kind IN ('item', 'stack') AND t.lang IN ('en_US', 'zh_CN') ORDER BY t.subject, CASE WHEN t.lang = 'zh_CN' THEN 0 ELSE 1 END")
  if (rows.length === 0) return undefined
  // A stack's tooltip counts only when that stack stands for its item
  const forms = new Set([...indices.stacksOfItem.keys()].map((item) => formOfItem(item, names, indices)))
  // One language for all views of an item: the one of its first row
  const grouped = new Map<string, { lang: string; tooltip: { id: string; meta: number } & Partial<ItemTooltip> }>()
  for (const r of rows) {
    if (r.key.includes('#') && !forms.has(r.subject)) continue
    let entry = grouped.get(r.key)
    if (!entry) {
      const { id, meta } = splitItemKey(r.key)
      entry = { lang: r.lang, tooltip: { id, meta } }
      grouped.set(r.key, entry)
    }
    if (entry.lang !== r.lang) continue
    const lines = parseStrings(r.lines)
    const field = TOOLTIP_FIELDS[r.mode]
    if (lines && field) entry.tooltip[field] = lines
  }
  return { table: new TooltipTable([...grouped.values()].map((entry) => entry.tooltip)), rows: rows.length }
}

// ── SQLite RecipeBook backend (on-demand prepared statements, small LRU cache) ──

interface CategoryRow {
  subject: number
  key: string
  native: string
  source: string
  family: string
  mod_id: string | null
  handler_class: string | null
  grid: number
  recipes: number
}

interface RecipeRow {
  id: number
  key: string
  category: number
  natural: string | null
  eut: number | null
  ticks: number | null
  special: number | null
  width: number | null
  height: number | null
  display_only: number
  hidden: number
  extra: string | null
}

interface SlotRow {
  side: string
  slot: number
  kind: string
  key: string
  subject: number
  amount: number
  consumed: number
  chance: number | null
  nbt: string | null
  stack_nbt: string | null
}

/**
 * Categories read from these registries describe what NEI pages of the same database already list, so the recipe book
 * leaves them out: with both, each such recipe would show twice.
 */
const REGISTRY_TWIN_FAMILIES: ReadonlySet<string> = new Set(['thaumcraft', 'bees', 'crops', 'mobs'])

/** The registry records a production plan reads, by the NEI page class that lists the same recipes. */
const PLANNING_TWINS: Readonly<Record<string, { records: string; natural: (nbt: unknown) => string | undefined }>> = {
  'net.bdew.neiaddons.forestry.bees.BeeProduceHandler': { records: 'forestry:bees', natural: beeSpeciesOf },
  'com.gtnewhorizon.cropsnh.compatibility.NEI.NEICropsNHCropHandler': { records: 'cropsnh:crops', natural: cropOf },
}

/** Walks typed NBT JSON (`{"Genome":{"c":{…}}}`). */
function nbtAt(value: unknown, ...steps: string[]): unknown {
  return steps.reduce<unknown>((at, step) => isRecord(at) ? at[step] : undefined, value)
}
/** The species a bee stack is: the active allele of its first chromosome. */
function beeSpeciesOf(nbt: unknown): string | undefined {
  const chromosomes = nbtAt(nbt, 'Genome', 'c', 'Chromosomes', 'list')
  const species = Array.isArray(chromosomes) ? chromosomes.find((c) => nbtAt(c, 'c', 'Slot', 'b') === 0) : undefined
  const uid = nbtAt(species, 'c', 'UID0', 'str')
  return typeof uid === 'string' ? uid : undefined
}
/** The crop a CropsNH seed stack grows. */
function cropOf(nbt: unknown): string | undefined {
  const crop = nbtAt(nbt, 'crop', 'str')
  return typeof crop === 'string' ? crop : undefined
}

class SqliteRecipeBook extends RecipeBook {
  readonly handlers: readonly RecipeHandler[]
  readonly size: number
  readonly fake: number

  private readonly db: DatabaseSync
  private readonly dbFile: string
  private readonly loadedStamp: string | undefined
  private readonly dataset: Record<string, string>
  private readonly indices: SubjectIndices
  private readonly handlerByCategoryId = new Map<number, RecipeHandler>()
  private readonly categoryIdByHandlerKey = new Map<string, number[]>()
  private readonly handlerByKey = new Map<string, RecipeHandler>()
  private readonly recipeCache = new RecentMap<number, Recipe>(RECIPE_CACHE_SIZE)
  /** Registry records for planning, apart from recipeCache so that no listing or lookup returns them. */
  private readonly planningCache = new RecentMap<number, Recipe>(RECIPE_CACHE_SIZE)
  private readonly planningHandlers = new Map<number, RecipeHandler>()
  /** NEI page category → how to find a listed recipe's registry record. */
  private readonly planningPages = new Map<number, { category: number; natural: (nbt: unknown) => string | undefined }>()
  private planningLabels: Map<string, string> | undefined
  private radiationRecorded: boolean | undefined
  private readonly snapshotCache = new RecentMap<number, Record<string, unknown>>(RECIPE_CACHE_SIZE)
  private cachedCounts: { products: number; ingredients: number } | undefined
  private closed = false

  private readonly stmts: ReturnType<typeof prepareRecipeStatements>
  /** Prepared on first use; null when the build does not record it. */
  private stmtGameCategory: StatementSync | null | undefined
  private stmtGameOutputs: StatementSync | null | undefined
  private readonly vendingCategories: number[] = []
  /** SQL for a `recipes r` in the book: not hidden, and not in a category the book leaves out. */
  private readonly listed: string

  constructor(
    db: DatabaseSync,
    dbFile: string,
    loadedStamp: string | undefined,
    dataset: Record<string, string>,
    names: NamesMap,
    indices: SubjectIndices,
  ) {
    super()
    this.db = db
    this.dbFile = dbFile
    this.loadedStamp = loadedStamp
    this.dataset = dataset
    this.indices = indices

    // Load categories and category_machines once (only ~364 rows).
    const allCategories = rowsOf<CategoryRow>(
      db,
      ['categories'],
      'SELECT c.subject, s.key, c.native, c.source, c.family, c.mod_id, c.handler_class, c.grid, c.recipes FROM categories c JOIN subjects s ON s.id = c.subject ORDER BY c.subject',
    )
    const catRows = allCategories.filter((c) => !REGISTRY_TWIN_FAMILIES.has(c.family))
    const leftOut = allCategories.filter((c) => REGISTRY_TWIN_FAMILIES.has(c.family)).map((c) => c.subject)
    this.listed = leftOut.length > 0 ? `r.hidden = 0 AND r.category NOT IN (${leftOut.join(',')})` : 'r.hidden = 0'

    const machines = rowsOf<{ category: number; machine: number; registry: string; meta: number }>(
      db,
      ['category_machines'],
      'SELECT cm.category, cm.machine, i.registry, i.meta FROM category_machines cm JOIN items i ON i.subject = cm.machine ORDER BY cm.category, cm.ordinal',
    )
    const machinesByCat = gathered(machines, (m) => [m.category, { id: m.registry, meta: m.meta }])
    const machineNamesByCat = gathered(machines, (m) => [m.category, names.get(m.machine)?.name ?? ''])

    this.handlers = catRows.map((c) => {
      const base = c.family === 'gregtech' ? c.native : c.family === 'nei' ? c.handler_class || c.native || c.key : c.key
      // Guarantee handler key uniqueness even if two NEI pages share a handler_class.
      let key = base
      for (let n = 2; this.handlerByKey.has(key); n++) key = `${base}#${n}`
      if (c.handler_class === VENDING_HANDLER || key === VENDING_HANDLER) this.vendingCategories.push(c.subject)
      const handler: RecipeHandler = {
        key,
        name: names.get(c.subject)?.name ?? machinesName(machineNamesByCat.get(c.subject) ?? []) ?? c.native ?? key,
        ...(c.mod_id ? { mod: c.mod_id } : {}),
        machines: machinesByCat.get(c.subject) ?? [],
        grid: c.grid === 1,
        gregtech: c.family === 'gregtech',
      }
      this.handlerByCategoryId.set(c.subject, handler)
      this.handlerByKey.set(key, handler)
      pushTo(this.categoryIdByHandlerKey, key, c.subject)
      return handler
    })
    for (const page of catRows) {
      const twin = page.handler_class ? PLANNING_TWINS[page.handler_class] : undefined
      const record = twin && allCategories.find((c) => c.key === twin.records)
      if (!twin || !record) continue
      this.planningPages.set(page.subject, { category: record.subject, natural: twin.natural })
      this.planningHandlers.set(record.subject, { key: record.key, name: names.get(record.subject)?.name ?? record.key, machines: [], grid: false, gregtech: false })
    }

    const stats = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(r.display_only), 0) AS fake FROM recipes r WHERE ${this.listed}`).get() as { total: number; fake: number }
    this.size = Number(stats.total)
    this.fake = Number(stats.fake)
    this.stmts = prepareRecipeStatements(db)
  }

  /** The rows of a prepared statement; none once the book is closed. */
  private all<T>(stmt: StatementSync, ...params: SQLInputValue[]): T[] {
    return this.closed ? [] : (stmt.all(...params) as unknown as T[])
  }

  private one<T>(stmt: StatementSync, ...params: SQLInputValue[]): T | undefined {
    return this.closed ? undefined : (stmt.get(...params) as unknown as T | undefined)
  }

  get counts(): { products: number; ingredients: number } {
    const subjects = (side: 'in' | 'out'): number =>
      Number((this.db.prepare(`SELECT COUNT(DISTINCT sl.subject) AS n FROM slots sl JOIN recipes r ON r.id = sl.recipe WHERE sl.side = '${side}' AND ${this.listed}`).get() as { n: number }).n)
    this.cachedCounts ??= { products: subjects('out'), ingredients: subjects('in') }
    return this.cachedCounts
  }

  datasetInfo(): Record<string, string> {
    return { ...this.dataset }
  }

  isSourceCurrent(): boolean {
    return !this.closed && fileStamp(this.dbFile) === this.loadedStamp
  }

  handler(key: string): RecipeHandler | undefined {
    return this.handlerByKey.get(key)
  }

  private categoryOf(ref: number): number | undefined {
    return this.one<{ category: number }>(this.stmts.categoryOfRef, ref)?.category
  }

  handlerOfRecipe(ref: number): RecipeHandler | undefined {
    return this.recipeCache.get(ref)?.handler ?? this.handlerByCategoryId.get(this.categoryOf(ref) ?? -1)
  }

  performedBy(id: string, meta: number): { handler: RecipeHandler; refs: number[] }[] {
    return this.pagesWith(id, meta)
      .map((handler) => ({
        handler,
        refs: (this.categoryIdByHandlerKey.get(handler.key) ?? []).flatMap((cat) => this.all<{ id: number }>(this.stmts.recipesByCategory, cat).map((r) => r.id)),
      }))
      .filter((page) => page.refs.length > 0)
  }

  /** An item's subjects, those of its NBT stacks, of "any meta" and of its ore names, and every choice with one of them. */
  private itemSubjects(id: string, meta: number, ores: readonly string[] = []): number[] {
    const { itemSubject, oreSubject, stacksOfItem, choicesOfMember } = this.indices
    const exact = itemSubject.get(`${id}/${meta}`)
    const own = [exact, ...(exact !== undefined ? (stacksOfItem.get(exact) ?? []) : []), itemSubject.get(`${id}/${ANY_META}`), ...ores.map((ore) => oreSubject.get(ore))].filter((s) => s !== undefined)
    return [...new Set([...own, ...own.flatMap((subject) => choicesOfMember.get(subject) ?? [])])]
  }

  private fluidSubjects(fluid: string): number[] {
    const id = this.indices.fluidSubject.get(fluid)
    return id === undefined ? [] : [id, ...(this.indices.choicesOfMember.get(id) ?? [])]
  }

  /** Recipes with one of these subjects on a side. `vending`: a vending machine's trades list what they give as "other". */
  private recipesWith(subjects: readonly number[], side: 'in' | 'out', vending: readonly number[] = []): number[] {
    if (this.closed || subjects.length === 0) return []
    const placed = vending.length > 0 ? `(sl.side = '${side}' OR (sl.side = 'other' AND r.category IN (${vending.join(',')})))` : `sl.side = '${side}'`
    const sql = `SELECT DISTINCT sl.recipe FROM slots sl JOIN recipes r ON r.id = sl.recipe WHERE sl.subject IN (${subjects.map(() => '?').join(',')}) AND ${this.listed} AND ${placed} ORDER BY sl.recipe`
    return this.all<{ recipe: number }>(this.db.prepare(sql), ...subjects).map((r) => r.recipe)
  }

  makesOf(id: string, meta: number): readonly number[] {
    return this.recipesWith(this.itemSubjects(id, meta), 'out', this.vendingCategories)
  }

  usesOf(id: string, meta: number, ores: readonly string[] = []): number[] {
    return this.recipesWith(this.itemSubjects(id, meta, ores), 'in')
  }

  makesFluid(fluid: string): readonly number[] {
    return this.recipesWith(this.fluidSubjects(fluid), 'out')
  }

  usesFluid(fluid: string): readonly number[] {
    return this.recipesWith(this.fluidSubjects(fluid), 'in')
  }

  fluidName(fluid: string): string | undefined {
    return this.indices.fluidNames.get(fluid)
  }

  fluidEntries(): IterableIterator<[string, string]> {
    return this.indices.fluidNames.entries()
  }

  private rowOfKey(key: string): RecipeRow | undefined {
    return this.one<RecipeRow>(this.stmts.recipeByKey, key)
  }

  override refOfKey(key: string): number | undefined {
    const row = this.rowOfKey(key)
    return row && this.handlerByCategoryId.has(row.category) ? row.id : undefined
  }

  override gamePage(key: string): GamePage | undefined {
    const ref = this.rowOfKey(key)?.id
    if (ref === undefined) return undefined
    this.stmtGameCategory ??= hasTable(this.db, 'gt_recipe_categories') ? this.db.prepare('SELECT DISTINCT name FROM gt_recipe_categories WHERE recipe = ? ORDER BY name') : null
    this.stmtGameOutputs ??= (this.db.prepare('PRAGMA table_info(slots)').all() as { name: string }[]).some((column) => column.name === 'position')
      ? this.db.prepare("SELECT su.kind, sl.subject, sl.position FROM slots sl JOIN subjects su ON su.id = sl.subject WHERE sl.recipe = ? AND sl.side = 'out' ORDER BY sl.slot")
      : null
    const page: GamePage = {}
    if (this.stmtGameCategory) {
      const names = this.all<{ name: string }>(this.stmtGameCategory, ref)
      page.category = names.length === 1 ? names[0]!.name : null
    }
    if (this.stmtGameOutputs) {
      // The same walk as hydrateRow's, so that the places line up with the recipe's out and fout.
      page.out = []
      page.fout = []
      for (const row of this.all<{ kind: string; subject: number; position: number | null }>(this.stmtGameOutputs, ref)) {
        const kinds = row.kind === 'choice' ? this.all<ChoiceMember>(this.stmts.choiceMembers, row.subject).map((member) => member.kind) : [row.kind]
        if (kinds.some(isItemKind)) page.out.push(row.position)
        if (kinds.includes('fluid')) page.fout.push(row.position)
      }
    }
    return page
  }

  private listedRow(row: RecipeRow | undefined): Recipe | undefined {
    return row && this.handlerByCategoryId.has(row.category) ? this.hydrateRow(row) : undefined
  }

  override getByKey(key: string): Recipe | undefined {
    return this.listedRow(this.rowOfKey(key))
  }

  get(ref: number): Recipe | undefined {
    return this.recipeCache.get(ref) ?? this.listedRow(this.one<RecipeRow>(this.stmts.recipeById, ref))
  }

  override planningRecipe(ref: number): Recipe | undefined {
    const page = this.planningPages.get(this.categoryOf(ref) ?? -1)
    for (const slot of page ? this.all<SlotRow>(this.stmts.slotsByRecipe, ref) : []) {
      const natural = slot.side === 'in' ? page?.natural(parseJson(slot.nbt ?? slot.stack_nbt)) : undefined
      const row = natural === undefined ? undefined : this.one<RecipeRow>(this.stmts.recipeByNatural, page!.category, natural)
      if (row) return this.planningRow(row)
    }
    return this.get(ref)
  }

  override planningRecipeByKey(key: string): Recipe | undefined {
    const row = this.rowOfKey(key)
    return row && this.planningHandlers.has(row.category) ? this.planningRow(row) : this.listedRow(row)
  }

  /**
   * A vat recipe that needs no radiation has no SIEVERT, and neither has any recipe of a build that didn't export it.
   * Where the build has it, the absence is a requirement of 0.
   */
  private withRadiation(extra: Record<string, unknown>): Record<string, unknown> {
    if (typeof extra.GLASS !== 'number' || extra.SIEVERT !== undefined) return extra
    this.radiationRecorded ??= this.db.prepare(`SELECT 1 FROM recipes WHERE extra LIKE '%"SIEVERT":%' LIMIT 1`).get() !== undefined
    return this.radiationRecorded ? { ...extra, SIEVERT: 0 } : extra
  }

  /** A species' own name; a crop record has none, so it takes the name of the seed on its listed page. */
  private planningLabel(natural: string, extra: Record<string, unknown> | undefined): { label?: string } {
    if (typeof extra?.name === 'string' && extra.name) return { label: extra.name }
    if (!this.planningLabels) {
      this.planningLabels = new Map()
      const stacks = this.db.prepare("SELECT DISTINCT st.nbt, n.name FROM recipes r JOIN slots sl ON sl.recipe = r.id AND sl.side = 'in' JOIN stacks st ON st.subject = sl.subject JOIN names n ON n.subject = st.subject AND n.lang = 'en_US' WHERE r.category = ? ORDER BY st.subject")
      for (const [category, page] of this.planningPages) {
        for (const stack of stacks.all(category) as { nbt: string | null; name: string }[]) {
          const key = page.natural(parseJson(stack.nbt))
          if (key !== undefined && !this.planningLabels.has(key)) this.planningLabels.set(key, stack.name)
        }
      }
    }
    const label = this.planningLabels.get(natural)
    return label ? { label } : {}
  }

  private planningRow(row: RecipeRow): Recipe | undefined {
    return this.planningCache.get(row.id) ?? this.hydrateRow(row)
  }

  override rawSnapshot(ref: number): Record<string, unknown> | undefined {
    if (!this.snapshotCache.has(ref)) {
      const row = this.one<RecipeRow>(this.stmts.recipeById, ref)
      if (row) this.hydrateRow(row)
    }
    return this.snapshotCache.get(ref)
  }

  private hydrateRow(row: RecipeRow): Recipe | undefined {
    const planning = this.planningHandlers.get(row.category)
    const handler = planning ?? this.handlerByCategoryId.get(row.category)
    if (!handler) return undefined
    const slotRows = this.all<SlotRow>(this.stmts.slotsByRecipe, row.id)
    const otherIsOut = handler.key === VENDING_HANDLER && !slotRows.some((s) => s.side === 'out')
    // A shaped recipe numbers its slots row by row over its own width; g is the cell of the 3-wide grid. A recipe
    // without a width is shapeless at the crafting table (no cell: any free one does), and on a page that draws its
    // own grid the slot is the cell already.
    const cell = (slot: number): { g?: number } => {
      if (!handler.grid) return {}
      if (row.width !== null && row.width > 0) return { g: Math.floor(slot / row.width) * 3 + (slot % row.width) }
      return handler.key === 'minecraft:crafting' ? {} : { g: slot }
    }
    const fluid = (f: string, mb: number) => ({ f, name: this.indices.fluidNames.get(f) ?? f, mb })
    const parsedExtra = parseJson(row.extra)
    const extra = isRecord(parsedExtra) ? parsedExtra : undefined

    const inputs: RecipeSlot[] = []
    const outputs: RecipeStack[] = []
    const fin: RecipeFluid[] = []
    const fout: RecipeFluid[] = []
    const other: RecipeStack[] = []
    const rawSlots: Record<string, unknown>[] = []

    for (const s of slotRows) {
      const { side, slot, kind, key, amount, consumed } = s
      const nbt = parseJson(s.nbt ?? s.stack_nbt)
      rawSlots.push({
        side,
        slot,
        kind,
        key,
        amount,
        consumed,
        chance: s.chance,
        ...(s.nbt !== null ? { nbt: parseJson(s.nbt) } : {}),
        ...(s.stack_nbt !== null ? { stackNbt: parseJson(s.stack_nbt) } : {}),
      })
      const chance = s.chance !== null && s.chance >= 0 && s.chance < 10000 ? s.chance / 10000 : undefined
      const odds = chance !== undefined ? { chance } : {}
      const isIn = side === 'in'
      const n = isIn && consumed === 0 ? 0 : amount
      if (!isIn && side !== 'out' && !(otherIsOut && side === 'other')) {
        if (planning && isItemKind(kind)) other.push({ ...splitItemKey(key), n, ...odds })
        continue
      }
      const fluids = isIn ? fin : fout
      if (kind === 'fluid') fluids.push({ ...fluid(key, amount), ...odds })
      else if (kind === 'ore' && isIn) {
        const any = this.all<{ registry: string; meta: number }>(this.stmts.oreMembers, s.subject).map((m): [string, number] => [m.registry, m.meta])
        inputs.push({ kind: 'ore', ore: key, n, ...cell(slot), any, more: 0 })
      } else if (kind === 'choice') {
        const members = this.all<ChoiceMember>(this.stmts.choiceMembers, s.subject)
        const alt = members.filter((m) => m.kind === 'fluid').map((m) => fluid(m.key, m.amount ?? amount))
        if (alt[0]) fluids.push({ ...alt[0], ...odds, ...(alt.length > 1 ? { alt } : {}) })
        const any = members.filter((m) => isItemKind(m.kind)).map((m) => splitItemKey(m.key)).map((m): [string, number] => [m.id, m.meta])
        const chosen = choiceStack(any, amount, chance)
        if (!chosen) continue
        if (isIn) inputs.push({ kind: 'any', n, ...cell(slot), any: uniquePairs(any), more: 0 })
        else {
          const sameAsInput = members.length > 1 && slotRows.some((i) => i.side === 'in' && i.subject === s.subject)
          outputs.push({ ...chosen, ...(sameAsInput ? { sameAsInput } : {}) })
        }
      } else if (isItemKind(kind)) {
        const stack = { ...splitItemKey(key), n, ...(nbt !== undefined ? { nbt } : {}) }
        if (isIn) inputs.push({ kind: 'item', ...stack, ...cell(slot) })
        else outputs.push({ ...stack, ...odds })
      }
    }

    const recipe: Recipe = {
      ref: row.id,
      key: row.key,
      handler,
      in: inputs,
      out: outputs,
      fin,
      fout,
      ...(row.eut !== null && handler.gregtech ? { eut: row.eut } : {}),
      ...(row.ticks !== null && (handler.gregtech || planning) ? { ticks: row.ticks } : {}),
      ...(row.special ? { special: row.special } : {}),
      ...(row.width !== null ? { width: row.width } : {}),
      ...(row.height !== null ? { height: row.height } : {}),
      ...(row.display_only === 1 ? { fake: true as const } : {}),
      ...(row.hidden === 1 ? { hidden: true as const } : {}),
      ...(extra ? { extra: this.withRadiation(extra) } : {}),
      ...(planning && row.natural ? { natural: row.natural, ...this.planningLabel(row.natural, extra) } : {}),
      ...(other.length > 0 ? { other } : {}),
    }
    const { key, eut, ticks, special, width, height, display_only, hidden } = row
    ;(planning ? this.planningCache : this.recipeCache).set(row.id, recipe)
    this.snapshotCache.set(row.id, {
      key,
      h: handler.key,
      eut,
      ticks,
      special,
      width,
      height,
      display_only,
      hidden,
      extra: extra ?? null,
      slots: rawSlots,
      out: outputs.map((o) => ({ ...(o.alt ? { any: o.alt } : { id: o.id, meta: o.meta }), n: o.n, ...(o.chance !== undefined ? { chance: o.chance } : {}), ...(o.stackKey ? { stackKey: o.stackKey } : {}) })),
    })
    return recipe
  }

  close(): void {
    this.closed = true
    for (const cache of [this.recipeCache, this.planningCache, this.snapshotCache]) cache.clear()
  }
}

interface ChoiceMember {
  kind: string
  key: string
  amount: number | null
}

const isItemKind = (kind: string): boolean => kind === 'item' || kind === 'stack'

function prepareRecipeStatements(db: DatabaseSync) {
  const recipe = (where: string) => db.prepare(`SELECT id, key, category, natural, eut, ticks, special, width, height, display_only, hidden, extra FROM recipes WHERE ${where}`)
  return {
    recipeById: recipe('id = ?'),
    recipeByKey: recipe('key = ?'),
    recipeByNatural: recipe('category = ? AND natural = ?'),
    categoryOfRef: db.prepare('SELECT category FROM recipes WHERE id = ?'),
    slotsByRecipe: db.prepare(
      'SELECT sl.side, sl.slot, su.kind, su.key, sl.subject, sl.amount, sl.consumed, sl.chance, sl.nbt, st.nbt AS stack_nbt FROM slots sl JOIN subjects su ON su.id = sl.subject LEFT JOIN stacks st ON st.subject = sl.subject WHERE sl.recipe = ? ORDER BY sl.side, sl.slot',
    ),
    choiceMembers: db.prepare('SELECT ms.kind, ms.key, cm.amount FROM choice_members cm JOIN subjects ms ON ms.id = cm.member WHERE cm.choice = ? ORDER BY cm.ordinal'),
    oreMembers: db.prepare('SELECT om.registry, om.meta FROM ore_members om WHERE om.ore = ? ORDER BY om.registry, om.meta'),
    recipesByCategory: db.prepare('SELECT id FROM recipes WHERE category = ? AND hidden = 0 ORDER BY id'),
  }
}

// ── images.sqlite: block texture atlas & item icons ──

interface ImageRow {
  key: string
  image: string
}

/** Draws the images with these hashes onto one sheet, in order; a missing one leaves its cell empty. */
function composeSheet(imagesDb: DatabaseSync, hashes: readonly string[], cell: number, columns: number, rows: number): Buffer {
  const stmt = imagesDb.prepare('SELECT png FROM images WHERE sha256 = ?')
  const read = new Map<string, Buffer | null>()
  for (const sha of new Set(hashes)) {
    const png = (stmt.get(sha) as { png: Uint8Array | null } | undefined)?.png
    read.set(sha, png ? Buffer.from(png.buffer, png.byteOffset, png.byteLength) : null)
  }
  return composeAtlasPng(hashes.map((sha) => read.get(sha) ?? null), cell, columns, rows)
}

/** What tells one set of images from another: the panel puts it in the addresses of the sheets. */
function imagesVersion(imagesDb: DatabaseSync, count: number): string {
  const meta = readDatasetMeta(imagesDb)
  return meta.content_hash ?? meta.build_key ?? String(count)
}

function loadSqliteTextures(dataDb: DatabaseSync, imagesDb: DatabaseSync): TextureAtlas | undefined {
  const wanted = new Set(rowsOf<{ texture: string; texture_top: string | null }>(dataDb, ['blocks'], 'SELECT texture, texture_top FROM blocks').flatMap((r) => [r.texture, r.texture_top]).filter((name) => name))
  // Include textures referenced by blocks plus vanilla minecraft:* textures used by render/looks.ts BUILTIN.
  const selected = rowsOf<ImageRow>(imagesDb, ['block_textures', 'images'], 'SELECT texture AS key, image FROM block_textures ORDER BY texture').filter(
    (r) => wanted.size === 0 || wanted.has(r.key) || r.key.startsWith('minecraft:'),
  )
  if (selected.length === 0) return undefined

  const tiles = new Map<string, number>()
  selected.forEach((r, i) => {
    tiles.set(r.key, i)
    const bare = r.key.replace(/^minecraft:/, '')
    if (!tiles.has(bare)) tiles.set(bare, i)
  })
  const columns = Math.ceil(Math.sqrt(selected.length))
  const rows = Math.ceil(selected.length / columns)
  let cachedPng: Buffer | undefined
  return {
    tile: BLOCK_TILE_SIZE,
    columns,
    rows,
    tiles,
    version: imagesVersion(imagesDb, selected.length),
    readPng(): Buffer {
      cachedPng ??= composeSheet(imagesDb, selected.map((r) => r.image), BLOCK_TILE_SIZE, columns, rows)
      return cachedPng
    },
  }
}

function createSqliteIcons(dir: string, imagesDb: DatabaseSync, ownsDb: boolean): ItemIcons | undefined {
  const icons = (kinds: string) => rowsOf<ImageRow>(imagesDb, ['icons', 'images'], `SELECT key, image FROM icons WHERE kind IN (${kinds}) ORDER BY kind, key`)
  // NBT-only items (e.g. TConstruct tools, amazingtrophies) have no `kind = 'item'` icon; keep one representative stack icon as fallback.
  const itemRows = icons("'item', 'stack'")
  if (itemRows.length === 0) return undefined
  const byKey = new Map<string, number>()
  const first = new Map<string, number>()
  const hashes: string[] = []
  for (const r of itemRows) {
    const { id, meta } = splitItemKey(r.key)
    if (byKey.has(`${id}/${meta}`)) continue
    byKey.set(`${id}/${meta}`, hashes.length)
    if (!first.has(id)) first.set(id, hashes.length)
    hashes.push(r.image)
  }
  const fluids = new Map<string, number>()
  for (const r of icons("'fluid'")) {
    fluids.set(r.key, hashes.length)
    hashes.push(r.image)
  }

  const perSheet = ICON_SHEET_COLUMNS * ICON_SHEET_ROWS
  const sheetCount = Math.ceil(hashes.length / perSheet)
  const sheetCache = new RecentMap<number, Buffer>(ICON_SHEET_CACHE_SIZE)
  const dbFile = path.join(dir, 'images.sqlite')
  let closed = false
  return {
    cell: ICON_SHEET_CELL,
    columns: ICON_SHEET_COLUMNS,
    rows: ICON_SHEET_ROWS,
    sheets: sheetCount,
    count: hashes.length,
    version: `${imagesVersion(imagesDb, hashes.length)}-s1`,
    loadedMtimeMs: fs.statSync(dbFile, { throwIfNoEntry: false })?.mtimeMs,
    sourceFile: dbFile,
    indexOf: (id: string, meta = 0) => byKey.get(`${id}/${meta}`) ?? byKey.get(`${id}/0`) ?? byKey.get(`${id}/${ANY_META}`) ?? first.get(id),
    indexOfFluid: (fluid: string) => fluids.get(fluid),
    readSheet(n: number): Buffer | undefined {
      if (closed || !Number.isInteger(n) || n < 0 || n >= sheetCount) return undefined
      const cached = sheetCache.get(n)
      if (cached) return cached
      const png = composeSheet(imagesDb, hashes.slice(n * perSheet, (n + 1) * perSheet), ICON_SHEET_CELL, ICON_SHEET_COLUMNS, ICON_SHEET_ROWS)
      sheetCache.set(n, png)
      return png
    },
    close(): void {
      closed = true
      sheetCache.clear()
      if (ownsDb) closeQuietly(imagesDb)
    },
  }
}

const iconsLoaded = (icons: ItemIcons): string => `Item icons (SQLite): ${counted(icons.count, 'icon')} (${icons.cell} px, ${counted(icons.sheets, 'virtual sheet')}).`

/** Opens images.sqlite by itself for its item icons (loadItemIcons). */
export function loadSqliteIconsFromDir(dir: string, log: (message: string) => void = () => {}): ItemIcons | undefined {
  const file = path.join(dir, 'images.sqlite')
  let db: DatabaseSync
  try {
    db = openAlmanacDb(file)
  } catch (e) {
    log(`Cannot open images.sqlite (${errorText(e)}); the panel's inventory draws items another way (block textures, or a colored square with a letter).`)
    return undefined
  }
  const icons = createSqliteIcons(dir, db, true)
  if (!icons) closeQuietly(db)
  log(icons ? iconsLoaded(icons) : 'images.sqlite has no item icons; the panel\'s inventory draws items another way (block textures, or a colored square with a letter).')
  return icons
}

/** Reads the packdata from data.sqlite, and from images.sqlite when it is there. Never throws. */
export function loadPackDataSqlite(dir: string, log: (message: string) => void = () => {}): PackData {
  const dataFile = path.join(dir, 'data.sqlite')
  const data: PackData = { dir }
  const started = performance.now()
  let dataDb: DatabaseSync
  let imagesDb: DatabaseSync | undefined
  try {
    dataDb = openAlmanacDb(dataFile)
  } catch (e) {
    log(`Cannot open ${dataFile} (${errorText(e)}); starting without packdata.`)
    return data
  }

  const stamp = fileStamp(dataFile)
  const dataset = readDatasetMeta(dataDb)
  data.datasetInfo = dataset
  log(`SQLite packdata: release ${dataset.release ?? 'unknown'}, build ${dataset.build_key ? dataset.build_key.slice(0, 12) : 'unknown'}, languages ${dataset.languages ?? '["en_US"]'}.`)

  const incomplete = rowsOf<{ side: string; collector: string; status: string }>(dataDb, ['collectors'], "SELECT side, collector, status FROM collectors WHERE status <> 'complete' ORDER BY side, collector")
  if (incomplete.length > 0) {
    log(`Collector completeness: ${incomplete.map((c) => `${c.side}/${c.collector}=${c.status}`).join(', ')}.`)
  }
  const truncated = rowsOf<{ native: string }>(dataDb, ['categories'], 'SELECT native FROM categories WHERE truncated = 1 ORDER BY native')
  if (truncated.length > 0) {
    log(`Truncated recipe categories (${truncated.length}): ${truncated.slice(0, 10).map((t) => t.native).join(', ')}${truncated.length > 10 ? ', …' : ''}.`)
  }

  const names = loadNamesMap(dataDb)
  const indices = buildIndices(dataDb, names)
  const search = createSearchHelper(dataDb)

  /** Reads one part of the data and says in the log what came of it; a part that cannot be read is left out. */
  const part = (what: string, load: () => string | undefined): void => {
    try {
      const said = load()
      if (said !== undefined) log(said)
    } catch (e) {
      log(`Cannot read ${what} from data.sqlite (${errorText(e)}); going on without them.`)
    }
  }
  part('items', () => {
    const items = loadSqliteItems(dataDb, names, indices)
    if (!items) return undefined
    if (search) items.setSearchKeys((q, limit) => search.itemKeysMatching(q, limit))
    data.items = items
    return `Item table: ${counted(items.size, 'item')}.`
  })
  part('blocks', () => {
    const blocks = loadSqliteBlocks(dataDb, names)
    if (!blocks) return `No block colors in data.sqlite; pixel art uses the ${BUILTIN_BLOCK_COLORS.length} built-in blocks.`
    data.blocks = blocks
    return `Block color table: ${counted(blocks.length, 'block')}.`
  })
  part('recipes', () => {
    if (!['recipes', 'categories', 'slots'].every((table) => hasTable(dataDb, table))) return undefined
    const book = new SqliteRecipeBook(dataDb, dataFile, stamp, dataset, names, indices)
    if (book.size === 0) return 'No recipes in data.sqlite.'
    data.recipes = book
    return `Recipe book: ${counted(book.size, 'recipe')}, ${counted(book.handlers.length, 'recipe page')}${book.fake > 0 ? ` (${book.fake} NEI display)` : ''} (indexed in ${Math.round(performance.now() - started)} ms).`
  })
  part('fluids', () => {
    data.fluids = loadSqliteFluids(dataDb, names, data.items)
    return data.fluids && `Fluids: ${counted(data.fluids.size, 'fluid')}.`
  })
  part('structures', () => {
    const loaded = loadSqliteStructures(dataDb, names, data.items)
    data.structures = loaded?.book
    return loaded && `Multiblock structures: ${counted(loaded.book.machines.length, 'machine')}, ${counted(loaded.rows, 'tier structure')}.`
  })
  part('chisel groups', () => {
    data.carving = loadSqliteCarving(dataDb, names)
    return data.carving && `Chisel groups: ${counted(data.carving.groups.length, 'group')}, ${counted(data.carving.variants, 'block')}.`
  })
  part('quests', () => {
    data.quests = loadSqliteQuests(dataDb)
    return data.quests && `Quest book: ${counted(data.quests.size, 'quest')}, ${counted(data.quests.lines.length, 'chapter')}.`
  })
  part('guide pages', () => {
    const guide = loadSqliteGuide(dataDb)
    guide?.bind({ items: data.items, fluids: data.fluids, quests: data.quests })
    data.guide = guide
    return guide && `In-game guide: ${counted(guide.books().length, 'book')}, ${counted(guide.size, 'page')}.`
  })
  part('tooltips', () => {
    const loaded = loadSqliteTooltips(dataDb, names, indices)
    data.tooltips = loaded?.table
    if (!loaded) return undefined
    const { shift, ctrl } = loaded.table.counts()
    return `Item tooltips: ${counted(loaded.table.size, 'item has them', 'items have them')} (${shift} shift, ${ctrl} ctrl; ${counted(loaded.rows, 'row')} in SQLite).`
  })

  const imagesFile = path.join(dir, 'images.sqlite')
  if (fs.existsSync(imagesFile)) {
    try {
      imagesDb = openAlmanacDb(imagesFile)
      const textures = loadSqliteTextures(dataDb, imagesDb)
      data.textures = textures
      if (textures) log(`Block textures (SQLite): ${counted(textures.tiles.size, 'tile mapping')} (${textures.tile} px each).`)
      const icons = createSqliteIcons(dir, imagesDb, false)
      data.icons = icons
      if (icons) log(iconsLoaded(icons))
    } catch (e) {
      log(`Cannot read images.sqlite (${errorText(e)}); continuing without SQLite icons/textures.`)
      closeQuietly(imagesDb)
      imagesDb = undefined
    }
  }

  let closed = false
  data.close = () => {
    if (closed) return
    closed = true
    data.recipes?.close()
    data.icons?.close?.()
    closeQuietly(imagesDb)
    closeQuietly(dataDb)
  }
  return data
}
