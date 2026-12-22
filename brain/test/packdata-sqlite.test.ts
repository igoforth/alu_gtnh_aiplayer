// SQLite-backed PackData loader tests using small synthetic SQLite databases built programmatically.
// Covers header validation, all domains, optional tables (M8/M9), recipes.extra & NBT, images.sqlite, close(),
// and planner integration (recipeKey, fusion_threshold, GLASS/cleanroom/SIEVERT, provenance checks).

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, it } from 'vitest'
import { DesignWorkspace } from '../src/design/index.ts'
import { loadItemIcons, itemIconsStillValid } from '../src/packdata/icons.ts'
import { loadPackData } from '../src/packdata/index.ts'
import { decodePngTopTile, encodeRgbaPng } from '../src/packdata/png.ts'
import { ALMANAC_APP_ID, openAlmanacDb, splitItemKey } from '../src/packdata/sqlite.ts'
import { VENDING_HANDLER } from '../src/packdata/recipes.ts'
import { describeRecipes, portHandle, prepareProject } from '../src/planner/adapter.ts'
import type { DescribedRecipe, FactoryProject } from '../src/planner/model.ts'
import { namer, processPlan, recipeData, recipeLine } from '../src/tools/recipe-book.ts'
import { tmpDir } from './helpers.ts'

const DATA_DDL = `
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
CREATE VIRTUAL TABLE search USING fts5 (name, kind UNINDEXED, key UNINDEXED, lang UNINDEXED, tokenize = 'trigram');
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
`

const IMAGES_DDL = `
PRAGMA application_id = ${ALMANAC_APP_ID};
PRAGMA user_version = 1;
CREATE TABLE dataset (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT, WITHOUT ROWID;
CREATE TABLE images (sha256 TEXT PRIMARY KEY, png BLOB NOT NULL, width INTEGER NOT NULL, height INTEGER NOT NULL) STRICT, WITHOUT ROWID;
CREATE TABLE icons (kind TEXT NOT NULL, key TEXT NOT NULL, image TEXT NOT NULL REFERENCES images (sha256), PRIMARY KEY (kind, key)) STRICT, WITHOUT ROWID;
CREATE TABLE icon_gaps (kind TEXT NOT NULL, key TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY (kind, key)) STRICT, WITHOUT ROWID;
CREATE TABLE block_textures (texture TEXT PRIMARY KEY, image TEXT NOT NULL REFERENCES images (sha256), frames INTEGER NOT NULL DEFAULT 1) STRICT, WITHOUT ROWID;
`

function solidPng(w: number, h: number, r: number, g: number, b: number, a = 255): Buffer {
  const rgba = new Uint8Array(w * h * 4)
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = r
    rgba[i * 4 + 1] = g
    rgba[i * 4 + 2] = b
    rgba[i * 4 + 3] = a
  }
  return encodeRgbaPng(w, h, rgba)
}

