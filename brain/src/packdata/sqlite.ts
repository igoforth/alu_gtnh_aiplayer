// SQLite-backed PackData loader for gtnh-almanac's data.sqlite and images.sqlite (Node >=24 node:sqlite).
// Keeps the existing flat-file loaders untouched as fallback; loadPackData() auto-selects this when data.sqlite exists.
//
// Design notes:
// - Opens both DBs strictly read-only, validates PRAGMA application_id (1196707400 = "GTNH") and user_version.
// - Never loads the ~299k recipes or ~1.24M slots into JS heap: RecipeBook queries on demand with prepared statements
//   against the `slots_by_subject` index and a small LRU cache.
// - Optional M8 (recipe_overclocks, ore_veins, ...) and M9 (zh_CN names, search_cjk) tables/rows are tolerated.
// - Queries base tables directly (not DESIGN §5.5's slot_view) so slots.nbt and stacks.nbt are preserved.
// - Uses `recipes.id` as numeric `ref` (preserving existing tools/materials.ts where ref < 0 marks chisel steps) and
//   exposes stable `recipes.key` on Recipe, RecipeBook.getByKey/refOfKey, and planner LocalRecipeBinding.recipeKey.
// - Composes item icon sheets and block texture atlas PNGs on demand from images.sqlite using node:zlib (png.ts),
//   so the browser panel and vision renderer need no protocol or frontend changes.

import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { StatementSync } from 'node:sqlite'
import { errorText, isRecord } from '../util.ts'
import { BUILTIN_BLOCK_COLORS } from './blocks.ts'
import type { BlockColor } from './blocks.ts'
import { CarvingBook } from './carving.ts'
import type { CarvingGroup, CarvingVariant } from './carving.ts'
import { FluidTable } from './fluids.ts'
import { GuideBook } from './guide.ts'
import type { GuideItemRef, GuidePage } from './guide.ts'
import type { ItemIcons } from './icons.ts'
import { ItemTable } from './items.ts'
import type { PackItemInfo } from './items.ts'
import { composeAtlasPng } from './png.ts'
import { QuestBook } from './quests.ts'
import type { PackItem, PackQuest, PackQuestLine, PackQuestReward, PackQuestTask } from './quests.ts'
import { ANY_META, RecipeBook, VENDING_HANDLER, choiceStack, uniquePairs } from './recipes.ts'
import type { GamePage, Recipe, RecipeBookBackend, RecipeFluid, RecipeHandler, RecipeSlot, RecipeStack } from './recipes.ts'
import { StructureBook } from './structures.ts'
import type { Structure, StructurePart, StructureRow } from './structures.ts'
import type { TextureAtlas } from './textures.ts'
import { TooltipTable } from './tooltips.ts'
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

const EMPTY_NUMS: readonly number[] = []
const counted = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`

/** Split an almanac item/stack key (`<registry>@<meta>` or `<registry>@<meta>#<h16>`) into id and meta. */
export function splitItemKey(key: string): { id: string; meta: number; stackKey?: string } {
  const hashAt = key.indexOf('#')
  const base = hashAt >= 0 ? key.slice(0, hashAt) : key
  const at = base.lastIndexOf('@')
  if (at <= 0) return { id: base, meta: 0, ...(hashAt >= 0 ? { stackKey: key } : {}) }
  const metaText = base.slice(at + 1)
  const meta = /^\d+$/.test(metaText) ? Number(metaText) : 0
  return { id: base.slice(0, at), meta, ...(hashAt >= 0 ? { stackKey: key } : {}) }
}

function fileStamp(file: string): string | undefined {
  try {
    const s = fs.statSync(file)
    return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`
  } catch {
    return undefined
  }
}

function parseJson(text: string | null | undefined): unknown {
  if (typeof text !== 'string' || text.length === 0) return undefined
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

function colorTuple(rgb: number): [number, number, number] {
  return [(rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff]
}

export function hasTable(db: DatabaseSync, name: string): boolean {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type IN ('table','view') AND name = ?").get(name)
  return row !== undefined
}

/** Open a gtnh-almanac SQLite file read-only and validate its application_id and user_version. */
export function openAlmanacDb(file: string): DatabaseSync {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const appRow = db.prepare('PRAGMA application_id').get() as { application_id?: number } | undefined
    const appId = Number(appRow?.application_id ?? 0)
    if (appId !== ALMANAC_APP_ID) {
      throw new Error(`${path.basename(file)} has unexpected application_id ${appId} (expected ${ALMANAC_APP_ID})`)
    }
    const verRow = db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined
    const version = Number(verRow?.user_version ?? 0)
    if (!KNOWN_SCHEMA_VERSIONS.has(version)) {
      throw new Error(`${path.basename(file)} uses schema user_version ${version}; supported: ${[...KNOWN_SCHEMA_VERSIONS].join(', ')}`)
    }
    return db
  } catch (e) {
    try { db.close() } catch { /* ignore */ }
    throw e
  }
}

export function readDatasetMeta(db: DatabaseSync): Record<string, string> {
  if (!hasTable(db, 'dataset')) return {}
  const out: Record<string, string> = {}
  for (const row of db.prepare('SELECT key, value FROM dataset').all() as { key: string; value: string }[]) {
    out[row.key] = row.value
  }
  return out
}

interface CollectorRow {
  side: string
  collector: string
  status: string
  rows: number
  ms: number
  notes: string
}

function readCollectors(db: DatabaseSync): CollectorRow[] {
  if (!hasTable(db, 'collectors')) return []
  return db.prepare('SELECT side, collector, status, rows, ms, notes FROM collectors ORDER BY side, collector').all() as unknown as CollectorRow[]
}

/**
 * Load localized names for every subject: `en_US` is always primary, and when `zh_CN` exists (M9)
 * `name` uses `zh_CN` while `en` preserves `en_US` (matching PackData's bilingual contract).
 */
interface LocalizedName {
  name: string
  en?: string
}

function loadNamesMap(db: DatabaseSync): { names: Map<number, LocalizedName>; hasZh: boolean } {
  const names = new Map<number, LocalizedName>()
  let hasZh = false
  if (!hasTable(db, 'names')) return { names, hasZh }
  const rows = db.prepare("SELECT subject, lang, name FROM names WHERE lang IN ('en_US', 'zh_CN')").all() as { subject: number; lang: string; name: string }[]
  for (const row of rows) {
    const existing = names.get(row.subject)
    if (row.lang === 'zh_CN') {
      hasZh = true
      if (existing) {
        const en = existing.en ?? existing.name
        names.set(row.subject, en !== row.name ? { name: row.name, en } : { name: row.name })
      } else {
        names.set(row.subject, { name: row.name })
      }
    } else if (existing) {
      // en_US arrived after zh_CN
      if (existing.name !== row.name) existing.en = row.name
    } else {
      names.set(row.subject, { name: row.name })
    }
  }
  return { names, hasZh }
}

/** Build the same `name` / `en` pair for rows keyed by text (quest_text, quest_line_text). */
function pickLangPair(enText: string | undefined, zhText: string | undefined): { text: string; en?: string } {
  if (zhText !== undefined && zhText.length > 0) {
    return enText !== undefined && enText.length > 0 && enText !== zhText ? { text: zhText, en: enText } : { text: zhText }
  }
  return { text: enText ?? '' }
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

function pushMulti<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key)
  if (list) list.push(value)
  else map.set(key, [value])
}

function buildIndices(db: DatabaseSync, names: Map<number, LocalizedName>): SubjectIndices {
  const itemSubject = new Map<string, number>()
  const fluidSubject = new Map<string, number>()
  const oreSubject = new Map<string, number>()
  const stacksOfItem = new Map<number, number[]>()
  const choicesOfMember = new Map<number, number[]>()
  const oresOfItem = new Map<string, string[]>()
  const fluidNames = new Map<string, string>()

  if (hasTable(db, 'items')) {
    for (const r of db.prepare('SELECT subject, registry, meta FROM items').all() as { subject: number; registry: string; meta: number }[]) {
      itemSubject.set(`${r.registry}/${r.meta}`, r.subject)
    }
  }
  if (hasTable(db, 'subjects')) {
    // "Any meta of this item" is a subject of its own, with no row in items
    for (const r of db.prepare("SELECT id, key FROM subjects WHERE kind = 'item' AND key LIKE ?").all(`%@${ANY_META}`) as { id: number; key: string }[]) {
      const { id, meta } = splitItemKey(r.key)
      itemSubject.set(`${id}/${meta}`, r.id)
    }
    for (const r of db.prepare("SELECT id, key FROM subjects WHERE kind = 'fluid'").all() as { id: number; key: string }[]) {
      fluidSubject.set(r.key, r.id)
      const n = names.get(r.id)
      fluidNames.set(r.key, n?.name ?? r.key)
    }
    for (const r of db.prepare("SELECT id, key FROM subjects WHERE kind = 'ore'").all() as { id: number; key: string }[]) {
      oreSubject.set(r.key, r.id)
    }
  }
  if (hasTable(db, 'stacks')) {
    for (const r of db.prepare('SELECT st.item, st.subject FROM stacks st JOIN subjects s ON s.id = st.subject ORDER BY s.key').all() as { item: number; subject: number }[]) {
      pushMulti(stacksOfItem, r.item, r.subject)
    }
  }
  if (hasTable(db, 'choice_members')) {
    for (const r of db.prepare('SELECT member, choice FROM choice_members').all() as { member: number; choice: number }[]) {
      pushMulti(choicesOfMember, r.member, r.choice)
    }
  }
  if (hasTable(db, 'ore_members')) {
    const rows = db.prepare('SELECT s.key AS ore, om.registry, om.meta FROM ore_members om JOIN subjects s ON s.id = om.ore ORDER BY s.key').all() as { ore: string; registry: string; meta: number }[]
    for (const r of rows) {
      pushMulti(oresOfItem, `${r.registry}/${r.meta}`, r.ore)
    }
  }
  return { itemSubject, fluidSubject, oreSubject, stacksOfItem, choicesOfMember, oresOfItem, fluidNames }
}

/** Optional FTS5 lookup returning matching subject keys for queries >= 3 chars (or CJK via search_cjk). */
export interface SqliteSearchHelper {
  itemKeysMatching(query: string, limit: number): string[] | undefined
}

function buildCjkGrams(text: string): string[] {
  const grams: string[] = []
  for (const run of text.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? []) {
    if (run.length === 1) grams.push(run)
    else {
      for (let i = 0; i < run.length - 1; i++) grams.push(run.slice(i, i + 2))
    }
  }
  return grams
}

function createSearchHelper(db: DatabaseSync): SqliteSearchHelper | undefined {
  const hasFts = hasTable(db, 'search')
  const hasCjk = hasTable(db, 'search_cjk')
  if (!hasFts && !hasCjk) return undefined
  const stmtFts = hasFts ? db.prepare("SELECT DISTINCT key FROM search WHERE kind IN ('item', 'stack') AND search MATCH ? LIMIT ?") : undefined
  const stmtCjk = hasCjk ? db.prepare("SELECT DISTINCT key FROM search_cjk WHERE kind IN ('item', 'stack') AND search_cjk MATCH ? LIMIT ?") : undefined
  return {
    itemKeysMatching(query: string, limit: number): string[] | undefined {
      const trimmed = query.trim()
      if (!trimmed) return undefined
      const hasNonAscii = /[^\x00-\x7f]/.test(trimmed)
      if (hasNonAscii && stmtCjk) {
        const grams = buildCjkGrams(trimmed)
        if (grams.length > 0) {
          try {
            const rows = stmtCjk.all(grams.map((g) => `"${g.replaceAll('"', '""')}"`).join(' AND '), limit) as { key: string }[]
            return rows.map((r) => r.key)
          } catch {
            return undefined
          }
        }
      }
      if (!stmtFts || trimmed.length < 3 || hasNonAscii) return undefined
      try {
        const safe = `"${trimmed.replaceAll('"', '""')}"`
        const rows = stmtFts.all(safe, limit) as { key: string }[]
        return rows.map((r) => r.key)
      } catch {
        return undefined
      }
    },
  }
}

