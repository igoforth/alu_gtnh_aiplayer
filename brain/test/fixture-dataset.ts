// A packdata directory for a test: data.sqlite and images.sqlite in gtnh-almanac's schema, written from a few plain
// rows. The rows say what a test needs to know of the pack (an item with its names, a recipe with what goes in and
// comes out, a quest with its tasks); writePackdata spreads them over the tables the brain reads.
//
// A recipe's number (recipes.id) is its index among the recipe rows of the first call. An entry that is not an
// object takes a number and leaves no recipe.

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ALMANAC_APP_ID } from '../src/packdata/sqlite.ts'

export const DATA_DDL = `
PRAGMA application_id = ${ALMANAC_APP_ID};
PRAGMA user_version = 1;
CREATE TABLE dataset (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
CREATE TABLE collectors (
  side TEXT NOT NULL, collector TEXT NOT NULL, status TEXT NOT NULL,
  rows INTEGER NOT NULL, ms INTEGER NOT NULL, notes TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (side, collector)
) STRICT, WITHOUT ROWID;
CREATE TABLE subjects (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('item', 'stack', 'fluid', 'ore', 'choice', 'category')),
  key TEXT NOT NULL,
  UNIQUE (kind, key)
) STRICT;
CREATE TABLE items (
  subject INTEGER PRIMARY KEY REFERENCES subjects (id),
  registry TEXT NOT NULL, meta INTEGER NOT NULL, mod_id TEXT,
  in_nei INTEGER NOT NULL, nei_index INTEGER, max_stack INTEGER, block INTEGER, unlocalized TEXT
) STRICT;
CREATE TABLE stacks (
  subject INTEGER PRIMARY KEY REFERENCES subjects (id),
  item INTEGER NOT NULL REFERENCES subjects (id),
  nbt TEXT NOT NULL CHECK (json_valid(nbt))
) STRICT;
CREATE TABLE fluids (
  subject INTEGER PRIMARY KEY REFERENCES subjects (id),
  mod_id TEXT, temperature INTEGER, density INTEGER, viscosity INTEGER,
  luminosity INTEGER, gaseous INTEGER NOT NULL, color INTEGER, unlocalized TEXT
) STRICT;
CREATE TABLE ore_members (
  ore INTEGER NOT NULL REFERENCES subjects (id),
  registry TEXT NOT NULL, meta INTEGER NOT NULL,
  PRIMARY KEY (ore, registry, meta)
) STRICT, WITHOUT ROWID;
CREATE TABLE choice_members (
  choice INTEGER NOT NULL REFERENCES subjects (id),
  ordinal INTEGER NOT NULL, member INTEGER NOT NULL REFERENCES subjects (id), amount INTEGER,
  PRIMARY KEY (choice, ordinal)
) STRICT, WITHOUT ROWID;
CREATE TABLE names (
  subject INTEGER NOT NULL REFERENCES subjects (id),
  lang TEXT NOT NULL, name TEXT NOT NULL, source TEXT NOT NULL,
  PRIMARY KEY (subject, lang)
) STRICT, WITHOUT ROWID;
CREATE TABLE categories (
  subject INTEGER PRIMARY KEY REFERENCES subjects (id),
  native TEXT NOT NULL, source TEXT NOT NULL, family TEXT NOT NULL,
  mod_id TEXT, handler_class TEXT, grid INTEGER NOT NULL DEFAULT 0,
  read_mode TEXT NOT NULL, truncated INTEGER NOT NULL DEFAULT 0, recipes INTEGER NOT NULL
) STRICT;
CREATE TABLE category_machines (
  category INTEGER NOT NULL REFERENCES categories (subject),
  machine INTEGER NOT NULL REFERENCES subjects (id),
  ordinal INTEGER NOT NULL, multiblock INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (category, machine)
) STRICT, WITHOUT ROWID;
CREATE TABLE recipes (
  id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE,
  category INTEGER NOT NULL REFERENCES categories (subject),
  natural TEXT, eut INTEGER, ticks INTEGER, special INTEGER,
  width INTEGER, height INTEGER, copies INTEGER NOT NULL DEFAULT 1,
  display_only INTEGER NOT NULL DEFAULT 0, hidden INTEGER NOT NULL DEFAULT 0,
  extra TEXT CHECK (extra IS NULL OR json_valid(extra))
) STRICT;
CREATE TABLE slots (
  recipe INTEGER NOT NULL REFERENCES recipes (id),
  side TEXT NOT NULL, slot INTEGER NOT NULL,
  subject INTEGER NOT NULL REFERENCES subjects (id),
  amount INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 1,
  chance INTEGER, nbt TEXT CHECK (nbt IS NULL OR json_valid(nbt)),
  PRIMARY KEY (recipe, side, slot)
) STRICT, WITHOUT ROWID;
CREATE INDEX slots_by_subject ON slots (subject, side);
CREATE TABLE blocks (
  subject INTEGER PRIMARY KEY REFERENCES subjects (id),
  color INTEGER NOT NULL, color_top INTEGER, light INTEGER NOT NULL, falls INTEGER NOT NULL,
  texture TEXT NOT NULL, texture_top TEXT
) STRICT;
CREATE TABLE structures (
  controller INTEGER NOT NULL REFERENCES subjects (id),
  tiers TEXT NOT NULL, max_tier INTEGER NOT NULL, size TEXT NOT NULL,
  origin TEXT NOT NULL, facing TEXT NOT NULL, palette TEXT NOT NULL, runs TEXT NOT NULL,
  PRIMARY KEY (controller, tiers)
) STRICT, WITHOUT ROWID;
CREATE TABLE carving_groups (grp TEXT PRIMARY KEY, ore TEXT) STRICT, WITHOUT ROWID;
CREATE TABLE carving_members (grp TEXT NOT NULL, subject INTEGER NOT NULL, PRIMARY KEY (grp, subject)) STRICT, WITHOUT ROWID;
CREATE TABLE tooltips (
  subject INTEGER NOT NULL, lang TEXT NOT NULL, mode TEXT NOT NULL, lines TEXT NOT NULL,
  PRIMARY KEY (subject, lang, mode)
) STRICT, WITHOUT ROWID;
CREATE TABLE quest_lines (line TEXT PRIMARY KEY, ordinal INTEGER NOT NULL UNIQUE, visibility TEXT, icon INTEGER) STRICT, WITHOUT ROWID;
CREATE TABLE quest_line_text (line TEXT NOT NULL, lang TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (line, lang)) STRICT, WITHOUT ROWID;
CREATE TABLE quests (quest TEXT PRIMARY KEY, main INTEGER NOT NULL, visibility TEXT, logic TEXT NOT NULL, task_logic TEXT NOT NULL, repeat INTEGER, auto_claim INTEGER NOT NULL, icon INTEGER) STRICT, WITHOUT ROWID;
CREATE TABLE quest_text (quest TEXT NOT NULL, lang TEXT NOT NULL, title TEXT NOT NULL, description TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (quest, lang)) STRICT, WITHOUT ROWID;
CREATE TABLE quest_line_members (line TEXT NOT NULL, quest TEXT NOT NULL, ordinal INTEGER NOT NULL, x INTEGER NOT NULL, y INTEGER NOT NULL, PRIMARY KEY (line, quest)) STRICT, WITHOUT ROWID;
CREATE TABLE quest_prerequisites (quest TEXT NOT NULL, ordinal INTEGER NOT NULL, prerequisite TEXT NOT NULL, PRIMARY KEY (quest, ordinal)) STRICT, WITHOUT ROWID;
CREATE TABLE quest_tasks (quest TEXT NOT NULL, task INTEGER NOT NULL, type TEXT NOT NULL, consume INTEGER, any_one INTEGER NOT NULL DEFAULT 0, ignore_nbt INTEGER NOT NULL DEFAULT 0, allow TEXT, target TEXT, count INTEGER, range INTEGER, location TEXT, PRIMARY KEY (quest, task)) STRICT, WITHOUT ROWID;
CREATE TABLE quest_task_items (quest TEXT NOT NULL, task INTEGER NOT NULL, slot INTEGER NOT NULL, subject INTEGER NOT NULL, amount INTEGER NOT NULL, ore TEXT, nbt TEXT, PRIMARY KEY (quest, task, slot)) STRICT, WITHOUT ROWID;
CREATE TABLE quest_rewards (quest TEXT NOT NULL, reward INTEGER NOT NULL, type TEXT NOT NULL, completes TEXT, amount INTEGER, levels INTEGER, PRIMARY KEY (quest, reward)) STRICT, WITHOUT ROWID;
CREATE TABLE quest_reward_items (quest TEXT NOT NULL, reward INTEGER NOT NULL, slot INTEGER NOT NULL, subject INTEGER NOT NULL, amount INTEGER NOT NULL, ore TEXT, nbt TEXT, PRIMARY KEY (quest, reward, slot)) STRICT, WITHOUT ROWID;
CREATE TABLE guide_pages (
  book TEXT NOT NULL, path TEXT NOT NULL, lang TEXT NOT NULL, title TEXT, parent TEXT, position INTEGER,
  icon TEXT, items TEXT NOT NULL, quests TEXT NOT NULL, categories TEXT NOT NULL, author TEXT, date TEXT,
  markdown TEXT NOT NULL, source TEXT NOT NULL, PRIMARY KEY (book, path, lang)
) STRICT, WITHOUT ROWID;
CREATE TABLE guide_redirects (
  title TEXT PRIMARY KEY, book TEXT NOT NULL, path TEXT NOT NULL, fragment TEXT
) STRICT, WITHOUT ROWID;
`

