// Local packdata: what the modpack holds that doesn't change as the game goes on (names, descriptions,
// prerequisites, requirements and rewards of the quest book; names and ore dictionary names of items; the recipe
// book; the in-game guide; block colors and textures). Static things are looked up here; only live ones (who
// completed which quests, what is in a chest, which machines are nearby) are asked of the server.
// It is gtnh-almanac's dataset, data.sqlite and images.sqlite in the packdata directory (fetch.ts downloads the one
// pinned for the server's pack version); docs/PACKDATA.md lists the tables read.
//
// This layer only opens the databases, builds indexes and answers lookups; it doesn't touch the bridge. A part the
// dataset lacks is undefined, and the tools using it fall back to asking the server themselves.

import fs from 'node:fs'
import path from 'node:path'
import { BUILTIN_BLOCK_COLORS } from './blocks.ts'
import type { BlockColor } from './blocks.ts'
import type { CarvingBook } from './carving.ts'
import type { FluidTable } from './fluids.ts'
import type { GuideBook } from './guide.ts'
import type { ItemIcons } from './icons.ts'
import type { ItemTable } from './items.ts'
import type { QuestBook } from './quests.ts'
import type { RecipeBook } from './recipes.ts'
import { loadPackDataSqlite } from './sqlite.ts'
import type { StructureBook } from './structures.ts'
import type { TextureAtlas } from './textures.ts'
import type { TooltipTable } from './tooltips.ts'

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
  /** The packdata directory. */
  dir: string
  /** Quest book. */
  quests?: QuestBook
  /** Item table. */
  items?: ItemTable
  /** Block color table. Without it, blockColors() gives the small built-in table. */
  blocks?: BlockColor[]
  /** Atlas of block textures (from images.sqlite). Without it the panel's 3D preview draws in plain colors. */
  textures?: TextureAtlas
  /** Recipe book. Without it, recipe lookups and crafting fall back to asking the server. */
  recipes?: RecipeBook
  /** How multiblock machines are built. Without it structures can't be looked up. */
  structures?: StructureBook
  /**
   * Chisel groups: which blocks the chisel can turn into each other. Without it, lookups of how to make or use
   * something don't mention the chisel.
   */
  carving?: CarvingBook
  /** Fluid table: registry name ↔ display name and English name. */
  fluids?: FluidTable
  /**
   * The in-game guide: the book players see when pressing G in the game. Without it read_guide says plainly that the
   * dataset has none.
   */
  guide?: GuideBook
  /**
   * Item tooltips: the lines players see when hovering over an item. Without it find_item shows no tooltips and can't
   * search by words in them.
   */
  tooltips?: TooltipTable
  /** Item icons (from images.sqlite), opened along with the packdata. */
  icons?: ItemIcons
  /** The rows of data.sqlite's `dataset` table: release, build key, content hash, languages. */
  datasetInfo?: Record<string, string>
  /** Closes the databases this packdata holds. */
  close?(): void
}

/**
 * The block color table used for pixel art: the dataset's if it has one, otherwise the built-in 16 colors of wool
 * and 16 of stained clay.
 */
export function blockColors(data: PackData | undefined): readonly BlockColor[] {
  return data?.blocks ?? BUILTIN_BLOCK_COLORS
}

/**
 * Reads the local packdata. Never throws: whatever could be read counts, and each part that couldn't gets a sentence
 * in log.
 */
export function loadPackData(dir: string, log: (message: string) => void = () => {}): PackData {
  if (fs.existsSync(path.join(dir, 'data.sqlite'))) return loadPackDataSqlite(dir, log)
  log(`No packdata (${dir} has no data.sqlite): the quest book and recipes are asked of the server, in English. docs/PACKDATA.md says where the dataset comes from.`)
  return { dir }
}