// ── Domain loaders ──

/**
 * The subject whose name and tooltip stand for an item: the item itself, or for one that only has names with NBT
 * (tool parts, assembled tools) its first named stack. Undefined when nothing names it.
 */
function formOfItem(subject: number, names: Map<number, LocalizedName>, indices: SubjectIndices): number | undefined {
  if (names.has(subject)) return subject
  return indices.stacksOfItem.get(subject)?.find((stack) => names.has(stack))
}

function loadSqliteItems(db: DatabaseSync, names: Map<number, LocalizedName>, indices: SubjectIndices): ItemTable | undefined {
  if (!hasTable(db, 'items')) return undefined
  // Order NEI-listed items first by nei_index, then non-NEI items by subject id.
  const rows = db.prepare('SELECT subject, registry, meta, in_nei, nei_index FROM items ORDER BY CASE WHEN in_nei = 1 THEN 0 ELSE 1 END, COALESCE(nei_index, 0), subject').all() as {
    subject: number
    registry: string
    meta: number
    in_nei: number
    nei_index: number | null
  }[]
  if (rows.length === 0) return undefined
  const items: PackItemInfo[] = []
  for (const r of rows) {
    const form = formOfItem(r.subject, names, indices)
    const localized = form === undefined ? undefined : names.get(form)
    const fallbackName = r.meta === 0 ? r.registry : `${r.registry}@${r.meta}`
    const name = localized?.name ?? fallbackName
    const key = `${r.registry}/${r.meta}`
    const exactOres = indices.oresOfItem.get(key)
    const wildOres = r.meta === ANY_META ? undefined : indices.oresOfItem.get(`${r.registry}/${ANY_META}`)
    const ores = exactOres && wildOres ? [...new Set([...exactOres, ...wildOres])] : (exactOres ?? wildOres)
    const variants = (indices.stacksOfItem.get(r.subject) ?? []).filter((stack) => {
      const other = names.get(stack)?.name
      return stack !== form && other !== undefined && other !== name
    }).length
    const info: PackItemInfo = {
      id: r.registry,
      meta: r.meta,
      name,
      ...(localized?.en ? { en: localized.en } : {}),
      ...(ores && ores.length > 0 ? { ores } : {}),
      ...(variants > 0 ? { variants } : {}),
    }
    items.push(info)
  }
  return new ItemTable(items)
}

function loadSqliteFluids(db: DatabaseSync, names: Map<number, LocalizedName>, items: ItemTable | undefined): FluidTable | undefined {
  if (!hasTable(db, 'fluids')) return undefined
  const rows = db.prepare('SELECT f.subject, s.key FROM fluids f JOIN subjects s ON s.id = f.subject ORDER BY s.key').all() as { subject: number; key: string }[]
  if (rows.length === 0) return undefined
  const entries: [string, string][] = rows.map((r) => [r.key, names.get(r.subject)?.name ?? r.key])
  const table = new FluidTable(entries, items)
  // Attach English name from names table when zh_CN is primary.
  for (const r of rows) {
    const n = names.get(r.subject)
    if (n?.en) {
      const info = table.get(r.key)
      if (info && info.en === undefined) info.en = n.en
    }
  }
  return table
}

function loadSqliteBlocks(db: DatabaseSync, names: Map<number, LocalizedName>): BlockColor[] | undefined {
  if (!hasTable(db, 'blocks')) return undefined
  const rows = db.prepare(
    'SELECT b.subject, i.registry, i.meta, b.color, b.color_top, b.texture, b.texture_top FROM blocks b JOIN items i ON i.subject = b.subject WHERE i.meta >= 0 AND i.meta <= 15 ORDER BY i.registry, i.meta',
  ).all() as {
    subject: number
    registry: string
    meta: number
    color: number
    color_top: number | null
    texture: string
    texture_top: string | null
  }[]
  if (rows.length === 0) return undefined
  return rows.map((r): BlockColor => {
    const localized = names.get(r.subject)
    const block: BlockColor = {
      id: r.registry,
      meta: r.meta,
      color: colorTuple(r.color),
      ...(localized ? { name: localized.name, ...(localized.en ? { en: localized.en } : {}) } : {}),
      ...(r.color_top !== null ? { top: colorTuple(r.color_top) } : {}),
      ...(r.texture ? { tex: r.texture } : {}),
      ...(r.texture_top ? { texTop: r.texture_top } : {}),
    }
    return block
  })
}