export const IMAGES_DDL = `
PRAGMA application_id = ${ALMANAC_APP_ID};
PRAGMA user_version = 1;
CREATE TABLE dataset (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
CREATE TABLE images (sha256 TEXT PRIMARY KEY, png BLOB NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL) STRICT, WITHOUT ROWID;
CREATE TABLE icons (kind TEXT NOT NULL, key TEXT NOT NULL, image TEXT NOT NULL REFERENCES images (sha256), PRIMARY KEY (kind, key)) STRICT, WITHOUT ROWID;
CREATE TABLE icon_gaps (kind TEXT NOT NULL, key TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY (kind, key)) STRICT, WITHOUT ROWID;
CREATE TABLE block_textures (texture TEXT PRIMARY KEY, image TEXT NOT NULL REFERENCES images (sha256), frames INTEGER NOT NULL DEFAULT 1) STRICT, WITHOUT ROWID;
`

type Value = string | number | Buffer | null
type Row = Record<string, unknown>

/** One row, also for a table with some of its columns named. Returns its rowid. */
export function insert(db: DatabaseSync, table: string, ...row: Value[]): number {
  return Number(db.prepare(`INSERT INTO ${table} VALUES (${row.map(() => '?').join(', ')})`).run(...row).lastInsertRowid)
}