function sha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function buildSyntheticDb(dir: string, opts: { withZh?: boolean; withImages?: boolean; withCjkFts?: boolean } = {}): void {
  const db = new DatabaseSync(path.join(dir, 'data.sqlite'))
  db.exec(DATA_DDL)
  if (opts.withCjkFts) {
    db.exec("CREATE VIRTUAL TABLE search_cjk USING fts5 (grams, kind UNINDEXED, key UNINDEXED, lang UNINDEXED, tokenize = 'unicode61');")
  }

  const insDataset = db.prepare('INSERT INTO dataset (key, value) VALUES (?, ?)')
  insDataset.run('release', '2.9.3')
  insDataset.run('build_key', 'test-build-key-0123456789abcdef')
  insDataset.run('content_hash', 'test-content-hash-0123456789abcdef')
  insDataset.run('languages', JSON.stringify(opts.withZh ? ['en_US', 'zh_CN'] : ['en_US']))

  const insCol = db.prepare('INSERT INTO collectors VALUES (?, ?, ?, ?, ?, ?)')
  insCol.run('server', 'gregtech-maps', 'complete', 3, 10, '[]')
  insCol.run('client', 'tooltips', 'partial', 1, 5, '["sample note"]')

  let nextId = 1
  const subjects = new Map<string, number>()
  const insSub = db.prepare('INSERT INTO subjects (id, kind, key) VALUES (?, ?, ?)')
  const sub = (kind: string, key: string): number => {
    const k = `${kind}:${key}`
    let id = subjects.get(k)
    if (id === undefined) {
      id = nextId++
      subjects.set(k, id)
      insSub.run(id, kind, key)
    }
    return id
  }

  const insItem = db.prepare('INSERT INTO items VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const insName = db.prepare('INSERT INTO names VALUES (?, ?, ?, ?)')
  const insFts = db.prepare('INSERT INTO search VALUES (?, ?, ?, ?)')
  const addItem = (reg: string, meta: number, en: string, zh?: string, inNei = 1, neiIdx = 0): number => {
    const key = `${reg}@${meta}`
    const id = sub('item', key)
    insItem.run(id, reg, meta, reg.split(':')[0], inNei, inNei ? neiIdx : null, 64, 0, null)
    insName.run(id, 'en_US', en, 'game')
    insFts.run(en, 'item', key, 'en_US')
    if (opts.withZh && zh) {
      insName.run(id, 'zh_CN', zh, 'translations')
      insFts.run(zh, 'item', key, 'zh_CN')
      if (opts.withCjkFts) {
        const grams = [...zh].join(' ')
        db.prepare('INSERT INTO search_cjk VALUES (?, ?, ?, ?)').run(grams, 'item', key, 'zh_CN')
      }
    }
    return id
  }

  const sStone = addItem('minecraft:stone', 0, 'Stone', '石头', 1, 0)
  const sCobble = addItem('minecraft:cobblestone', 0, 'Cobblestone', '圆石', 1, 1)
  const sSand = addItem('minecraft:sand', 0, 'Sand', '沙子', 1, 2)
  const sCircuit = addItem('gregtech:gt.integrated_circuit', 2, 'Programmed Circuit', '编程电路', 1, 3)
  const sMacerator = addItem('gregtech:gt.blockmachines', 301, 'LV Macerator', 'LV 研磨机', 1, 4)
  const sController = addItem('gregtech:gt.blockmachines', 1000, 'Electric Blast Furnace', '电力高炉', 1, 5)
  const sSteel = addItem('gregtech:gt.metaitem.01', 11305, 'Steel Ingot', '钢锭', 1, 6)
  const sPlate = addItem('gregtech:gt.metaitem.01', 17305, 'Steel Plate', '钢板', 1, 7)
  const sCultureBase = addItem('bartworks:BioLabParts', 0, 'Culture', '培养皿', 1, 8)
  const sMarble0 = addItem('chisel:marble', 0, 'Marble', '大理石', 1, 9)
  const sMarble1 = addItem('chisel:marble', 1, 'Pillar Marble', '大理石柱', 1, 10)
  const sReward = addItem('minecraft:bread', 0, 'Bread', '面包', 1, 11)
  addItem('mod:tool', 0, 'Tool', '工具', 1, 13)
  // Any meta of an item is a subject without an items row
  const sWild = sub('item', 'mod:tool@32767')
  const sVendorCoin = addItem('custom:coin', 0, 'Coin', '硬币', 1, 12)

  // Stack subject with identity NBT (culture)
  const sCultureA = sub('stack', 'bartworks:BioLabParts@0#1111111111111111')
  db.prepare('INSERT INTO stacks VALUES (?, ?, ?)').run(sCultureA, sCultureBase, '{"Name":{"str":"Culture Alpha"}}')
  const sCultureB = sub('stack', 'bartworks:BioLabParts@0#2222222222222222')
  db.prepare('INSERT INTO stacks VALUES (?, ?, ?)').run(sCultureB, sCultureBase, '{"Name":{"str":"Culture Beta"}}')

  // Fluids
  const fWater = sub('fluid', 'water')
  db.prepare('INSERT INTO fluids VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(fWater, 'minecraft', 300, 1000, 1000, 0, 0, 0x3366ff, 'fluid.water')
  insName.run(fWater, 'en_US', 'Water', 'game')
  if (opts.withZh) insName.run(fWater, 'zh_CN', '水', 'translations')

  const fPlasma = sub('fluid', 'plasma.helium')
  db.prepare('INSERT INTO fluids VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(fPlasma, 'gregtech', 10000, 100, 100, 15, 1, 0xffffaa, 'fluid.plasma.helium')
  insName.run(fPlasma, 'en_US', 'Helium Plasma', 'game')

  const fMedium = sub('fluid', 'binnie.growthmedium')
  db.prepare('INSERT INTO fluids VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(fMedium, 'bartworks', 300, 1000, 1000, 0, 0, 0x44aa44, 'fluid.growthmedium')
  insName.run(fMedium, 'en_US', 'Growth Medium', 'game')

  // Ore dict
  const oIngotSteel = sub('ore', 'ingotSteel')
  db.prepare('INSERT INTO ore_members VALUES (?, ?, ?)').run(oIngotSteel, 'gregtech:gt.metaitem.01', 11305)

  // Choice
  const chStone = sub('choice', 'aaaa1111bbbb2222')
  db.prepare('INSERT INTO choice_members VALUES (?, ?, ?, ?)').run(chStone, 0, sStone, null)
  db.prepare('INSERT INTO choice_members VALUES (?, ?, ?, ?)').run(chStone, 1, sCobble, null)

  // Categories
  const cMac = sub('category', 'gt:gt.recipe.macerator')
  const cFusion = sub('category', 'gt:gt.recipe.fusionreactor')
  const cVat = sub('category', 'gt:bw.recipe.BacteriaVat')
  const cCraft = sub('category', 'minecraft:crafting')
  const cVending = sub('category', `nei:vendingmachine/${VENDING_HANDLER}`)

  const insCat = db.prepare('INSERT INTO categories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  insCat.run(cMac, 'gt.recipe.macerator', 'registry', 'gregtech', 'gregtech', null, 0, 'registry', 0, 1)
  insCat.run(cFusion, 'gt.recipe.fusionreactor', 'registry', 'gregtech', 'gregtech', null, 0, 'registry', 0, 1)
  insCat.run(cVat, 'bw.recipe.BacteriaVat', 'registry', 'gregtech', 'gregtech', null, 0, 'registry', 1, 1)
  insCat.run(cCraft, 'minecraft:crafting', 'registry', 'crafting', 'minecraft', null, 1, 'registry', 0, 1)
  insCat.run(cVending, 'vendingmachine', 'nei', 'nei', 'vendingmachine', VENDING_HANDLER, 0, 'all', 0, 1)
  db.prepare('INSERT INTO category_machines VALUES (?, ?, ?, ?)').run(cMac, sMacerator, 0, 0)

  const insRec = db.prepare('INSERT INTO recipes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const insSlot = db.prepare('INSERT INTO slots VALUES (?, ?, ?, ?, ?, ?, ?, ?)')

  // Recipe 1: macerator (choice input, non-consumed circuit, chanced output, slot NBT, display_only=1)
  insRec.run(1, 'key-macerator-001', cMac, null, 2, 100, 0, null, null, 1, 1, 0, null)
  insSlot.run(1, 'in', 0, chStone, 1, 1, null, '{"tag":{"str":"sample"}}')
  insSlot.run(1, 'in', 1, sCircuit, 1, 0, null, null)
  insSlot.run(1, 'out', 0, sSand, 2, 1, 2500, null)

  // Recipe 2: fusion reactor with fusion_threshold in extra
  insRec.run(2, 'key-fusion-0001', cFusion, null, 32768, 64, 0, null, null, 1, 0, 0, '{"fusion_threshold":350000000}')
  insSlot.run(2, 'in', 0, fWater, 1000, 1, null, null)
  insSlot.run(2, 'out', 0, fPlasma, 500, 1, null, null)

  // Recipe 3: Bacterial Vat with GLASS + cleanroom + distinct stack NBT
  insRec.run(3, 'key-vat-0000001', cVat, null, 480, 150, 0, null, null, 1, 0, 0, '{"GLASS":4,"cleanroom":1}')
  insSlot.run(3, 'in', 0, sCultureA, 1, 0, null, null)
  insSlot.run(3, 'in', 1, fWater, 100, 1, null, null)
  insSlot.run(3, 'out', 0, fMedium, 100, 1, null, null)

  // Recipe 4: shaped crafting using ore dict
  insRec.run(4, 'key-craft-00001', cCraft, null, null, null, null, 2, 2, 1, 0, 0, null)
  insSlot.run(4, 'in', 0, oIngotSteel, 1, 1, null, null)
  insSlot.run(4, 'out', 0, sPlate, 1, 1, null, null)

  // Recipe 5: vending machine using side='other' as output
  insRec.run(5, 'key-vendor-0001', cVending, null, null, null, null, null, null, 1, 0, 0, null)
  insSlot.run(5, 'in', 0, sVendorCoin, 1, 1, null, null)
  insSlot.run(5, 'other', 0, sReward, 4, 1, null, null)

  // Recipe 6: second culture stack NBT to verify non-merging
  insRec.run(6, 'key-vat-0000002', cVat, null, 480, 150, 0, null, null, 1, 0, 0, '{"GLASS":5}')
  insSlot.run(6, 'in', 0, sCultureB, 1, 0, null, null)
  insSlot.run(6, 'out', 0, fMedium, 100, 1, null, null)
  void sSteel

  // Recipe 7: hidden recipe, reachable by ref and key only
  insRec.run(7, 'key-hidden-0001', cMac, null, 2, 100, 0, null, null, 1, 0, 1, null)
  insSlot.run(7, 'in', 0, sStone, 1, 1, null, null)
  insSlot.run(7, 'in', 1, fWater, 10, 1, null, null)
  insSlot.run(7, 'out', 0, sSand, 1, 1, null, null)

  // Recipe 8: fluid choice, one member with its own amount and one with the slot's
  const chFluid = sub('choice', 'cccc3333dddd4444')
  db.prepare('INSERT INTO choice_members VALUES (?, ?, ?, ?)').run(chFluid, 0, fMedium, 72)
  db.prepare('INSERT INTO choice_members VALUES (?, ?, ?, ?)').run(chFluid, 1, fWater, null)
  insRec.run(8, 'key-solder-0001', cMac, null, 2, 100, 0, null, null, 1, 0, 0, null)
  insSlot.run(8, 'in', 0, sSteel, 1, 1, null, null)
  insSlot.run(8, 'in', 1, chFluid, 144, 1, null, null)
  insSlot.run(8, 'out', 0, sPlate, 1, 1, null, null)

  // Recipe 9: a product slot with two items; 10: one item of any meta; 11: the ingredient's own choice as the product
  const chOre = sub('choice', 'eeee5555ffff6666')
  db.prepare('INSERT INTO choice_members VALUES (?, ?, ?, ?)').run(chOre, 0, sMarble0, null)
  db.prepare('INSERT INTO choice_members VALUES (?, ?, ?, ?)').run(chOre, 1, sMarble1, null)
  insRec.run(9, 'key-choice-0001', cCraft, null, null, null, null, 1, 1, 1, 0, 0, null)
  insSlot.run(9, 'in', 0, sSand, 1, 1, null, null)
  insSlot.run(9, 'in', 1, sWild, 1, 0, null, null)
  insSlot.run(9, 'out', 0, chOre, 1, 1, null, null)
  const chWild = sub('choice', '1212121234343434')
  db.prepare('INSERT INTO choice_members VALUES (?, ?, ?, ?)').run(chWild, 0, sWild, null)
  insRec.run(10, 'key-wild-000001', cCraft, null, null, null, null, 1, 1, 1, 0, 0, null)
  insSlot.run(10, 'in', 0, sSand, 1, 1, null, null)
  insSlot.run(10, 'out', 0, chWild, 1, 1, null, null)
  const chCulture = sub('choice', '5656565678787878')
  db.prepare('INSERT INTO choice_members VALUES (?, ?, ?, ?)').run(chCulture, 0, sCultureA, null)
  db.prepare('INSERT INTO choice_members VALUES (?, ?, ?, ?)').run(chCulture, 1, sCultureB, null)
  insRec.run(11, 'key-same-000001', cVat, null, 480, 150, 0, null, null, 1, 0, 0, null)
  insSlot.run(11, 'in', 0, chCulture, 1, 1, null, null)
  insSlot.run(11, 'out', 0, chCulture, 1, 1, null, null)

  // Blocks
  const insBlock = db.prepare('INSERT INTO blocks VALUES (?, ?, ?, ?, ?, ?, ?)')
  insBlock.run(sStone, 0x808080, null, 0, 0, 'minecraft:stone', null)
  insBlock.run(sCobble, 0x777777, 0x999999, 0, 0, 'minecraft:cobblestone', 'minecraft:stone')

  // Structures
  db.prepare('INSERT INTO structures VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
    sController,
    '[1]',
    3,
    '[2,2,1]',
    '[0,0,0]',
    'south',
    JSON.stringify([{ block: 'minecraft:air@0', item: null }, { block: 'minecraft:stone@0', item: 'minecraft:stone@0' }]),
    '[1,3,0,1]',
  )
  // Tooltips (with a UI-only line that TooltipTable filters out, plus shift & ctrl)
  const insTip = db.prepare('INSERT INTO tooltips VALUES (?, ?, ?, ?)')
  insTip.run(sController, 'en_US', 'plain', JSON.stringify(['Controller info', '长按 [G] 打开指南']))
  insTip.run(sController, 'en_US', 'shift', JSON.stringify(['Structure: 2x2x1']))
  insTip.run(sController, 'en_US', 'ctrl', JSON.stringify(['Ctrl details']))

  // Carving
  db.prepare('INSERT INTO carving_groups VALUES (?, ?)').run('marble', 'blockMarble')
  db.prepare('INSERT INTO carving_members VALUES (?, ?)').run('marble', sMarble0)
  db.prepare('INSERT INTO carving_members VALUES (?, ?)').run('marble', sMarble1)

  // Quests
  db.prepare('INSERT INTO quest_lines VALUES (?, ?, ?, ?)').run('1', 0, 'NORMAL', sStone)
  db.prepare('INSERT INTO quest_line_text VALUES (?, ?, ?, ?, ?)').run('1', 'en_US', 'Chapter One', 'Begin here', 'pack')
  if (opts.withZh) db.prepare('INSERT INTO quest_line_text VALUES (?, ?, ?, ?, ?)').run('1', 'zh_CN', '第一章', '从这里开始', 'translations')
  db.prepare('INSERT INTO quests VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('a', 1, 'NORMAL', 'AND', 'AND', null, 0, sStone)
  db.prepare('INSERT INTO quest_text VALUES (?, ?, ?, ?, ?)').run('a', 'en_US', 'First Quest', 'Mine stone', 'pack')
  if (opts.withZh) db.prepare('INSERT INTO quest_text VALUES (?, ?, ?, ?, ?)').run('a', 'zh_CN', '首个任务', '挖石头', 'translations')
  db.prepare('INSERT INTO quest_line_members VALUES (?, ?, ?, ?, ?)').run('1', 'a', 0, 0, 0)
  db.prepare('INSERT INTO quest_tasks VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('a', 0, 'bq_standard:retrieval', 0, 0, 0, null, null, null, null, null)
  db.prepare('INSERT INTO quest_task_items VALUES (?, ?, ?, ?, ?, ?, ?)').run('a', 0, 0, sStone, 4, null, null)
  db.prepare('INSERT INTO quest_task_items VALUES (?, ?, ?, ?, ?, ?, ?)').run('a', 0, 1, fWater, 1000, null, null)
  db.prepare('INSERT INTO quest_rewards VALUES (?, ?, ?, ?, ?, ?)').run('a', 0, 'bq_standard:item', null, null, null)
  db.prepare('INSERT INTO quest_reward_items VALUES (?, ?, ?, ?, ?, ?, ?)').run('a', 0, 0, sReward, 2, null, null)

  // Guide
  db.prepare('INSERT INTO guide_pages VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'gtnh', 'index.md', 'en_US', 'Welcome', null, 0, null,
    JSON.stringify([{ id: 'minecraft:stone', meta: 0 }]), '[]', '[]', 'Author', '2026-01-01',
    '# Welcome\n\nSee <ItemLink id="minecraft:stone:0" />.', 'pack',
  )
  db.close()

  if (opts.withImages) {
    const img = new DatabaseSync(path.join(dir, 'images.sqlite'))
    img.exec(IMAGES_DDL)
    img.prepare('INSERT INTO dataset VALUES (?, ?)').run('content_hash', 'img-hash-v1')
    const stonePng = solidPng(32, 32, 128, 128, 128)
    const cobblePng = solidPng(32, 32, 90, 90, 90)
    // Animated 16x32 vertical strip (2 frames): frame 0 red, frame 1 green.
    const animRgba = new Uint8Array(16 * 32 * 4)
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 16; x++) {
        const i = (y * 16 + x) * 4
        animRgba[i] = y < 16 ? 255 : 0
        animRgba[i + 1] = y < 16 ? 0 : 255
        animRgba[i + 3] = 255
      }
    }
    const animPng = encodeRgbaPng(16, 32, animRgba)
    const stoneTile = solidPng(16, 16, 120, 120, 120)
    const insImg = img.prepare('INSERT OR IGNORE INTO images VALUES (?, ?, ?, ?)')
    for (const [buf, w, h] of [[stonePng, 32, 32], [cobblePng, 32, 32], [animPng, 16, 32], [stoneTile, 16, 16]] as const) {
      insImg.run(sha256(buf), buf, w, h)
    }
    img.prepare('INSERT INTO icons VALUES (?, ?, ?)').run('item', 'minecraft:stone@0', sha256(stonePng))
    img.prepare('INSERT INTO icons VALUES (?, ?, ?)').run('item', 'minecraft:cobblestone@0', sha256(cobblePng))
    img.prepare('INSERT INTO icons VALUES (?, ?, ?)').run('item', 'mod:tool@32767', sha256(stonePng))
    img.prepare('INSERT INTO icons VALUES (?, ?, ?)').run('stack', 'TConstruct:pickaxe@0#aaaa1111bbbb2222', sha256(cobblePng))
    img.prepare('INSERT INTO icons VALUES (?, ?, ?)').run('stack', 'TConstruct:pickaxe@0#cccc3333dddd4444', sha256(stonePng))
    img.prepare('INSERT INTO icons VALUES (?, ?, ?)').run('stack', 'minecraft:stone@0#eeee5555ffff6666', sha256(cobblePng))
    img.prepare('INSERT INTO block_textures VALUES (?, ?, ?)').run('minecraft:stone', sha256(stoneTile), 1)
    img.prepare('INSERT INTO block_textures VALUES (?, ?, ?)').run('minecraft:cobblestone', sha256(animPng), 2)
    img.close()
  }
}

describe('SQLite PackData loader', () => {
  it('validates application_id and user_version strictly', (t) => {
    const tmp = tmpDir('sqlite-hdr-')
    t.onTestFinished(tmp.cleanup)

    const badApp = path.join(tmp.dir, 'bad-app.sqlite')
    const d1 = new DatabaseSync(badApp)
    d1.exec('PRAGMA application_id = 12345; PRAGMA user_version = 1;')
    d1.close()
    assert.throws(() => openAlmanacDb(badApp), /application_id/)

    const badVer = path.join(tmp.dir, 'bad-ver.sqlite')
    const d2 = new DatabaseSync(badVer)
    d2.exec(`PRAGMA application_id = ${ALMANAC_APP_ID}; PRAGMA user_version = 99;`)
    d2.close()
    assert.throws(() => openAlmanacDb(badVer), /user_version/)

    const badDir = path.join(tmp.dir, 'bad-dir')
    fs.mkdirSync(badDir)
    fs.copyFileSync(badApp, path.join(badDir, 'data.sqlite'))
    const logs: string[] = []
    const loaded = loadPackData(badDir, (m) => logs.push(m))
    assert.equal(loaded.recipes, undefined)
    assert.match(logs.join('\n'), /application_id/)
  })

  it('loads all domains, handles missing optional M8/M9 tables, and closes cleanly', (t) => {
    const tmp = tmpDir('sqlite-all-')
    t.onTestFinished(tmp.cleanup)
    buildSyntheticDb(tmp.dir, { withImages: true })

    const logs: string[] = []
    const data = loadPackData(tmp.dir, (m) => logs.push(m))
    try {
      assert.equal(data.source, 'sqlite')
      assert.equal(data.datasetInfo?.release, '2.9.3')
      assert.match(logs.join('\n'), /release 2\.9\.3/)
      assert.match(logs.join('\n'), /client\/tooltips=partial/)
      assert.match(logs.join('\n'), /Truncated recipe categories \(1\): bw\.recipe\.BacteriaVat/)

      // Items + FTS5 search
      assert.ok(data.items)
      assert.equal(data.items.get('minecraft:stone', 0)?.name, 'Stone')
      assert.equal(data.items.get('minecraft:stone', 0)?.en, undefined)
      assert.deepEqual(data.items.get('gregtech:gt.metaitem.01', 11305)?.ores, ['ingotSteel'])
      const searchHits = data.items.search('Steel Plate')
      assert.equal(searchHits.hits[0]?.id, 'gregtech:gt.metaitem.01')

      // Fluids
      assert.equal(data.fluids?.get('water')?.name, 'Water')
      assert.equal(data.fluids?.get('plasma.helium')?.name, 'Helium Plasma')

      // Blocks
      assert.ok(data.blocks)
      const stoneBlock = data.blocks.find((b) => b.id === 'minecraft:stone' && b.meta === 0)
      assert.deepEqual(stoneBlock?.color, [0x80, 0x80, 0x80])
      const cobbleBlock = data.blocks.find((b) => b.id === 'minecraft:cobblestone' && b.meta === 0)
      assert.deepEqual(cobbleBlock?.top, [0x99, 0x99, 0x99])
      assert.equal(cobbleBlock?.texTop, 'minecraft:stone')

      // Structures + tooltips
      const ebf = data.structures?.get('gregtech:gt.blockmachines', 1000)
      assert.ok(ebf)
      assert.equal(ebf.name, 'Electric Blast Furnace')
      assert.deepEqual(ebf.info, ['Controller info', '长按 [G] 打开指南'])
      assert.deepEqual(ebf.structureInfo, ['Structure: 2x2x1'])
      const tip = data.tooltips?.get('gregtech:gt.blockmachines', 1000)
      assert.deepEqual(tip?.tip, ['Controller info'])
      assert.deepEqual(tip?.shift, ['Structure: 2x2x1'])
      assert.deepEqual(tip?.ctrl, ['Ctrl details'])

      // Carving
      assert.equal(data.carving?.between({ id: 'chisel:marble', meta: 0 }, { id: 'chisel:marble', meta: 1 })?.group, 'marble')

      // Quests (bq_standard: prefix stripped, fluids split from items)
      const q = data.quests?.get('a')
      assert.ok(q)
      assert.equal(q.name, 'First Quest')
      assert.equal(q.tasks[0]?.type, 'retrieval')
      assert.equal(q.tasks[0]?.consume, false)
      assert.deepEqual(q.tasks[0]?.items, [{ id: 'minecraft:stone', meta: 0, count: 4 }])
      assert.deepEqual(q.tasks[0]?.fluids, [{ fluid: 'water', mb: 1000 }])
      assert.equal(q.rewards[0]?.type, 'item')

      // Guide
      const page = data.guide?.get('gtnh:index.md')
      assert.ok(page)
      assert.match(data.guide!.render(page).text, /Stone \[minecraft:stone\/0\]/)

      // Recipes: choice, non-consumed, chance, slot NBT, display_only, hidden, vending, ore
      const recipes = data.recipes!
      assert.equal(recipes.isSqlite, true)
      assert.equal(recipes.size, 10)
      assert.equal(recipes.fake, 1)
      assert.equal(recipes.isSourceCurrent(), true)
      assert.equal(recipes.refOfKey('key-macerator-001'), 1)

      const mac = recipes.getByKey('key-macerator-001')!
      assert.equal(mac.fake, true)
      assert.equal(mac.in[0]?.kind, 'any')
      assert.equal(mac.in[1]?.kind === 'item' ? mac.in[1].n : -1, 0)
      assert.equal(mac.out[0]?.chance, 0.25)

      // usesOf traverses choice_members and ore_members and stacks
      assert.ok(recipes.usesOf('minecraft:stone', 0).includes(1))
      assert.ok(recipes.usesOf('minecraft:cobblestone', 0).includes(1))
      assert.ok(recipes.usesOf('gregtech:gt.metaitem.01', 11305, ['ingotSteel']).includes(4))
      assert.ok(recipes.usesOf('bartworks:BioLabParts', 0).includes(3))
      assert.ok(recipes.usesOf('bartworks:BioLabParts', 0).includes(6))
      assert.ok(recipes.makesOf('minecraft:sand', 0).includes(1))
      // Vending machine uses side='other' as output
      assert.ok(recipes.makesOf('minecraft:bread', 0).includes(5))
      // Hidden recipes stay out of every lookup but resolve by ref and key
      assert.equal(recipes.usesOf('minecraft:stone', 0).includes(7), false)
      assert.equal(recipes.makesOf('minecraft:sand', 0).includes(7), false)
      assert.equal(recipes.get(7)?.hidden, true)
      assert.equal(recipes.getByKey('key-hidden-0001')?.ref, 7)
      // Fluids
      assert.deepEqual(recipes.usesFluid('water'), [2, 3, 8])
      assert.deepEqual(recipes.usesFluid('binnie.growthmedium'), [8])
      const solder = recipes.get(8)!
      assert.deepEqual(solder.fin, [{
        f: 'binnie.growthmedium', name: 'Growth Medium', mb: 72,
        alt: [{ f: 'binnie.growthmedium', name: 'Growth Medium', mb: 72 }, { f: 'water', name: 'Water', mb: 144 }],
      }])
      const nm = namer(data.items, data.fluids)
      assert.match(recipeLine(solder, nm), /72 mB Growth Medium or 144 mB Water \(fluid\)/)
      assert.equal(nm.fluidHas(solder.fin[0]!, 'water'), true)
      assert.deepEqual((recipeData(solder, nm).fluidsIn as { alt?: unknown }[])[0]?.alt, [
        { fluid: 'binnie.growthmedium', name: 'Growth Medium', mb: 72 },
        { fluid: 'water', name: 'Water', mb: 144 },
      ])
      assert.deepEqual(processPlan(solder, 2).fluids[0]?.alt?.map((c) => c.mb), [144, 288])
      assert.ok(describeRecipes(data, [8]).recipes[0]?.issues.some((i) => i.code === 'FLUID_ALTERNATIVES' && /144 mB water/.test(i.message)))
      assert.deepEqual(recipes.makesFluid('plasma.helium'), [2])
      // Product slots that list items: one of several, any meta of one, the same kind as the ingredient
      const either = recipes.get(9)!
      assert.deepEqual(either.out, [{ id: 'chisel:marble', meta: 0, n: 1, alt: [['chisel:marble', 0], ['chisel:marble', 1]] }])
      assert.deepEqual(recipes.makesOf('chisel:marble', 1), [9])
      assert.match(recipeLine(either, nm), /→ 1× one of 2 items: Marble \/ Pillar Marble \(the book does not say which\)/)
      assert.deepEqual((recipeData(either, nm).out as { any?: unknown }[])[0]?.any, ['chisel:marble', 'chisel:marble/1'])
      assert.deepEqual(processPlan(either, 1).expect, [])
      assert.ok(describeRecipes(data, [9]).recipes[0]?.issues.some((i) => i.code === 'UNSUPPORTED_OUTPUT_VARIANTS'))
      const wild = recipes.get(10)!
      assert.deepEqual(wild.out, [{ id: 'mod:tool', meta: 32767, n: 1 }])
      assert.deepEqual(recipes.makesOf('mod:tool', 0), [10])
      assert.deepEqual(recipes.makesOf('mod:tool', 5), [10])
      assert.deepEqual(recipes.usesOf('mod:tool', 5), [9])
      assert.deepEqual(processPlan(wild, 2).expect, [{ id: 'mod:tool', count: 2 }])
      const same = recipes.get(11)!
      assert.equal(same.out[0]?.sameAsInput, true)
      assert.equal(same.out[0]?.alt, undefined)
      assert.match(recipeLine(same, nm), /Culture \(the same kind as the one put in\)/)
      // performedBy
      const perf = recipes.performedBy('gregtech:gt.blockmachines', 301)
      assert.equal(perf.length, 1)
      assert.deepEqual(perf[0]?.refs, [1, 8])

      // images.sqlite: block_textures (with bare minecraft: alias + animated frame 0)
      assert.ok(data.textures)
      assert.ok(data.textures.tiles.has('minecraft:stone'))
      assert.ok(data.textures.tiles.has('stone'))
      assert.ok(data.textures.tiles.has('minecraft:cobblestone'))
      const atlasPng = data.textures.readPng!()
      assert.equal(atlasPng.readUInt32BE(0), 0x89504e47)
      // Verify frame 0 of cobblestone (red) was extracted into the atlas
      const cobbleIdx = data.textures.tiles.get('minecraft:cobblestone')!
      const atlasRgba = decodePngTopTile(atlasPng, data.textures.columns * data.textures.tile)
      const pxX = (cobbleIdx % data.textures.columns) * 16
      const pxY = Math.floor(cobbleIdx / data.textures.columns) * 16
      const off = (pxY * data.textures.columns * 16 + pxX) * 4
      assert.equal(atlasRgba[off], 255)
      assert.equal(atlasRgba[off + 1], 0)

      // images.sqlite: icons (3 item + 1 stack-only fallback)
      assert.ok(data.icons)
      assert.equal(data.icons.count, 4)
      assert.equal(itemIconsStillValid(data.icons), true)
      assert.equal(data.icons.indexOf('minecraft:stone', 37), data.icons.indexOf('minecraft:stone', 0))
      assert.equal(data.icons.indexOf('mod:tool', 5), data.icons.indexOf('mod:tool', 32767))
      const sheet0 = data.icons.readSheet!(0)
      assert.ok(sheet0 && sheet0.readUInt32BE(0) === 0x89504e47)

      // Standalone loadItemIcons(dir) also supports images.sqlite
      const standalone = loadItemIcons(tmp.dir)
      assert.ok(standalone)
      assert.equal(standalone.count, 4)
      standalone.close?.()
    } finally {
      data.close?.()
    }

    assert.equal(data.recipes?.isSourceCurrent(), false)
    assert.equal(data.recipes?.get(1), undefined)
  })

  it('leaves out the registry families whose recipes the NEI pages already list', (t) => {
    const tmp = tmpDir('sqlite-twins-')
    t.onTestFinished(tmp.cleanup)
    buildSyntheticDb(tmp.dir)
    const read = () => {
      const data = loadPackData(tmp.dir, () => {})
      try {
        const book = data.recipes!
        return {
          size: book.size,
          fake: book.fake,
          counts: book.counts,
          handlers: book.handlers.map((h) => h.key),
          makes: book.makesOf('gregtech:gt.metaitem.01', 17305),
          uses: book.usesOf('minecraft:stone', 0),
          twins: [900, 901, 902, 903].map((ref) => [book.get(ref), book.refOfKey(`key-twin-${ref}`), book.getByKey(`key-twin-${ref}`), book.handlerOfRecipe(ref)]),
        }
      } finally {
        data.close?.()
      }
    }
    const before = read()
    assert.ok(before.makes.length > 0 && before.uses.length > 0)

    const db = new DatabaseSync(path.join(tmp.dir, 'data.sqlite'))
    const subject = (kind: string, key: string) => (db.prepare('SELECT id FROM subjects WHERE kind = ? AND key = ?').get(kind, key) as { id: number }).id
    const [stone, plate] = [subject('item', 'minecraft:stone@0'), subject('item', 'gregtech:gt.metaitem.01@17305')]
    for (const [i, family] of ['thaumcraft', 'bees', 'crops', 'mobs'].entries()) {
      const ref = 900 + i
      db.prepare("INSERT INTO subjects (id, kind, key) VALUES (?, 'category', ?)").run(90_000 + i, `${family}:page`)
      db.prepare('INSERT INTO categories VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(90_000 + i, `${family}:page`, 'registry', family, family, null, 0, 'registry', 0, 1)
      db.prepare('INSERT INTO recipes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(ref, `key-twin-${ref}`, 90_000 + i, null, null, null, null, null, null, 1, 1, 0, null)
      db.prepare('INSERT INTO slots VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(ref, 'in', 0, stone, 1, 1, null, null)
      db.prepare('INSERT INTO slots VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(ref, 'out', 0, plate, 1, 1, null, null)
    }
    db.close()
    assert.deepEqual(read(), before)
  })

  it('prefers zh_CN when available and uses search_cjk for CJK queries', (t) => {
    const tmp = tmpDir('sqlite-zh-')
    t.onTestFinished(tmp.cleanup)
    buildSyntheticDb(tmp.dir, { withZh: true, withCjkFts: true })

    const data = loadPackData(tmp.dir)
    try {
      const steel = data.items?.get('gregtech:gt.metaitem.01', 11305)
      assert.equal(steel?.name, '钢锭')
      assert.equal(steel?.en, 'Steel Ingot')
      assert.equal(data.items?.search('钢').hits[0]?.id, 'gregtech:gt.metaitem.01')
      assert.equal(data.quests?.get('a')?.name, '首个任务')
      assert.equal(data.quests?.get('a')?.en, 'First Quest')
      assert.equal(data.fluids?.get('water')?.name, '水')
      assert.equal(data.fluids?.get('water')?.en, 'Water')
    } finally {
      data.close?.()
    }
  })

  it('integrates with planner: recipeKey, fusion_threshold, GLASS/cleanroom/SIEVERT, stack NBT, and provenance', (t) => {
    const tmp = tmpDir('sqlite-plan-')
    t.onTestFinished(tmp.cleanup)
    buildSyntheticDb(tmp.dir)

    const data = loadPackData(tmp.dir)
    try {
      const described = describeRecipes(data, [2, 3, 6])
      const [fusion, vatA, vatB] = described.recipes as [DescribedRecipe, DescribedRecipe, DescribedRecipe]

      // Fusion reactor gets verified fusionStartupEu from extra.fusion_threshold
      assert.equal(fusion.provenance.binding?.recipeKey, 'key-fusion-0001')
      assert.equal(fusion.recipe.metadata?.fusionStartupEu, 350000000)
      assert.equal(fusion.issues.some((i) => /fusionStartupEu/i.test(i.message)), false)

      // Bacterial Vat preserves GLASS, cleanroom, and distinct culture stackKeys, and honestly reports missing SIEVERT
      assert.equal(vatA.provenance.binding?.recipeKey, 'key-vat-0000001')
      assert.equal(vatA.recipe.metadata?.glassTier, 4)
      assert.equal(vatA.recipe.nei?.requiresCleanroom, true)
      assert.ok(vatA.issues.some((i) => i.code === 'MISSING_MACHINE_METADATA' && /SIEVERT/.test(i.message)))
      assert.notEqual(vatA.recipe.inputs[0]?.id, vatB.recipe.inputs[0]?.id)
      assert.equal(vatA.recipe.inputs[0]?.id, 'bartworks:BioLabParts@0#1111111111111111')
      assert.equal(vatB.recipe.inputs[0]?.id, 'bartworks:BioLabParts@0#2222222222222222')

      // Provenance validation passes for fusion recipe and rejects tampered binding
      const out = fusion.recipe.outputs[0]!
      const project: FactoryProject = {
        schemaVersion: 1,
        id: 'fusion-test',
        name: 'SQLite Fusion test',
        solveMode: true,
        planMode: true,
        recipes: [fusion.recipe],
        nodes: [fusion.nodeTemplate],
        storages: [{ id: 'prod', kind: out.kind, resourceId: out.id, targetMode: 'at-least', targetPerSecond: 1, position: { x: 100, y: 0 } }],
        edges: [{ id: 'e1', source: fusion.nodeTemplate.id, target: 'prod', resourceKind: out.kind, resourceId: out.id, sourceHandle: portHandle('output', out.kind, out.id) }],
        fuelProfiles: [],
      }
      const prepared = prepareProject(data, project)
      assert.equal(prepared.provenance[0]?.status, 'local-current')
      assert.equal(prepared.issues.some((i) => i.code === 'STALE_LOCAL_RECIPE' || i.code === 'BINDING_CHANGED'), false)

      const tampered = structuredClone(project)
      tampered.recipes[0]!.eut = 1
      assert.ok(prepareProject(data, tampered).issues.some((i) => i.code === 'BINDING_CHANGED'))
    } finally {
      data.close?.()
    }
  })

  it('serves sandbox data.* from the database, also while a tool result is on its way', async (t) => {
    const tmp = tmpDir('sqlite-sandbox-')
    t.onTestFinished(tmp.cleanup)
    buildSyntheticDb(tmp.dir)
    const data = loadPackData(tmp.dir)
    try {
      const design = new DesignWorkspace({ dataDir: path.join(tmp.dir, 'brain'), packdata: data })
      const read = await design.run(`return {
        available: data.available(),
        steel: data.item('gregtech:gt.metaitem.01', 11305),
        quests: data.quests().map((q) => q.id),
        lines: data.questLines().length,
        cells: [...data.structure('gregtech:gt.blockmachines', 1000).rows[0].cells],
        groups: data.chiselGroupsOf('chisel:marble', 1).map((g) => g.group),
      }`)
      assert.equal(read.outcome.status, 'ok', JSON.stringify(read.outcome))
      assert.deepEqual(JSON.parse((read.outcome as { value: string }).value), {
        available: ['items', 'quests', 'questLines', 'structures', 'carving'],
        steel: { id: 'gregtech:gt.metaitem.01', meta: 11305, name: 'Steel Ingot', ores: ['ingotSteel'] },
        quests: ['a'],
        lines: 1,
        cells: [1, 1, 1, 0],
        groups: ['marble'],
      })

      // The tool answers at once, so its result line reaches the program ahead of the data it is blocked on
      const mixed = await design.run(`const pending = tool('find_item', {})
        const until = Date.now() + 200
        while (Date.now() < until);
        const items = data.items().length
        return [items > 0, (await pending).text]`, { hooks: { onCall: async () => ({ ok: true, text: 'answered' }) } })
      assert.equal(mixed.outcome.status, 'ok', JSON.stringify(mixed.outcome))
      assert.deepEqual(JSON.parse((mixed.outcome as { value: string }).value), [true, 'answered'])
    } finally {
      data.close?.()
    }
  })

  it('parses almanac item/stack keys cleanly', () => {
    assert.deepEqual(splitItemKey('minecraft:stone@0'), { id: 'minecraft:stone', meta: 0 })
    assert.deepEqual(splitItemKey('bartworks:BioLabParts@0#abcdef0123456789'), { id: 'bartworks:BioLabParts', meta: 0, stackKey: 'bartworks:BioLabParts@0#abcdef0123456789' })
    assert.deepEqual(splitItemKey('mod:thing'), { id: 'mod:thing', meta: 0 })
  })

  it('an item that only has names with NBT: its first named stack gives it its name and tooltip; fluids have icons of their own', (t) => {
    const tmp = tmpDir('sqlite-forms-')
    t.onTestFinished(tmp.cleanup)
    buildSyntheticDb(tmp.dir, { withImages: true })
    const db = new DatabaseSync(path.join(tmp.dir, 'data.sqlite'))
    const subject = (kind: string, key: string) => Number(db.prepare('INSERT INTO subjects (kind, key) VALUES (?, ?)').run(kind, key).lastInsertRowid)
    const axe = subject('item', 'TConstruct:hatchetHead@7')
    db.prepare('INSERT INTO items (subject, registry, meta, mod_id, in_nei, nei_index, max_stack, block, unlocalized) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(axe, 'TConstruct:hatchetHead', 7, 'TConstruct', 0, null, 64, null, null)
    // Inserted out of key order, and the first by key has no name
    for (const [hash, name, tip] of [['cccc', 'Copper Axe Head', 'Durability: 180'], ['aaaa', undefined, 'nameless'], ['bbbb', 'Bronze Axe Head', 'Durability: 350']] as const) {
      const stack = subject('stack', `TConstruct:hatchetHead@7#${hash}`)
      db.prepare('INSERT INTO stacks VALUES (?, ?, ?)').run(stack, axe, '{}')
      if (name) db.prepare('INSERT INTO names VALUES (?, ?, ?, ?)').run(stack, 'en_US', name, 'game')
      db.prepare('INSERT INTO tooltips VALUES (?, ?, ?, ?)').run(stack, 'en_US', 'plain', JSON.stringify([tip]))
    }
    db.close()
    const img = new DatabaseSync(path.join(tmp.dir, 'images.sqlite'))
    img.prepare("INSERT INTO icons SELECT 'fluid', 'water', image FROM icons WHERE kind = 'item' AND key = 'minecraft:stone@0'").run()
    img.close()

    const data = loadPackData(tmp.dir)
    try {
      const item = data.items?.get('TConstruct:hatchetHead', 7)
      assert.deepEqual([item?.name, item?.variants], ['Bronze Axe Head', 1])
      assert.deepEqual(data.tooltips?.get('TConstruct:hatchetHead', 7), { tip: ['Durability: 350'] })
      assert.deepEqual(data.tooltips?.search('350').map((h) => [h.id, h.meta]), [['TConstruct:hatchetHead', 7]])
      // An item with a name of its own keeps it, whatever its stacks are called
      assert.equal(data.items?.get('bartworks:BioLabParts', 0)?.name, 'Culture')
      const icons = data.icons!
      assert.equal(icons.indexOfFluid!('water'), icons.count - 1)
      assert.equal(icons.indexOfFluid!('lava'), undefined)
      assert.equal(icons.indexOf('water', 0), undefined)
    } finally {
      data.close?.()
    }
  })

  it('falls back to representative stack icons for NBT-only items without overriding item icons', (t) => {
    const tmp = tmpDir('sqlite-stack-icons-')
    t.onTestFinished(tmp.cleanup)
    buildSyntheticDb(tmp.dir, { withImages: true })
    const data = loadPackData(tmp.dir)
    try {
      assert.ok(data.icons)
      assert.equal(data.icons.indexOf('TConstruct:pickaxe', 0) !== undefined, true)
      // Item icons keep precedence over stack icons for the same id/meta.
      assert.notEqual(data.icons.indexOf('minecraft:stone', 0), data.icons.indexOf('TConstruct:pickaxe', 0))
    } finally {
      data.close?.()
    }
  })
})