function loadSqliteStructures(db: DatabaseSync, names: Map<number, LocalizedName>): { book: StructureBook; rows: number } | undefined {
  if (!hasTable(db, 'structures')) return undefined
  const rows = db.prepare(
    'SELECT st.controller, i.registry, i.meta, st.tiers, st.max_tier, st.size, st.origin, st.palette, st.runs FROM structures st JOIN items i ON i.subject = st.controller ORDER BY i.registry, i.meta',
  ).all() as {
    controller: number
    registry: string
    meta: number
    tiers: string
    max_tier: number
    size: string
    origin: string
    palette: string
    runs: string
  }[]
  if (rows.length === 0) return undefined

  // Attach controller tooltips (plain -> info, shift -> structureInfo) when tooltips table is present.
  const tooltipsByCtrl = new Map<number, { info: string[]; structureInfo: string[] }>()
  if (hasTable(db, 'tooltips')) {
    const tipRows = db.prepare(
      "SELECT t.subject, t.lang, t.mode, t.lines FROM tooltips t WHERE t.subject IN (SELECT DISTINCT controller FROM structures) AND t.mode IN ('plain', 'shift') AND t.lang IN ('en_US', 'zh_CN')",
    ).all() as { subject: number; lang: string; mode: string; lines: string }[]
    const best = new Map<string, { lang: string; lines: string[] }>()
    for (const tr of tipRows) {
      const k = `${tr.subject}:${tr.mode}`
      const prev = best.get(k)
      if (!prev || (tr.lang === 'zh_CN' && prev.lang !== 'zh_CN')) {
        const parsed = parseJson(tr.lines)
        if (Array.isArray(parsed)) best.set(k, { lang: tr.lang, lines: parsed.filter((x): x is string => typeof x === 'string') })
      }
    }
    for (const [k, v] of best) {
      const sep = k.lastIndexOf(':')
      const subject = Number(k.slice(0, sep))
      const mode = k.slice(sep + 1)
      let entry = tooltipsByCtrl.get(subject)
      if (!entry) { entry = { info: [], structureInfo: [] }; tooltipsByCtrl.set(subject, entry) }
      if (mode === 'plain') entry.info = v.lines
      else if (mode === 'shift') entry.structureInfo = v.lines
    }
  }

  const byKey = new Map<string, Structure>()
  let count = 0
  for (const r of rows) {
    const tiers = parseJson(r.tiers)
    const size = parseJson(r.size)
    const origin = parseJson(r.origin)
    const rawPalette = parseJson(r.palette)
    const rawRuns = parseJson(r.runs)
    if (!Array.isArray(tiers) || !Array.isArray(size) || size.length !== 3 || !Array.isArray(origin) || origin.length !== 3 || !Array.isArray(rawPalette) || !Array.isArray(rawRuns)) {
      continue
    }
    const palette: StructurePart[] = rawPalette.map((p): StructurePart => {
      if (isRecord(p)) {
        const ref = typeof p.item === 'string' && p.item.length > 0 ? p.item : (typeof p.block === 'string' ? p.block : 'minecraft:air@0')
        const parsed = splitItemKey(ref)
        return { id: parsed.id, meta: parsed.meta }
      }
      return { id: 'minecraft:air', meta: 0 }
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
      const tips = tooltipsByCtrl.get(r.controller)
      machine = {
        id: r.registry,
        meta: r.meta,
        name: names.get(r.controller)?.name ?? key,
        maxTier: r.max_tier,
        rows: [],
        info: tips?.info ?? [],
        structureInfo: tips?.structureInfo ?? [],
      }
      byKey.set(key, machine)
    }
    const tierNums = tiers.filter((t): t is number => typeof t === 'number')
    machine.maxTier = Math.max(machine.maxTier, r.max_tier, ...tierNums)
    const row: StructureRow = {
      tiers: tierNums,
      size: [Number(size[0]), Number(size[1]), Number(size[2])],
      controller: [Number(origin[0]), Number(origin[1]), Number(origin[2])],
      blocks,
      palette,
      runs,
    }
    machine.rows.push(row)
    count++
  }
  if (count === 0) return undefined
  for (const m of byKey.values()) m.rows.sort((a, b) => (a.tiers[0] ?? 0) - (b.tiers[0] ?? 0))
  return { book: StructureBook.fromMachines([...byKey.values()]), rows: count }
}

function loadSqliteCarving(db: DatabaseSync, names: Map<number, LocalizedName>): CarvingBook | undefined {
  if (!hasTable(db, 'carving_groups') || !hasTable(db, 'carving_members')) return undefined
  const groups = db.prepare('SELECT grp, ore FROM carving_groups ORDER BY grp').all() as { grp: string; ore: string | null }[]
  if (groups.length === 0) return undefined
  const membersByGrp = new Map<string, CarvingVariant[]>()
  const memberRows = db.prepare(
    'SELECT cm.grp, cm.subject, s.key FROM carving_members cm JOIN subjects s ON s.id = cm.subject ORDER BY cm.grp, s.key',
  ).all() as { grp: string; subject: number; key: string }[]
  for (const r of memberRows) {
    const parsed = splitItemKey(r.key)
    const name = names.get(r.subject)?.name
    pushMulti(membersByGrp, r.grp, { id: parsed.id, meta: parsed.meta, ...(name ? { name } : {}) })
  }
  const result: CarvingGroup[] = []
  for (const g of groups) {
    const variants = membersByGrp.get(g.grp)
    if (!variants || variants.length === 0) continue
    result.push({ group: g.grp, ...(g.ore ? { ore: g.ore } : {}), variants })
  }
  return result.length > 0 ? new CarvingBook(result) : undefined
}

function stripBqPrefix(type: string): string {
  return type.startsWith('bq_standard:') ? type.slice('bq_standard:'.length) : type
}

function loadSqliteQuests(db: DatabaseSync): QuestBook | undefined {
  if (!hasTable(db, 'quests') || !hasTable(db, 'quest_lines')) return undefined

  const lineRows = db.prepare('SELECT line, ordinal FROM quest_lines ORDER BY ordinal').all() as { line: string; ordinal: number }[]
  const questRows = db.prepare('SELECT quest, main, visibility, logic, task_logic, repeat, auto_claim FROM quests ORDER BY quest').all() as {
    quest: string; main: number; visibility: string | null; logic: string; task_logic: string; repeat: number | null; auto_claim: number
  }[]
  if (lineRows.length === 0 || questRows.length === 0) return undefined

  const lineText = new Map<string, { enTitle?: string; enDesc?: string; zhTitle?: string; zhDesc?: string }>()
  if (hasTable(db, 'quest_line_text')) {
    for (const r of db.prepare("SELECT line, lang, title, description FROM quest_line_text WHERE lang IN ('en_US', 'zh_CN')").all() as { line: string; lang: string; title: string; description: string }[]) {
      let t = lineText.get(r.line)
      if (!t) { t = {}; lineText.set(r.line, t) }
      if (r.lang === 'zh_CN') { t.zhTitle = r.title; t.zhDesc = r.description }
      else { t.enTitle = r.title; t.enDesc = r.description }
    }
  }

  const questText = new Map<string, { enTitle?: string; enDesc?: string; zhTitle?: string; zhDesc?: string }>()
  if (hasTable(db, 'quest_text')) {
    for (const r of db.prepare("SELECT quest, lang, title, description FROM quest_text WHERE lang IN ('en_US', 'zh_CN')").all() as { quest: string; lang: string; title: string; description: string }[]) {
      let t = questText.get(r.quest)
      if (!t) { t = {}; questText.set(r.quest, t) }
      if (r.lang === 'zh_CN') { t.zhTitle = r.title; t.zhDesc = r.description }
      else { t.enTitle = r.title; t.enDesc = r.description }
    }
  }

  const lineMembers = new Map<string, string[]>()
  if (hasTable(db, 'quest_line_members')) {
    for (const r of db.prepare('SELECT line, quest FROM quest_line_members ORDER BY line, ordinal').all() as { line: string; quest: string }[]) {
      pushMulti(lineMembers, r.line, r.quest)
    }
  }

  const prereqs = new Map<string, string[]>()
  if (hasTable(db, 'quest_prerequisites')) {
    for (const r of db.prepare('SELECT quest, prerequisite FROM quest_prerequisites ORDER BY quest, ordinal').all() as { quest: string; prerequisite: string }[]) {
      pushMulti(prereqs, r.quest, r.prerequisite)
    }
  }

  const taskItems = new Map<string, { items: PackItem[]; fluids: { fluid: string; mb: number }[] }>()
  if (hasTable(db, 'quest_task_items')) {
    const rows = db.prepare(
      'SELECT qi.quest, qi.task, s.kind, s.key, qi.amount, qi.ore, qi.nbt, st.nbt AS stack_nbt FROM quest_task_items qi JOIN subjects s ON s.id = qi.subject LEFT JOIN stacks st ON st.subject = qi.subject ORDER BY qi.quest, qi.task, qi.slot',
    ).all() as { quest: string; task: number; kind: string; key: string; amount: number; ore: string | null; nbt: string | null; stack_nbt: string | null }[]
    for (const r of rows) {
      const k = `${r.quest}\n${r.task}`
      let entry = taskItems.get(k)
      if (!entry) { entry = { items: [], fluids: [] }; taskItems.set(k, entry) }
      if (r.kind === 'fluid') {
        entry.fluids.push({ fluid: r.key, mb: r.amount })
      } else {
        const parsed = splitItemKey(r.key)
        const nbt = parseJson(r.nbt ?? r.stack_nbt)
        const item: PackItem = {
          id: parsed.id,
          ...(parsed.meta !== ANY_META ? { meta: parsed.meta } : {}),
          count: r.amount,
          ...(r.ore ? { ore: r.ore } : {}),
          ...(nbt !== undefined ? { nbt } : {}),
        }
        entry.items.push(item)
      }
    }
  }

  const tasksByQuest = new Map<string, PackQuestTask[]>()
  if (hasTable(db, 'quest_tasks')) {
    const rows = db.prepare('SELECT quest, task, type, consume, any_one, ignore_nbt, allow, target, count, range, location FROM quest_tasks ORDER BY quest, task').all() as {
      quest: string; task: number; type: string; consume: number | null; any_one: number; ignore_nbt: number
      allow: string | null; target: string | null; count: number | null; range: number | null; location: string | null
    }[]
    for (const r of rows) {
      const task: PackQuestTask = { type: stripBqPrefix(r.type) }
      const refs = taskItems.get(`${r.quest}\n${r.task}`)
      if (refs && refs.items.length > 0) task.items = refs.items
      if (refs && refs.fluids.length > 0) task.fluids = refs.fluids
      if (r.any_one === 1) task.anyOne = true
      if (r.ignore_nbt === 1) task.ignoreNBT = true
      if (r.consume !== null) task.consume = r.consume === 1
      const allow = parseJson(r.allow)
      if (Array.isArray(allow)) task.allow = allow.filter((x): x is string => typeof x === 'string')
      if (r.target) task.target = r.target
      if (r.count !== null) task.count = r.count
      if (r.range !== null) task.range = r.range
      const loc = parseJson(r.location)
      if (isRecord(loc)) task.location = loc as NonNullable<PackQuestTask['location']>
      pushMulti(tasksByQuest, r.quest, task)
    }
  }

  const rewardItems = new Map<string, PackItem[]>()
  if (hasTable(db, 'quest_reward_items')) {
    const rows = db.prepare(
      'SELECT ri.quest, ri.reward, s.key, ri.amount, ri.ore, ri.nbt, st.nbt AS stack_nbt FROM quest_reward_items ri JOIN subjects s ON s.id = ri.subject LEFT JOIN stacks st ON st.subject = ri.subject ORDER BY ri.quest, ri.reward, ri.slot',
    ).all() as { quest: string; reward: number; key: string; amount: number; ore: string | null; nbt: string | null; stack_nbt: string | null }[]
    for (const r of rows) {
      const parsed = splitItemKey(r.key)
      const nbt = parseJson(r.nbt ?? r.stack_nbt)
      const item: PackItem = {
        id: parsed.id,
        ...(parsed.meta !== ANY_META ? { meta: parsed.meta } : {}),
        count: r.amount,
        ...(r.ore ? { ore: r.ore } : {}),
        ...(nbt !== undefined ? { nbt } : {}),
      }
      pushMulti(rewardItems, `${r.quest}\n${r.reward}`, item)
    }
  }

  const rewardsByQuest = new Map<string, PackQuestReward[]>()
  if (hasTable(db, 'quest_rewards')) {
    const rows = db.prepare('SELECT quest, reward, type, completes, amount, levels FROM quest_rewards ORDER BY quest, reward').all() as {
      quest: string; reward: number; type: string; completes: string | null; amount: number | null; levels: number | null
    }[]
    for (const r of rows) {
      const reward: PackQuestReward = { type: stripBqPrefix(r.type) }
      const items = rewardItems.get(`${r.quest}\n${r.reward}`)
      if (items && items.length > 0) reward.items = items
      if (r.completes) reward.quest = r.completes
      if (r.amount !== null) {
        reward.amount = r.amount
        reward.levels = r.levels === 1
      }
      pushMulti(rewardsByQuest, r.quest, reward)
    }
  }

  const lines: PackQuestLine[] = lineRows.map((r) => {
    const txt = lineText.get(r.line) ?? {}
    const title = pickLangPair(txt.enTitle, txt.zhTitle)
    const desc = pickLangPair(txt.enDesc, txt.zhDesc)
    return {
      id: r.line,
      name: title.text || r.line,
      ...(title.en ? { en: title.en } : {}),
      desc: desc.text,
      ...(desc.en ? { descEn: desc.en } : {}),
      quests: lineMembers.get(r.line) ?? [],
    }
  })

  const quests: PackQuest[] = questRows.map((r) => {
    const txt = questText.get(r.quest) ?? {}
    const title = pickLangPair(txt.enTitle, txt.zhTitle)
    const desc = pickLangPair(txt.enDesc, txt.zhDesc)
    return {
      id: r.quest,
      name: title.text || r.quest,
      ...(title.en ? { en: title.en } : {}),
      desc: desc.text,
      ...(desc.en ? { descEn: desc.en } : {}),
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
    }
  })

  return new QuestBook(quests, lines)
}

function loadSqliteGuide(db: DatabaseSync): { guide: GuideBook; rows: number } | undefined {
  if (!hasTable(db, 'guide_pages')) return undefined
  const rows = db.prepare(
    'SELECT book, path, lang, title, parent, position, items, quests, categories, author, date, markdown FROM guide_pages ORDER BY book, path, lang',
  ).all() as {
    book: string; path: string; lang: string; title: string | null; parent: string | null; position: number | null
    items: string; quests: string; categories: string; author: string | null; date: string | null; markdown: string
  }[]
  if (rows.length === 0) return undefined
  const pages: GuidePage[] = rows.map((r) => {
    const rawItems = parseJson(r.items)
    const rawQuests = parseJson(r.quests)
    const rawCategories = parseJson(r.categories)
    return {
      book: r.book,
      lang: r.lang,
      path: r.path,
      title: r.title && r.title.trim().length > 0 ? r.title.trim() : r.path,
      ...(r.parent ? { parent: r.parent } : {}),
      ...(r.position !== null ? { position: r.position } : {}),
      items: Array.isArray(rawItems) ? rawItems.filter((x): x is GuideItemRef => isRecord(x) && typeof x.id === 'string') : [],
      quests: Array.isArray(rawQuests) ? rawQuests.filter((x): x is string => typeof x === 'string') : [],
      categories: Array.isArray(rawCategories) ? rawCategories.filter((x): x is string => typeof x === 'string') : [],
      ...(r.author ? { author: r.author } : {}),
      ...(r.date ? { date: r.date } : {}),
      text: r.markdown,
    }
  })
  return { guide: new GuideBook(pages), rows: pages.length }
}

function loadSqliteTooltips(db: DatabaseSync, names: Map<number, LocalizedName>, indices: SubjectIndices): { table: TooltipTable; rows: number } | undefined {
  if (!hasTable(db, 'tooltips')) return undefined
  const rows = db.prepare("SELECT t.subject, s.key, t.lang, t.mode, t.lines FROM tooltips t JOIN subjects s ON s.id = t.subject WHERE s.kind IN ('item', 'stack') AND t.lang IN ('en_US', 'zh_CN') ORDER BY t.subject, CASE WHEN t.lang = 'zh_CN' THEN 0 ELSE 1 END").all() as {
    subject: number; key: string; lang: string; mode: string; lines: string
  }[]
  if (rows.length === 0) return undefined
  // A stack's tooltip counts only when that stack stands for its item
  const forms = new Set<number>()
  for (const item of indices.stacksOfItem.keys()) {
    const form = formOfItem(item, names, indices)
    if (form !== undefined) forms.add(form)
  }
  const chosenLang = new Map<string, string>()
  const grouped = new Map<string, { id: string; meta: number; tip?: string[]; shift?: string[]; ctrl?: string[] }>()
  for (const r of rows) {
    if (r.key.includes('#') && !forms.has(r.subject)) continue
    const lang = chosenLang.get(r.key)
    if (lang !== undefined && lang !== r.lang) continue
    chosenLang.set(r.key, r.lang)
    let entry = grouped.get(r.key)
    if (!entry) {
      const parsed = splitItemKey(r.key)
      entry = { id: parsed.id, meta: parsed.meta }
      grouped.set(r.key, entry)
    }
    const parsedLines = parseJson(r.lines)
    if (!Array.isArray(parsedLines)) continue
    const lines = parsedLines.filter((x): x is string => typeof x === 'string')
    if (r.mode === 'plain') entry.tip = lines
    else if (r.mode === 'shift') entry.shift = lines
    else if (r.mode === 'ctrl') entry.ctrl = lines
  }
  return { table: new TooltipTable(grouped.values()), rows: rows.length }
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

class SqliteRecipeBackend implements RecipeBookBackend {
  readonly handlers: readonly RecipeHandler[]
  readonly size: number
  readonly fake: number
  readonly isSqlite = true

  private readonly db: DatabaseSync
  private readonly dbFile: string
  private readonly loadedStamp: string | undefined
  private readonly dataset: Record<string, string>
  private readonly indices: SubjectIndices
  private readonly handlerByCategoryId = new Map<number, RecipeHandler>()
  private readonly categoryIdByHandlerKey = new Map<string, number[]>()
  private readonly handlerByKey = new Map<string, RecipeHandler>()
  private readonly recipeCache = new Map<number, Recipe>()
  /** Registry records for planning, apart from recipeCache so that no listing or lookup returns them. */
  private readonly planningCache = new Map<number, Recipe>()
  private readonly planningHandlers = new Map<number, RecipeHandler>()
  /** NEI page category → how to find a listed recipe's registry record. */
  private readonly planningPages = new Map<number, { category: number; natural: (nbt: unknown) => string | undefined }>()
  private planningLabels: Map<string, string> | undefined
  private radiationRecorded: boolean | undefined
  private readonly snapshotCache = new Map<number, Record<string, unknown>>()
  private cachedCounts: { products: number; ingredients: number } | undefined
  private closed = false

  private readonly stmtRecipeById: StatementSync
  private readonly stmtRecipeByKey: StatementSync
  private readonly stmtRecipeByNatural: StatementSync
  private readonly stmtRefByKey: StatementSync
  private readonly stmtCategoryOfRef: StatementSync
  private readonly stmtSlotsByRecipe: StatementSync
  /** Prepared on first use; null when the build does not record it. */
  private stmtGameCategory: StatementSync | null | undefined
  private stmtGameOutputs: StatementSync | null | undefined
  private readonly stmtChoiceMembers: StatementSync
  private readonly stmtOreMembers: StatementSync
  private readonly stmtRecipesByCategory: StatementSync
  private readonly stmtVendingCategory: number[]
  /** SQL for a `recipes r` in the book: not hidden, and not in a category the book leaves out. */
  private readonly listed: string

  constructor(
    db: DatabaseSync,
    dbFile: string,
    loadedStamp: string | undefined,
    dataset: Record<string, string>,
    names: Map<number, LocalizedName>,
    indices: SubjectIndices,
  ) {
    this.db = db
    this.dbFile = dbFile
    this.loadedStamp = loadedStamp
    this.dataset = dataset
    this.indices = indices

    // Load categories and category_machines once (only ~364 rows).
    const allCategories = db.prepare(
      'SELECT c.subject, s.key, c.native, c.source, c.family, c.mod_id, c.handler_class, c.grid, c.recipes FROM categories c JOIN subjects s ON s.id = c.subject ORDER BY c.subject',
    ).all() as unknown as CategoryRow[]
    const catRows = allCategories.filter((c) => !REGISTRY_TWIN_FAMILIES.has(c.family))
    const leftOut = allCategories.filter((c) => REGISTRY_TWIN_FAMILIES.has(c.family)).map((c) => c.subject)
    this.listed = leftOut.length > 0 ? `r.hidden = 0 AND r.category NOT IN (${leftOut.join(',')})` : 'r.hidden = 0'

    const machinesByCat = new Map<number, { id: string; meta: number }[]>()
    if (hasTable(db, 'category_machines')) {
      const mRows = db.prepare(
        'SELECT cm.category, i.registry, i.meta FROM category_machines cm JOIN items i ON i.subject = cm.machine ORDER BY cm.category, cm.ordinal',
      ).all() as { category: number; registry: string; meta: number }[]
      for (const m of mRows) pushMulti(machinesByCat, m.category, { id: m.registry, meta: m.meta })
    }

    const handlers: RecipeHandler[] = []
    const vendingCats: number[] = []
    const usedKeys = new Set<string>()
    for (const c of catRows) {
      let key: string
      if (c.family === 'gregtech') key = c.native
      else if (c.family === 'nei') key = c.handler_class || c.native || c.key
      else key = c.key
      // Guarantee handler key uniqueness even if two NEI pages share a handler_class.
      let uniqueKey = key
      if (usedKeys.has(uniqueKey)) {
        let n = 2
        while (usedKeys.has(`${key}#${n}`)) n++
        uniqueKey = `${key}#${n}`
      }
      usedKeys.add(uniqueKey)
      if (c.handler_class === VENDING_HANDLER || uniqueKey === VENDING_HANDLER) vendingCats.push(c.subject)
      const handler: RecipeHandler = {
        key: uniqueKey,
        name: names.get(c.subject)?.name ?? c.native ?? uniqueKey,
        ...(c.mod_id ? { mod: c.mod_id } : {}),
        machines: machinesByCat.get(c.subject) ?? [],
        grid: c.grid === 1,
        gregtech: c.family === 'gregtech',
      }
      handlers.push(handler)
      this.handlerByCategoryId.set(c.subject, handler)
      this.handlerByKey.set(uniqueKey, handler)
      pushMulti(this.categoryIdByHandlerKey, uniqueKey, c.subject)
    }
    this.handlers = handlers
    for (const page of catRows) {
      const twin = page.handler_class ? PLANNING_TWINS[page.handler_class] : undefined
      const record = twin && allCategories.find((c) => c.key === twin.records)
      if (!twin || !record) continue
      this.planningPages.set(page.subject, { category: record.subject, natural: twin.natural })
      this.planningHandlers.set(record.subject, { key: record.key, name: names.get(record.subject)?.name ?? record.key, machines: [], grid: false, gregtech: false })
    }
    this.stmtVendingCategory = vendingCats

    const stats = db.prepare(`SELECT COUNT(*) AS total, COALESCE(SUM(r.display_only), 0) AS fake FROM recipes r WHERE ${this.listed}`).get() as { total: number; fake: number }
    this.size = Number(stats.total)
    this.fake = Number(stats.fake)

    this.stmtRecipeById = db.prepare('SELECT id, key, category, natural, eut, ticks, special, width, height, display_only, hidden, extra FROM recipes WHERE id = ?')
    this.stmtRecipeByKey = db.prepare('SELECT id, key, category, natural, eut, ticks, special, width, height, display_only, hidden, extra FROM recipes WHERE key = ?')
    this.stmtRecipeByNatural = db.prepare('SELECT id, key, category, natural, eut, ticks, special, width, height, display_only, hidden, extra FROM recipes WHERE category = ? AND natural = ?')
    this.stmtRefByKey = db.prepare('SELECT id FROM recipes WHERE key = ?')
    this.stmtCategoryOfRef = db.prepare('SELECT category FROM recipes WHERE id = ?')
    this.stmtSlotsByRecipe = db.prepare(
      'SELECT sl.side, sl.slot, su.kind, su.key, sl.subject, sl.amount, sl.consumed, sl.chance, sl.nbt, st.nbt AS stack_nbt FROM slots sl JOIN subjects su ON su.id = sl.subject LEFT JOIN stacks st ON st.subject = sl.subject WHERE sl.recipe = ? ORDER BY sl.side, sl.slot',
    )
    this.stmtChoiceMembers = db.prepare(
      'SELECT ms.kind, ms.key, cm.amount FROM choice_members cm JOIN subjects ms ON ms.id = cm.member WHERE cm.choice = ? ORDER BY cm.ordinal',
    )
    this.stmtOreMembers = db.prepare(
      'SELECT om.registry, om.meta FROM ore_members om WHERE om.ore = ? ORDER BY om.registry, om.meta',
    )
    this.stmtRecipesByCategory = db.prepare('SELECT id FROM recipes WHERE category = ? AND hidden = 0 ORDER BY id')
  }

  get counts(): { products: number; ingredients: number } {
    if (!this.cachedCounts) {
      const prod = this.db.prepare(`SELECT COUNT(DISTINCT sl.subject) AS n FROM slots sl JOIN recipes r ON r.id = sl.recipe WHERE sl.side = 'out' AND ${this.listed}`).get() as { n: number }
      const ing = this.db.prepare(`SELECT COUNT(DISTINCT sl.subject) AS n FROM slots sl JOIN recipes r ON r.id = sl.recipe WHERE sl.side = 'in' AND ${this.listed}`).get() as { n: number }
      this.cachedCounts = { products: Number(prod.n), ingredients: Number(ing.n) }
    }
    return this.cachedCounts
  }

  datasetInfo(): Record<string, string> {
    return { ...this.dataset }
  }

  isSourceCurrent(): boolean {
    if (this.closed) return false
    return fileStamp(this.dbFile) === this.loadedStamp
  }

  handler(key: string): RecipeHandler | undefined {
    return this.handlerByKey.get(key)
  }

  handlerOfRecipe(ref: number): RecipeHandler | undefined {
    if (this.closed || !Number.isInteger(ref) || ref <= 0) return undefined
    const cached = this.recipeCache.get(ref)
    if (cached) return cached.handler
    const row = this.stmtCategoryOfRef.get(ref) as { category: number } | undefined
    return row ? this.handlerByCategoryId.get(row.category) : undefined
  }

  performedBy(id: string, meta: number): { handler: RecipeHandler; refs: number[] }[] {
    if (this.closed) return []
    const matched = this.handlers.filter((h) => h.machines.some((m) => m.id === id && (m.meta === meta || m.meta === ANY_META)))
    if (matched.length === 0) return []
    const out: { handler: RecipeHandler; refs: number[] }[] = []
    for (const handler of matched) {
      const cats = this.categoryIdByHandlerKey.get(handler.key) ?? []
      const refs: number[] = []
      for (const cat of cats) {
        for (const r of this.stmtRecipesByCategory.all(cat) as { id: number }[]) refs.push(r.id)
      }
      if (refs.length > 0) out.push({ handler, refs })
    }
    return out
  }

  private expandItemSubjects(id: string, meta: number, includeWild: boolean, ores: readonly string[] = []): number[] {
    const out = new Set<number>()
    const exact = this.indices.itemSubject.get(`${id}/${meta}`)
    if (exact !== undefined) {
      out.add(exact)
      for (const st of this.indices.stacksOfItem.get(exact) ?? []) out.add(st)
    }
    if (includeWild) {
      const wild = this.indices.itemSubject.get(`${id}/${ANY_META}`)
      if (wild !== undefined) out.add(wild)
    }
    for (const ore of ores) {
      const oreId = this.indices.oreSubject.get(ore)
      if (oreId !== undefined) out.add(oreId)
    }
    // Include choice subjects referencing any of the matched item/stack subjects.
    const base = [...out]
    for (const subj of base) {
      for (const ch of this.indices.choicesOfMember.get(subj) ?? []) out.add(ch)
    }
    return [...out]
  }

  private queryRecipesBySubjects(subjects: readonly number[], side: 'in' | 'out', includeVendingOther = false): number[] {
    if (this.closed || subjects.length === 0) return []
    const placeholders = subjects.map(() => '?').join(',')
    if (includeVendingOther && this.stmtVendingCategory.length > 0) {
      const catPlaceholders = this.stmtVendingCategory.map(() => '?').join(',')
      const sql = `SELECT DISTINCT sl.recipe FROM slots sl JOIN recipes r ON r.id = sl.recipe WHERE sl.subject IN (${placeholders}) AND ${this.listed} AND (sl.side = 'out' OR (sl.side = 'other' AND r.category IN (${catPlaceholders}))) ORDER BY sl.recipe`
      const rows = this.db.prepare(sql).all(...subjects, ...this.stmtVendingCategory) as { recipe: number }[]
      return rows.map((r) => r.recipe)
    }
    const rows = this.db.prepare(`SELECT DISTINCT sl.recipe FROM slots sl JOIN recipes r ON r.id = sl.recipe WHERE sl.subject IN (${placeholders}) AND sl.side = ? AND ${this.listed} ORDER BY sl.recipe`).all(...subjects, side) as { recipe: number }[]
    return rows.map((r) => r.recipe)
  }

  makesOf(id: string, meta: number): readonly number[] {
    if (this.closed) return EMPTY_NUMS
    const subjects = this.expandItemSubjects(id, meta, true)
    return subjects.length === 0 ? EMPTY_NUMS : this.queryRecipesBySubjects(subjects, 'out', true)
  }

  usesOf(id: string, meta: number, ores: readonly string[] = []): number[] {
    if (this.closed) return []
    const subjects = this.expandItemSubjects(id, meta, true, ores)
    return this.queryRecipesBySubjects(subjects, 'in', false)
  }

  private expandFluidSubjects(fluid: string): number[] {
    const id = this.indices.fluidSubject.get(fluid)
    if (id === undefined) return []
    const choices = this.indices.choicesOfMember.get(id)
    return choices && choices.length > 0 ? [id, ...choices] : [id]
  }

  makesFluid(fluid: string): readonly number[] {
    if (this.closed) return EMPTY_NUMS
    const subjects = this.expandFluidSubjects(fluid)
    return subjects.length === 0 ? EMPTY_NUMS : this.queryRecipesBySubjects(subjects, 'out', false)
  }

  usesFluid(fluid: string): readonly number[] {
    if (this.closed) return EMPTY_NUMS
    const subjects = this.expandFluidSubjects(fluid)
    return subjects.length === 0 ? EMPTY_NUMS : this.queryRecipesBySubjects(subjects, 'in', false)
  }

  fluidName(fluid: string): string | undefined {
    return this.indices.fluidNames.get(fluid)
  }

  fluidEntries(): IterableIterator<[string, string]> {
    return this.indices.fluidNames.entries()
  }

  refOfKey(key: string): number | undefined {
    if (this.closed || !key) return undefined
    const row = this.stmtRefByKey.get(key) as { id: number } | undefined
    return row && this.handlerOfRecipe(row.id) ? row.id : undefined
  }

  gamePage(key: string): GamePage | undefined {
    if (this.closed || !key) return undefined
    const ref = (this.stmtRefByKey.get(key) as { id: number } | undefined)?.id
    if (ref === undefined) return undefined
    this.stmtGameCategory ??= hasTable(this.db, 'gt_recipe_categories') ? this.db.prepare('SELECT DISTINCT name FROM gt_recipe_categories WHERE recipe = ? ORDER BY name') : null
    this.stmtGameOutputs ??= (this.db.prepare('PRAGMA table_info(slots)').all() as { name: string }[]).some((column) => column.name === 'position')
      ? this.db.prepare("SELECT su.kind, sl.subject, sl.position FROM slots sl JOIN subjects su ON su.id = sl.subject WHERE sl.recipe = ? AND sl.side = 'out' ORDER BY sl.slot")
      : null
    const page: GamePage = {}
    if (this.stmtGameCategory) {
      const names = this.stmtGameCategory.all(ref) as { name: string }[]
      page.category = names.length === 1 ? names[0]!.name : null
    }
    if (this.stmtGameOutputs) {
      // The same walk as hydrateRow's, so that the places line up with the recipe's out and fout.
      const out: (number | null)[] = [], fout: (number | null)[] = []
      for (const row of this.stmtGameOutputs.all(ref) as { kind: string; subject: number; position: number | null }[]) {
        if (row.kind === 'fluid') fout.push(row.position)
        else if (row.kind === 'item' || row.kind === 'stack') out.push(row.position)
        else if (row.kind === 'choice') {
          const members = this.stmtChoiceMembers.all(row.subject) as { kind: string }[]
          if (members.some((member) => member.kind === 'item' || member.kind === 'stack')) out.push(row.position)
          if (members.some((member) => member.kind === 'fluid')) fout.push(row.position)
        }
      }
      page.out = out
      page.fout = fout
    }
    return page
  }

  getByKey(key: string): Recipe | undefined {
    if (this.closed || !key) return undefined
    const row = this.stmtRecipeByKey.get(key) as unknown as RecipeRow | undefined
    return row && this.handlerByCategoryId.has(row.category) ? this.hydrateRow(row) : undefined
  }

  get(ref: number): Recipe | undefined {
    if (this.closed || !Number.isInteger(ref) || ref <= 0) return undefined
    const cached = this.recipeCache.get(ref)
    if (cached) {
      // Touch LRU position.
      this.recipeCache.delete(ref)
      this.recipeCache.set(ref, cached)
      return cached
    }
    const row = this.stmtRecipeById.get(ref) as unknown as RecipeRow | undefined
    return row && this.handlerByCategoryId.has(row.category) ? this.hydrateRow(row) : undefined
  }

  planningRecipe(ref: number): Recipe | undefined {
    if (this.closed || !Number.isInteger(ref) || ref <= 0) return undefined
    const category = (this.stmtCategoryOfRef.get(ref) as { category: number } | undefined)?.category
    const page = category !== undefined ? this.planningPages.get(category) : undefined
    if (!page) return this.get(ref)
    for (const slot of this.stmtSlotsByRecipe.all(ref) as unknown as SlotRow[]) {
      const natural = slot.side === 'in' ? page.natural(parseJson(slot.nbt ?? slot.stack_nbt)) : undefined
      if (natural === undefined) continue
      const row = this.stmtRecipeByNatural.get(page.category, natural) as unknown as RecipeRow | undefined
      if (row) return this.planningRow(row)
    }
    return this.get(ref)
  }

  planningRecipeByKey(key: string): Recipe | undefined {
    if (this.closed || !key) return undefined
    const row = this.stmtRecipeByKey.get(key) as unknown as RecipeRow | undefined
    return row && this.planningHandlers.has(row.category) ? this.planningRow(row) : this.getByKey(key)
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

  rawSnapshot(ref: number): Record<string, unknown> | undefined {
    if (this.closed || !Number.isInteger(ref) || ref <= 0) return undefined
    const cached = this.snapshotCache.get(ref)
    if (cached) return cached
    const row = this.stmtRecipeById.get(ref) as unknown as RecipeRow | undefined
    if (!row) return undefined
    this.hydrateRow(row)
    return this.snapshotCache.get(ref)
  }

  private rememberCache<T>(map: Map<number, T>, key: number, value: T): void {
    if (map.size >= RECIPE_CACHE_SIZE) {
      const oldest = map.keys().next().value
      if (oldest !== undefined) map.delete(oldest)
    }
    map.set(key, value)
  }

  private hydrateRow(row: RecipeRow): Recipe | undefined {
    const planning = this.planningHandlers.get(row.category)
    const handler = planning ?? this.handlerByCategoryId.get(row.category)
    if (!handler) return undefined
    const slotRows = this.stmtSlotsByRecipe.all(row.id) as unknown as SlotRow[]
    const isVending = handler.key === VENDING_HANDLER
    const hasOut = slotRows.some((s) => s.side === 'out')
    // A shaped recipe numbers its slots row by row over its own width; g is the cell of the 3-wide grid. A recipe
    // without a width is shapeless at the crafting table (no cell: any free one does), and on a page that draws its
    // own grid the slot is the cell already.
    const cell = (slot: number): { g?: number } => {
      if (!handler.grid) return {}
      if (row.width !== null && row.width > 0) return { g: Math.floor(slot / row.width) * 3 + (slot % row.width) }
      return handler.key === 'minecraft:crafting' ? {} : { g: slot }
    }
    const parsedExtra = parseJson(row.extra)
    const extra = isRecord(parsedExtra) ? parsedExtra : undefined

    const inputs: RecipeSlot[] = []
    const outputs: RecipeStack[] = []
    const fin: RecipeFluid[] = []
    const fout: RecipeFluid[] = []
    const other: RecipeStack[] = []
    const rawSlots: Record<string, unknown>[] = []

    for (const s of slotRows) {
      const nbt = parseJson(s.nbt ?? s.stack_nbt)
      rawSlots.push({
        side: s.side,
        slot: s.slot,
        kind: s.kind,
        key: s.key,
        amount: s.amount,
        consumed: s.consumed,
        chance: s.chance,
        ...(s.nbt !== null ? { nbt: parseJson(s.nbt) } : {}),
        ...(s.stack_nbt !== null ? { stackNbt: parseJson(s.stack_nbt) } : {}),
      })
      const chance = s.chance !== null && s.chance >= 0 && s.chance < 10000 ? s.chance / 10000 : undefined
      const effectiveAmount = s.side === 'in' && s.consumed === 0 ? 0 : s.amount
      const isOut = s.side === 'out' || (isVending && !hasOut && s.side === 'other')

      if (s.side === 'in') {
        if (s.kind === 'fluid') {
          fin.push({ f: s.key, name: this.indices.fluidNames.get(s.key) ?? s.key, mb: s.amount, ...(chance !== undefined ? { chance } : {}) })
        } else if (s.kind === 'ore') {
          const oreRows = this.stmtOreMembers.all(s.subject) as { registry: string; meta: number }[]
          const any: [string, number][] = oreRows.map((m) => [m.registry, m.meta])
          inputs.push({ kind: 'ore', ore: s.key, n: effectiveAmount, ...cell(s.slot), any, more: 0 })
        } else if (s.kind === 'choice') {
          const cRows = this.stmtChoiceMembers.all(s.subject) as { kind: string; key: string; amount: number | null }[]
          const itemAny: [string, number][] = []
          const fluidAlts: { f: string; name: string; mb: number }[] = []
          for (const m of cRows) {
            if (m.kind === 'fluid') {
              fluidAlts.push({ f: m.key, name: this.indices.fluidNames.get(m.key) ?? m.key, mb: m.amount ?? s.amount })
            } else if (m.kind === 'item' || m.kind === 'stack') {
              const parsed = splitItemKey(m.key)
              itemAny.push([parsed.id, parsed.meta])
            }
          }
          if (fluidAlts.length > 0) {
            const first = fluidAlts[0]!
            fin.push({
              ...first,
              ...(chance !== undefined ? { chance } : {}),
              ...(fluidAlts.length > 1 ? { alt: fluidAlts } : {}),
            })
          }
          if (itemAny.length > 0) {
            inputs.push({ kind: 'any', n: effectiveAmount, ...cell(s.slot), any: uniquePairs(itemAny), more: 0 })
          }
        } else if (s.kind === 'item' || s.kind === 'stack') {
          const parsed = splitItemKey(s.key)
          inputs.push({
            kind: 'item',
            id: parsed.id,
            meta: parsed.meta,
            n: effectiveAmount,
            ...cell(s.slot),
            ...(nbt !== undefined ? { nbt } : {}),
            ...(parsed.stackKey ? { stackKey: parsed.stackKey } : {}),
          })
        }
      } else if (isOut) {
        if (s.kind === 'fluid') {
          fout.push({ f: s.key, name: this.indices.fluidNames.get(s.key) ?? s.key, mb: s.amount, ...(chance !== undefined ? { chance } : {}) })
        } else if (s.kind === 'choice') {
          const cRows = this.stmtChoiceMembers.all(s.subject) as { kind: string; key: string; amount: number | null }[]
          const itemAny: [string, number][] = []
          const fluidAlts: { f: string; name: string; mb: number }[] = []
          for (const m of cRows) {
            if (m.kind === 'fluid') {
              fluidAlts.push({ f: m.key, name: this.indices.fluidNames.get(m.key) ?? m.key, mb: m.amount ?? s.amount })
            } else if (m.kind === 'item' || m.kind === 'stack') {
              const parsed = splitItemKey(m.key)
              itemAny.push([parsed.id, parsed.meta])
            }
          }
          const chosen = choiceStack(itemAny, s.amount, chance)
          if (chosen) {
            const sameAsInput = cRows.length > 1 && slotRows.some((i) => i.side === 'in' && i.subject === s.subject)
            outputs.push({ ...chosen, ...(sameAsInput ? { sameAsInput: true as const } : {}) })
          }
          if (fluidAlts.length > 0) {
            const first = fluidAlts[0]!
            fout.push({
              ...first,
              ...(chance !== undefined ? { chance } : {}),
              ...(fluidAlts.length > 1 ? { alt: fluidAlts } : {}),
            })
          }
        } else if (s.kind === 'item' || s.kind === 'stack') {
          const parsed = splitItemKey(s.key)
          outputs.push({
            id: parsed.id,
            meta: parsed.meta,
            n: s.amount,
            ...(chance !== undefined ? { chance } : {}),
            ...(nbt !== undefined ? { nbt } : {}),
            ...(parsed.stackKey ? { stackKey: parsed.stackKey } : {}),
          })
        }
      } else if (planning && (s.kind === 'item' || s.kind === 'stack')) {
        const parsed = splitItemKey(s.key)
        other.push({ id: parsed.id, meta: parsed.meta, n: s.amount, ...(chance !== undefined ? { chance } : {}), ...(parsed.stackKey ? { stackKey: parsed.stackKey } : {}) })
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
      ...(row.special !== null && row.special !== 0 ? { special: row.special } : {}),
      ...(row.width !== null ? { width: row.width } : {}),
      ...(row.height !== null ? { height: row.height } : {}),
      ...(row.display_only === 1 ? { fake: true as const } : {}),
      ...(row.hidden === 1 ? { hidden: true as const } : {}),
      ...(extra ? { extra: this.withRadiation(extra) } : {}),
      ...(planning && row.natural ? { natural: row.natural, ...this.planningLabel(row.natural, extra) } : {}),
      ...(other.length > 0 ? { other } : {}),
    }

    const rawSnapshot: Record<string, unknown> = {
      key: row.key,
      h: handler.key,
      eut: row.eut,
      ticks: row.ticks,
      special: row.special,
      width: row.width,
      height: row.height,
      display_only: row.display_only,
      hidden: row.hidden,
      extra: extra ?? null,
      slots: rawSlots,
      out: outputs.map((o) => ({ ...(o.alt ? { any: o.alt } : { id: o.id, meta: o.meta }), n: o.n, ...(o.chance !== undefined ? { chance: o.chance } : {}), ...(o.stackKey ? { stackKey: o.stackKey } : {}) })),
    }
    this.rememberCache(planning ? this.planningCache : this.recipeCache, row.id, recipe)
    this.rememberCache(this.snapshotCache, row.id, rawSnapshot)
    return recipe
  }

  close(): void {
    this.closed = true
    this.recipeCache.clear()
    this.planningCache.clear()
    this.snapshotCache.clear()
  }
}

// ── images.sqlite: block texture atlas & item icons ──

function loadSqliteTextures(dataDb: DatabaseSync, imagesDb: DatabaseSync): TextureAtlas | undefined {
  if (!hasTable(imagesDb, 'block_textures') || !hasTable(imagesDb, 'images')) return undefined
  const wanted = new Set<string>()
  if (hasTable(dataDb, 'blocks')) {
    for (const r of dataDb.prepare('SELECT texture, texture_top FROM blocks').all() as { texture: string; texture_top: string | null }[]) {
      if (r.texture) wanted.add(r.texture)
      if (r.texture_top) wanted.add(r.texture_top)
    }
  }
  const allRows = imagesDb.prepare('SELECT texture, image FROM block_textures ORDER BY texture').all() as { texture: string; image: string }[]
  if (allRows.length === 0) return undefined

  // Include textures referenced by blocks plus vanilla minecraft:* textures used by render/looks.ts BUILTIN.
  const selected = wanted.size > 0
    ? allRows.filter((r) => wanted.has(r.texture) || r.texture.startsWith('minecraft:'))
    : allRows
  if (selected.length === 0) return undefined

  const tiles = new Map<string, number>()
  const shaByIndex: string[] = []
  for (let i = 0; i < selected.length; i++) {
    const r = selected[i]!
    tiles.set(r.texture, i)
    if (r.texture.startsWith('minecraft:')) {
      const bare = r.texture.slice('minecraft:'.length)
      if (!tiles.has(bare)) tiles.set(bare, i)
    }
    shaByIndex.push(r.image)
  }

  const columns = Math.ceil(Math.sqrt(selected.length))
  const rows = Math.ceil(selected.length / columns)
  const meta = readDatasetMeta(imagesDb)
  const version = meta.content_hash ?? meta.build_key ?? String(selected.length)
  const stmtPng = imagesDb.prepare('SELECT png FROM images WHERE sha256 = ?')
  let cachedPng: Buffer | undefined

  return {
    file: '',
    tile: BLOCK_TILE_SIZE,
    columns,
    rows,
    tiles,
    version,
    readPng(): Buffer {
      if (cachedPng) return cachedPng
      const blobs: (Buffer | null)[] = new Array(shaByIndex.length)
      const blobCache = new Map<string, Buffer>()
      for (let i = 0; i < shaByIndex.length; i++) {
        const sha = shaByIndex[i]!
        let buf = blobCache.get(sha)
        if (!buf) {
          const row = stmtPng.get(sha) as { png: Uint8Array } | undefined
          if (row?.png) {
            buf = Buffer.from(row.png.buffer, row.png.byteOffset, row.png.byteLength)
            blobCache.set(sha, buf)
          }
        }
        blobs[i] = buf ?? null
      }
      cachedPng = composeAtlasPng(blobs, BLOCK_TILE_SIZE, columns, rows)
      return cachedPng
    },
  }
}

function createSqliteIcons(dir: string, imagesDb: DatabaseSync, ownsDb: boolean): ItemIcons | undefined {
  if (!hasTable(imagesDb, 'icons') || !hasTable(imagesDb, 'images')) {
    if (ownsDb) try { imagesDb.close() } catch { /* ignore */ }
    return undefined
  }
  const itemRows = imagesDb.prepare("SELECT key, image FROM icons WHERE kind = 'item' ORDER BY key").all() as { key: string; image: string }[]
  const stackRows = imagesDb.prepare("SELECT key, image FROM icons WHERE kind = 'stack' ORDER BY key").all() as { key: string; image: string }[]
  if (itemRows.length === 0 && stackRows.length === 0) {
    if (ownsDb) try { imagesDb.close() } catch { /* ignore */ }
    return undefined
  }
  const byKey = new Map<string, number>()
  const first = new Map<string, number>()
  const shaByIndex: string[] = []
  const addRow = (key: string, image: string): void => {
    const parsed = splitItemKey(key)
    const k = `${parsed.id}/${parsed.meta}`
    if (byKey.has(k)) return
    const idx = shaByIndex.length
    byKey.set(k, idx)
    if (!first.has(parsed.id)) first.set(parsed.id, idx)
    shaByIndex.push(image)
  }
  for (const r of itemRows) addRow(r.key, r.image)
  // NBT-only items (e.g. TConstruct tools, amazingtrophies) have no `kind = 'item'` icon; keep one representative stack icon as fallback.
  for (const r of stackRows) addRow(r.key, r.image)
  const fluids = new Map<string, number>()
  for (const r of imagesDb.prepare("SELECT key, image FROM icons WHERE kind = 'fluid' ORDER BY key").all() as { key: string; image: string }[]) {
    fluids.set(r.key, shaByIndex.length)
    shaByIndex.push(r.image)
  }
  const totalCount = shaByIndex.length

  const perSheet = ICON_SHEET_COLUMNS * ICON_SHEET_ROWS
  const sheetCount = Math.ceil(totalCount / perSheet)
  const meta = readDatasetMeta(imagesDb)
  const version = `${meta.content_hash ?? meta.build_key ?? String(totalCount)}-s1`
  const stmtPng = imagesDb.prepare('SELECT png FROM images WHERE sha256 = ?')
  const sheetCache = new Map<number, Buffer>()
  const dbFile = path.join(dir, 'images.sqlite')
  const loadedMtimeMs = fileStamp(dbFile) ? fs.statSync(dbFile).mtimeMs : undefined
  let closed = false

  return {
    dir,
    cell: ICON_SHEET_CELL,
    columns: ICON_SHEET_COLUMNS,
    rows: ICON_SHEET_ROWS,
    files: Array.from({ length: sheetCount }, (_, n) => path.join(dir, `images.sqlite#sheet-${n}.png`)),
    count: totalCount,
    version,
    loadedMtimeMs,
    sourceFile: dbFile,
    indexOf(id: string, metaVal?: number): number | undefined {
      const m = metaVal === undefined ? 0 : metaVal
      return byKey.get(`${id}/${m}`) ?? byKey.get(`${id}/0`) ?? byKey.get(`${id}/${ANY_META}`) ?? first.get(id)
    },
    indexOfFluid: (fluid: string) => fluids.get(fluid),
    readSheet(n: number): Buffer | undefined {
      if (closed || !Number.isInteger(n) || n < 0 || n >= sheetCount) return undefined
      const cached = sheetCache.get(n)
      if (cached) {
        sheetCache.delete(n)
        sheetCache.set(n, cached)
        return cached
      }
      const start = n * perSheet
      const end = Math.min(totalCount, start + perSheet)
      const blobs: (Buffer | null)[] = new Array(end - start)
      const localCache = new Map<string, Buffer>()
      for (let i = start; i < end; i++) {
        const sha = shaByIndex[i]!
        let buf = localCache.get(sha)
        if (!buf) {
          const row = stmtPng.get(sha) as { png: Uint8Array } | undefined
          if (row?.png) {
            buf = Buffer.from(row.png.buffer, row.png.byteOffset, row.png.byteLength)
            localCache.set(sha, buf)
          }
        }
        blobs[i - start] = buf ?? null
      }
      const png = composeAtlasPng(blobs, ICON_SHEET_CELL, ICON_SHEET_COLUMNS, ICON_SHEET_ROWS)
      if (sheetCache.size >= ICON_SHEET_CACHE_SIZE) {
        const oldest = sheetCache.keys().next().value
        if (oldest !== undefined) sheetCache.delete(oldest)
      }
      sheetCache.set(n, png)
      return png
    },
    close(): void {
      closed = true
      sheetCache.clear()
      if (ownsDb) {
        try { imagesDb.close() } catch { /* already closed */ }
      }
    },
  }
}

/** Open images.sqlite directly for callers like PanelLive that invoke loadItemIcons(dir). */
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
  if (!icons) {
    log('images.sqlite has no item icons; the panel\'s inventory draws items another way (block textures, or a colored square with a letter).')
    return undefined
  }
  log(`Item icons (SQLite): ${counted(icons.count, 'icon')} (${icons.cell} px, ${counted(icons.files.length, 'virtual sheet')}).`)
  return icons
}

/** Load PackData from gtnh-almanac's data.sqlite (+ optional images.sqlite). Never throws. */
export function loadPackDataSqlite(dir: string, log: (message: string) => void = () => {}): PackData {
  const dataFile = path.join(dir, 'data.sqlite')
  const data: PackData = { dir, source: 'sqlite' }
  const started = performance.now()
  let dataDb: DatabaseSync | undefined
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
  const collectors = readCollectors(dataDb)
  const release = dataset.release ?? 'unknown'
  const buildKey = dataset.build_key ? dataset.build_key.slice(0, 12) : 'unknown'
  const langs = dataset.languages ?? '["en_US"]'
  log(`SQLite packdata: release ${release}, build ${buildKey}, languages ${langs}.`)

  const incomplete = collectors.filter((c) => c.status !== 'complete')
  if (incomplete.length > 0) {
    log(`Collector completeness: ${incomplete.map((c) => `${c.side}/${c.collector}=${c.status}`).join(', ')}.`)
  }
  if (hasTable(dataDb, 'categories')) {
    const truncated = dataDb.prepare('SELECT native FROM categories WHERE truncated = 1 ORDER BY native').all() as { native: string }[]
    if (truncated.length > 0) {
      log(`Truncated recipe categories (${truncated.length}): ${truncated.slice(0, 10).map((t) => t.native).join(', ')}${truncated.length > 10 ? ', …' : ''}.`)
    }
  }

  const { names } = loadNamesMap(dataDb)
  const indices = buildIndices(dataDb, names)
  const search = createSearchHelper(dataDb)

  try {
    const items = loadSqliteItems(dataDb, names, indices)
    if (items) {
      if (search) items.setSearchKeys?.((q, limit) => search.itemKeysMatching(q, limit))
      data.items = items
      log(`Item table: ${counted(items.size, 'item')}.`)
    }
  } catch (e) {
    log(`Cannot read items from data.sqlite (${errorText(e)}); going on without them.`)
  }

  try {
    const blocks = loadSqliteBlocks(dataDb, names)
    if (blocks) {
      data.blocks = blocks
      log(`Block color table: ${counted(blocks.length, 'block')}.`)
    } else {
      log(`No block colors in data.sqlite; pixel art uses the ${BUILTIN_BLOCK_COLORS.length} built-in blocks.`)
    }
  } catch (e) {
    log(`Cannot read blocks from data.sqlite (${errorText(e)}); going on without them.`)
  }

  try {
    if (hasTable(dataDb, 'recipes') && hasTable(dataDb, 'categories') && hasTable(dataDb, 'slots')) {
      const backend = new SqliteRecipeBackend(dataDb, dataFile, stamp, dataset, names, indices)
      if (backend.size > 0) {
        const book = RecipeBook.fromBackend(backend)
        data.recipes = book
        log(`Recipe book: ${counted(book.size, 'recipe')}, ${counted(book.handlers.length, 'recipe page')}${book.fake > 0 ? ` (${book.fake} NEI display)` : ''} (indexed in ${Math.round(performance.now() - started)} ms).`)
      } else {
        backend.close()
        log('No recipes in data.sqlite.')
      }
    }
  } catch (e) {
    log(`Cannot read recipes from data.sqlite (${errorText(e)}); going on without them.`)
  }

  try {
    const fluids = loadSqliteFluids(dataDb, names, data.items)
    if (fluids) {
      data.fluids = fluids
      log(`Fluids: ${counted(fluids.size, 'fluid')}.`)
    }
  } catch (e) {
    log(`Cannot read fluids from data.sqlite (${errorText(e)}); going on without them.`)
  }

  try {
    const loaded = loadSqliteStructures(dataDb, names)
    if (loaded) {
      data.structures = loaded.book
      log(`Multiblock structures: ${counted(loaded.book.machines.length, 'machine')}, ${counted(loaded.rows, 'tier structure')}.`)
    }
  } catch (e) {
    log(`Cannot read structures from data.sqlite (${errorText(e)}); going on without them.`)
  }

  try {
    const carving = loadSqliteCarving(dataDb, names)
    if (carving) {
      data.carving = carving
      log(`Chisel groups: ${counted(carving.groups.length, 'group')}, ${counted(carving.variants, 'block')}.`)
    }
  } catch (e) {
    log(`Cannot read chisel groups from data.sqlite (${errorText(e)}); going on without them.`)
  }

  try {
    const quests = loadSqliteQuests(dataDb)
    if (quests) {
      data.quests = quests
      log(`Quest book: ${counted(quests.size, 'quest')}, ${counted(quests.lines.length, 'chapter')}.`)
    }
  } catch (e) {
    log(`Cannot read quests from data.sqlite (${errorText(e)}); going on without them.`)
  }

  try {
    const loaded = loadSqliteGuide(dataDb)
    if (loaded) {
      loaded.guide.bind({ items: data.items, fluids: data.fluids, quests: data.quests })
      data.guide = loaded.guide
      const books = loaded.guide.books()
      log(`In-game guide: ${counted(books.length, 'book')}, ${counted(loaded.guide.size, 'page')}.`)
    }
  } catch (e) {
    log(`Cannot read guide pages from data.sqlite (${errorText(e)}); going on without them.`)
  }

  try {
    const loaded = loadSqliteTooltips(dataDb, names, indices)
    if (loaded) {
      data.tooltips = loaded.table
      const { shift, ctrl } = loaded.table.counts()
      log(`Item tooltips: ${counted(loaded.table.size, 'item has them', 'items have them')} (${shift} shift, ${ctrl} ctrl; ${counted(loaded.rows, 'row')} in SQLite).`)
    }
  } catch (e) {
    log(`Cannot read tooltips from data.sqlite (${errorText(e)}); going on without them.`)
  }

  const imagesFile = path.join(dir, 'images.sqlite')
  if (fs.existsSync(imagesFile)) {
    try {
      imagesDb = openAlmanacDb(imagesFile)
      const textures = loadSqliteTextures(dataDb, imagesDb)
      if (textures) {
        data.textures = textures
        log(`Block textures (SQLite): ${counted(textures.tiles.size, 'tile mapping')} (${textures.tile} px each).`)
      }
      const icons = createSqliteIcons(dir, imagesDb, false)
      if (icons) {
        data.icons = icons
        log(`Item icons (SQLite): ${counted(icons.count, 'icon')} (${icons.cell} px, ${counted(icons.files.length, 'virtual sheet')}).`)
      }
    } catch (e) {
      log(`Cannot read images.sqlite (${errorText(e)}); continuing without SQLite icons/textures.`)
      try { imagesDb?.close() } catch { /* ignore */ }
      imagesDb = undefined
    }
  }

  let closed = false
  data.close = () => {
    if (closed) return
    closed = true
    data.recipes?.close()
    data.icons?.close?.()
    try { imagesDb?.close() } catch { /* already closed */ }
    try { dataDb?.close() } catch { /* already closed */ }
  }

  return data
}