const ANY_META = 32767
const CRAFTING = 'minecraft:crafting'

/**
 * The rows a test gives, each a plain object:
 * - items: {id, meta, name, en?, ores?, variants?}. `name` alone is the item's only name; with `en` it is the Chinese
 *   one. `variants` is how many differently named stacks with attached data the item has.
 * - handlers: {key, name?, mod?, machines?: [{id, meta}], grid?, read?}: a recipe page. `read: 'gregtech'` is a page
 *   read from GregTech's recipe tables; a key like `minecraft:crafting` a registry's own page; any other key the class
 *   of an NEI page.
 * - recipes: {h, in, out, fin?, fout?, other?, eut?, ticks?, special?, fake?, hidden?, extra?, key?, natural?, width?,
 *   height?}. `h` names the page; `in` and `out` hold items ({id, meta, n}), ore dictionary names ({ore, n, any}) and
 *   choices ({n, any}); `fin` and `fout` fluids ({f, name, mb, alt?}). `g` is an ingredient's cell in the 3-wide grid,
 *   `n: 0` one that is not consumed, `chance` a probability from 0 to 1. An entry that is not an object takes a
 *   number and leaves no recipe.
 * - quests and questLines: as QuestBook holds them ({id, name, en?, desc, descEn?, pre, tasks, rewards, …} and
 *   {id, name, en?, desc, descEn?, quests}).
 * - guide: a GuidePage per row. tooltips: {id, meta, tip?, shift?, ctrl?}. carving: a CarvingGroup per row.
 * - structures: {id, meta, name, tiers, maxTier, size, controller, palette: [{id, meta, name?}], runs, info?,
 *   structureInfo?}. blocks: a BlockColor per row.
 * - dataset: rows of the dataset table, over the ones every fixture has.
 */
