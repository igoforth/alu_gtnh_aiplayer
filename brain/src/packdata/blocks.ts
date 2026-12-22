// Block color table: blocks.jsonl, one line per kind of block with the average color of its texture (format in
// docs/PACKDATA.md).
// It has two uses: pixel art replaces a color in the image with the block closest in color, and rough maps (render/)
// color blocks by it.
// When the file is missing, the small built-in table below is used.

import { englishNames } from './names.ts'

export interface BlockColor {
  id: string
  meta: number
  /** Display name (in the pack's language); may be absent. */
  name?: string
  /** English name; may be absent. */
  en?: string
  /**
   * Average color of the texture: red, green, blue, 0–255. The color of the side; the only one when the top is the
   * same.
   */
  color: [number, number, number]
  /** Color of the top, only when it differs from the side (grass blocks, logs, crafting tables and the like). */
  top?: [number, number, number]
  /**
   * Texture name of the side (the icon name in the game, such as "wool_colored_red" or "chisel:marble/raw"); may be
   * absent.
   */
  tex?: string
  /** Texture name of the top, only when it differs from the side. */
  texTop?: string
}

const COLOR_NAMES = ['白色', '橙色', '品红色', '淡蓝色', '黄色', '黄绿色', '粉红色', '灰色', '淡灰色', '青色', '紫色', '蓝色', '棕色', '绿色', '红色', '黑色']
/** The same colors as the 1.7.10 client names them in English, meta 0–15. */
const COLOR_NAMES_EN = ['White', 'Orange', 'Magenta', 'Light Blue', 'Yellow', 'Lime', 'Pink', 'Gray', 'Light Gray', 'Cyan', 'Purple', 'Blue', 'Brown', 'Green', 'Red', 'Black']

// Obtained from the vanilla 1.7.10 client textures (wool_colored_*.png, hardened_clay_stained_*.png, all 16×16) by
// averaging over the pixels and rounding; the order is meta 0–15.
const WOOL: [number, number, number][] = [
  [222, 222, 222],
  [219, 125, 63],
  [180, 81, 189],
  [107, 138, 201],
  [177, 166, 39],
  [66, 174, 57],
  [208, 132, 153],
  [64, 64, 64],
  [155, 161, 161],
  [47, 111, 137],
  [127, 62, 182],
  [46, 57, 142],
  [79, 51, 31],
  [53, 71, 27],
  [151, 52, 49],
  [26, 22, 22],
]
const STAINED_CLAY: [number, number, number][] = [
  [210, 178, 161],
  [162, 84, 38],
  [150, 88, 109],
  [113, 109, 138],
  [186, 133, 35],
  [104, 118, 53],
  [162, 78, 79],
  [58, 42, 36],
  [135, 107, 98],
  [87, 91, 91],
  [118, 70, 86],
  [74, 60, 91],
  [77, 51, 36],
  [76, 83, 42],
  [143, 61, 47],
  [37, 23, 16],
]

/**
 * The small built-in table: 16 colors of wool and 16 of stained clay. With it pixel art works even without
 * blocks.jsonl.
 */
export const BUILTIN_BLOCK_COLORS: readonly BlockColor[] = [
  ...WOOL.map((color, meta): BlockColor => ({ id: 'minecraft:wool', meta, name: `${COLOR_NAMES[meta]}羊毛`, en: `${COLOR_NAMES_EN[meta]} Wool`, color })),
  ...STAINED_CLAY.map((color, meta): BlockColor => ({ id: 'minecraft:stained_hardened_clay', meta, name: `${COLOR_NAMES[meta]}染色粘土`, en: `${COLOR_NAMES_EN[meta]} Stained Clay`, color })),
]

/** A row's name in the bot's language: the English one in English when the row has it, else the Chinese one; undefined when it has neither. */
export function blockColorName(row: BlockColor): string | undefined {
  return (englishNames() ? row.en : undefined) ?? row.name
}

function isColor(c: unknown): c is [number, number, number] {
  return Array.isArray(c) && c.length === 3 && c.every((v) => typeof v === 'number' && v >= 0 && v <= 255)
}

/**
 * One line of blocks.jsonl. Returns undefined when it can't be recognized (no id, or the color isn't three numbers
 * 0–255).
 */
export function parseBlockColor(raw: unknown): BlockColor | undefined {
  if (raw === null || typeof raw !== 'object') return undefined
  const r = raw as Record<string, unknown>
  if (typeof r.id !== 'string' || !r.id.includes(':')) return undefined
  const c = r.color
  if (!isColor(c)) return undefined
  // The meta of a block in the world is only 0–15; other values (those are item metas) don't fit in a blueprint
  const meta = r.meta === undefined ? 0 : r.meta
  if (typeof meta !== 'number' || !Number.isInteger(meta) || meta < 0 || meta > 15) return undefined
  const block: BlockColor = { id: r.id, meta, color: [Math.round(c[0]), Math.round(c[1]), Math.round(c[2])] }
  if (typeof r.name === 'string' && r.name.length > 0) block.name = r.name
  if (typeof r.en === 'string' && r.en.length > 0) block.en = r.en
  // A malformed top color doesn't spoil the line: treat it as absent
  if (isColor(r.top)) block.top = [Math.round(r.top[0]), Math.round(r.top[1]), Math.round(r.top[2])]
  if (typeof r.tex === 'string' && r.tex.length > 0) block.tex = r.tex
  if (typeof r.texTop === 'string' && r.texTop.length > 0) block.texTop = r.texTop
  return block
}