export type PackdataFixture = Partial<Record<'items' | 'handlers' | 'recipes' | 'quests' | 'questLines' | 'guide' | 'guideRedirects' | 'tooltips' | 'structures' | 'carving' | 'blocks', readonly unknown[]>> & {
  dataset?: Readonly<Record<string, string>>
}

const isRow = (v: unknown): v is Row => typeof v === 'object' && v !== null && !Array.isArray(v)
const rowsOf = (v: unknown): Row[] => (Array.isArray(v) ? v.filter(isRow) : [])
const text = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null)
const whole = (v: unknown): number | null => (typeof v === 'number' ? v : null)
const json = (v: unknown): string | null => (v === undefined || v === null ? null : JSON.stringify(v))
const rgb = (v: unknown): number | null => (Array.isArray(v) && v.length === 3 ? (Number(v[0]) << 16) | (Number(v[1]) << 8) | Number(v[2]) : null)
const sha256 = (data: Buffer | string): string => crypto.createHash('sha256').update(data).digest('hex')

/** Writes rows into dir's data.sqlite, which is made when it is not there, and returns dir. */
export function writePackdata(dir: string, rows: PackdataFixture): string {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'data.sqlite')
  const fresh = !fs.existsSync(file)
  const db = new DatabaseSync(file)
  if (fresh) db.exec(DATA_DDL)
  db.exec('BEGIN')
  const one = (sql: string, ...params: Value[]): Row | undefined => db.prepare(sql).get(...params) as Row | undefined
  const put = (table: string, ...row: Value[]): void => {
    db.prepare(`INSERT OR IGNORE INTO ${table} VALUES (${row.map(() => '?').join(', ')})`).run(...row)
  }
  for (const [key, value] of Object.entries({ ...(fresh ? { release: 'fixture', build_key: 'fixture-build', content_hash: 'fixture-content', languages: '["en_US","zh_CN"]' } : {}), ...rows.dataset })) {
    db.prepare('INSERT OR REPLACE INTO dataset VALUES (?, ?)').run(key, value)
  }

  const subject = (kind: string, key: string): number => {
    const known = one('SELECT id FROM subjects WHERE kind = ? AND key = ?', kind, key)
    return known ? Number(known.id) : insert(db, 'subjects', null, kind, key)
  }
  /** `name` alone is the only name; with `en` it is the Chinese one. */
  const name = (id: number, own: unknown, en?: unknown): void => {
    if (text(en) !== null) {
      put('names', id, 'en_US', text(en), 'fixture')
      if (text(own) !== null) put('names', id, 'zh_CN', text(own), 'fixture')
    } else if (text(own) !== null) put('names', id, 'en_US', text(own), 'fixture')
  }
  const itemKey = (id: string, meta: unknown): string => `${id}@${whole(meta) ?? 0}`
  const itemSubject = (id: string, meta: unknown): number => subject('item', itemKey(id, meta))
  /** The item with a row in the item table. */
  const item = (id: string, meta: unknown): number => {
    const at = itemSubject(id, meta)
    const next = Number(one('SELECT COUNT(*) AS n FROM items')?.n ?? 0)
    put('items', at, id, whole(meta) ?? 0, id.split(':')[0] ?? null, 1, next, 64, 0, null)
    return at
  }
  const ore = (oreName: string, members: unknown): number => {
    const at = subject('ore', oreName)
    for (const m of Array.isArray(members) ? members : []) if (Array.isArray(m)) put('ore_members', at, String(m[0]), whole(m[1]) ?? 0)
    return at
  }
  const fluid = (f: string, shown?: unknown): number => {
    const at = subject('fluid', f)
    put('fluids', at, null, 300, 1000, 1000, 0, 0, null, null)
    name(at, shown)
    return at
  }
  const choice = (members: readonly { subject: number; amount: number | null }[]): number => {
    const at = subject('choice', sha256(JSON.stringify(members)).slice(0, 16))
    members.forEach((m, n) => put('choice_members', at, n, m.subject, m.amount))
    return at
  }

  for (const row of rowsOf(rows.items)) {
    if (typeof row.id !== 'string') continue
    const at = item(row.id, row.meta)
    name(at, row.name, row.en)
    for (const oreName of Array.isArray(row.ores) ? row.ores : []) ore(String(oreName), [[row.id, row.meta]])
    for (let n = 0; n < (whole(row.variants) ?? 0); n++) {
      const stack = subject('stack', `${itemKey(row.id, row.meta)}#${String(n).padStart(16, '0')}`)
      put('stacks', stack, at, JSON.stringify({ variant: { int: n } }))
      name(stack, `${text(row.name) ?? row.id} ${n + 1}`)
    }
  }

  const category = (key: string, row: Row = {}): number => {
    const known = one('SELECT subject FROM categories WHERE native = ?', key)
    if (known) return Number(known.subject)
    const gregtech = row.read === 'gregtech'
    const family = gregtech ? 'gregtech' : /^[a-z0-9_]+:[a-z0-9_/]+$/.test(key) ? key.split(':')[1]! : 'nei'
    const at = subject('category', family === 'nei' ? `nei:${key}` : key)
    insert(db, 'categories', at, key, gregtech ? 'gregtech' : family === 'nei' ? 'nei' : 'registry', family, text(row.mod), family === 'nei' ? key : null, row.grid ? 1 : 0, 'all', 0, 0)
    name(at, row.name)
    rowsOf(row.machines).forEach((m, n) => put('category_machines', at, item(String(m.id), m.meta), n, 0))
    return at
  }
  for (const row of rowsOf(rows.handlers)) if (typeof row.key === 'string') category(row.key, row)

  const firstRecipe = Number(one('SELECT COALESCE(MAX(id) + 1, 0) AS n FROM recipes')?.n ?? 0)
  ;(rows.recipes ?? []).forEach((raw, index) => {
    if (!isRow(raw) || typeof raw.h !== 'string') return
    const id = firstRecipe + index
    const page = category(raw.h)
    const grid = one('SELECT grid FROM categories WHERE subject = ?', page)?.grid === 1
    const inputs = rowsOf(raw.in)
    const cells = inputs.map((slot) => whole(slot.g))
    const shaped = grid && cells.some((g) => g !== null)
    const width = whole(raw.width) ?? (shaped && raw.h === CRAFTING ? 3 : null)
    const height = whole(raw.height) ?? (width !== null && shaped ? Math.floor(Math.max(...cells.map((g) => g ?? 0)) / 3) + 1 : null)
    insert(db, 'recipes', id, text(raw.key) ?? `fixture:${id}`, page, text(raw.natural), whole(raw.eut), whole(raw.ticks), whole(raw.special), width, height, 1, raw.fake === true ? 1 : 0, raw.hidden === true ? 1 : 0, json(raw.extra))
    db.prepare('UPDATE categories SET recipes = recipes + 1 WHERE subject = ?').run(page)
    const place = (side: string, slot: number, at: number, amount: number, opts: { consumed?: boolean; chance?: unknown; nbt?: unknown } = {}): void => {
      const chance = typeof opts.chance === 'number' ? Math.round(opts.chance * 10000) : null
      insert(db, 'slots', id, side, slot, at, amount, opts.consumed === false ? 0 : 1, chance, json(opts.nbt))
    }
    /** What an item slot holds: an item, an ore dictionary name, or a choice between items. */
    const held = (slot: Row): number | undefined => {
      if (typeof slot.ore === 'string') return ore(slot.ore, slot.any)
      if (typeof slot.id === 'string') return itemSubject(slot.id, slot.meta)
      const members = (Array.isArray(slot.any) ? slot.any : []).filter(Array.isArray).map((m) => ({ subject: itemSubject(String(m[0]), m[1]), amount: null }))
      return members.length > 0 ? choice(members) : undefined
    }
    const amount = (slot: Row): number => whole(slot.n) ?? 1
    let at = 0
    inputs.forEach((slot, n) => {
      const what = held(slot)
      if (what === undefined) return
      const consumed = amount(slot) !== 0
      place('in', shaped ? (cells[n] ?? at) : at, what, consumed ? amount(slot) : 1, { consumed, nbt: slot.nbt })
      at++
    })
    const fluids = (side: string, list: unknown, from: number): void => {
      rowsOf(list).forEach((f, n) => {
        if (typeof f.f !== 'string') return
        const own = fluid(f.f, f.name)
        const alt = rowsOf(f.alt).map((a) => ({ subject: fluid(String(a.f), a.name), amount: whole(a.mb) }))
        place(side, from + n, alt.length > 1 ? choice(alt) : own, whole(f.mb) ?? 1, { chance: f.chance })
      })
    }
    fluids('in', raw.fin, 100)
    rowsOf(raw.out).forEach((slot, n) => {
      const what = held(slot)
      if (what !== undefined) place('out', n, what, amount(slot), { chance: slot.chance, nbt: slot.nbt })
    })
    fluids('out', raw.fout, 100)
    rowsOf(raw.other).forEach((slot, n) => {
      const what = held(slot)
      if (what !== undefined) place('other', n, what, amount(slot), { chance: slot.chance })
    })
  })

  for (const row of rowsOf(rows.tooltips)) {
    if (typeof row.id !== 'string') continue
    const at = itemSubject(row.id, row.meta)
    for (const [mode, field] of [['plain', 'tip'], ['shift', 'shift'], ['ctrl', 'ctrl']] as const) {
      if (Array.isArray(row[field])) put('tooltips', at, 'en_US', mode, JSON.stringify(row[field]))
    }
  }

  for (const row of rowsOf(rows.structures)) {
    if (typeof row.id !== 'string') continue
    const at = item(row.id, row.meta)
    name(at, row.name)
    const palette = rowsOf(row.palette).map((p) => {
      if (typeof p.name === 'string') name(item(String(p.id), p.meta), p.name)
      return { item: itemKey(String(p.id), p.meta) }
    })
    put('structures', at, JSON.stringify(row.tiers), whole(row.maxTier) ?? 0, JSON.stringify(row.size), JSON.stringify(row.controller), 'south', JSON.stringify(palette), JSON.stringify(row.runs))
    if (Array.isArray(row.info) && row.info.length > 0) put('tooltips', at, 'en_US', 'plain', JSON.stringify(row.info))
    if (Array.isArray(row.structureInfo) && row.structureInfo.length > 0) put('tooltips', at, 'en_US', 'shift', JSON.stringify(row.structureInfo))
  }

  for (const row of rowsOf(rows.carving)) {
    if (typeof row.group !== 'string') continue
    put('carving_groups', row.group, text(row.ore))
    for (const v of rowsOf(row.variants)) {
      const at = itemSubject(String(v.id), v.meta)
      name(at, v.name)
      put('carving_members', row.group, at)
    }
  }

  for (const row of rowsOf(rows.blocks)) {
    if (typeof row.id !== 'string') continue
    const at = item(row.id, row.meta)
    name(at, row.name, row.en)
    put('blocks', at, rgb(row.color) ?? 0, rgb(row.top), 0, 0, text(row.tex) ?? '', text(row.texTop))
  }

  /** A quest's or a chapter's texts: the Chinese ones, with the English ones beside them when the row has any. */
  const texts = (table: string, id: string, row: Row): void => {
    const [title, description] = [text(row.name) ?? id, typeof row.desc === 'string' ? row.desc : '']
    if (row.en === undefined && row.descEn === undefined) return put(table, id, 'en_US', title, description, 'fixture')
    put(table, id, 'zh_CN', title, description, 'fixture')
    put(table, id, 'en_US', text(row.en) ?? title, typeof row.descEn === 'string' ? row.descEn : description, 'fixture')
  }
  const questItems = (table: string, quest: string, owner: number, list: unknown, fluidsWanted: unknown = []): void => {
    let slot = 0
    for (const wanted of rowsOf(list)) put(table, quest, owner, slot++, itemSubject(String(wanted.id), wanted.meta ?? ANY_META), whole(wanted.count) ?? 1, text(wanted.ore), json(wanted.nbt))
    for (const wanted of rowsOf(fluidsWanted)) put(table, quest, owner, slot++, fluid(String(wanted.fluid)), whole(wanted.mb) ?? 1, null, null)
  }
  const flag = (v: unknown): number => (v === true ? 1 : 0)
  for (const row of rowsOf(rows.quests)) {
    const id = String(row.id)
    put('quests', id, flag(row.main), text(row.visibility), text(row.logic) ?? 'AND', text(row.taskLogic) ?? 'AND', whole(row.repeat), flag(row.autoClaim), null)
    texts('quest_text', id, row)
    ;(Array.isArray(row.pre) ? row.pre : []).forEach((pre, n) => put('quest_prerequisites', id, n, String(pre)))
    rowsOf(row.tasks).forEach((task, n) => {
      put('quest_tasks', id, n, `bq_standard:${String(task.type)}`, typeof task.consume === 'boolean' ? flag(task.consume) : null, flag(task.anyOne), flag(task.ignoreNBT), json(task.allow), text(task.target), whole(task.count), whole(task.range), json(task.location))
      questItems('quest_task_items', id, n, task.items, task.fluids)
    })
    rowsOf(row.rewards).forEach((reward, n) => {
      put('quest_rewards', id, n, `bq_standard:${String(reward.type)}`, text(reward.quest), whole(reward.amount), reward.amount === undefined ? null : flag(reward.levels))
      questItems('quest_reward_items', id, n, reward.items)
    })
  }
  const firstLine = Number(one('SELECT COUNT(*) AS n FROM quest_lines')?.n ?? 0)
  rowsOf(rows.questLines).forEach((row, n) => {
    const id = String(row.id)
    put('quest_lines', id, firstLine + n, null, null)
    texts('quest_line_text', id, row)
    ;(Array.isArray(row.quests) ? row.quests : []).forEach((quest, at) => put('quest_line_members', id, String(quest), at, at * 24, 0))
  })

  for (const row of rowsOf(rows.guide)) {
    put('guide_pages', String(row.book), String(row.path), String(row.lang), text(row.title), text(row.parent), whole(row.position), json(row.icon), JSON.stringify(row.items ?? []), JSON.stringify(row.quests ?? []), JSON.stringify(row.categories ?? []), text(row.author), text(row.date), String(row.text ?? ''), text(row.source) ?? 'fixture')
  }
  for (const row of rowsOf(rows.guideRedirects)) {
    put('guide_redirects', String(row.title), String(row.book), String(row.path), text(row.fragment))
  }

  db.exec('COMMIT')
  db.close()
  return dir
}

export interface ImagesFixture {
  /** Block textures by name: PNG files. */
  textures?: Readonly<Record<string, Buffer>>
  /** Item icons by `<id>@<meta>`, and fluid icons by registry name: PNG files. */
  icons?: Readonly<Record<string, Buffer>>
  fluidIcons?: Readonly<Record<string, Buffer>>
  dataset?: Readonly<Record<string, string>>
}

/** Writes pictures into dir's images.sqlite, which is made when it is not there, and returns dir. */
export function writeImages(dir: string, images: ImagesFixture): string {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'images.sqlite')
  const fresh = !fs.existsSync(file)
  const db = new DatabaseSync(file)
  if (fresh) db.exec(IMAGES_DDL)
  db.exec('BEGIN')
  for (const [key, value] of Object.entries({ ...(fresh ? { content_hash: 'fixture-images' } : {}), ...images.dataset })) {
    db.prepare('INSERT OR REPLACE INTO dataset VALUES (?, ?)').run(key, value)
  }
  const image = (png: Buffer): string => {
    const sha = sha256(png)
    db.prepare('INSERT OR IGNORE INTO images VALUES (?, ?, ?, ?)').run(sha, png, png.readUInt32BE(16), png.readUInt32BE(20))
    return sha
  }
  for (const [texture, png] of Object.entries(images.textures ?? {})) db.prepare('INSERT OR REPLACE INTO block_textures VALUES (?, ?, 1)').run(texture, image(png))
  for (const [key, png] of Object.entries(images.icons ?? {})) db.prepare('INSERT OR REPLACE INTO icons VALUES (?, ?, ?)').run('item', key, image(png))
  for (const [key, png] of Object.entries(images.fluidIcons ?? {})) db.prepare('INSERT OR REPLACE INTO icons VALUES (?, ?, ?)').run('fluid', key, image(png))
  db.exec('COMMIT')
  db.close()
  return dir
}
