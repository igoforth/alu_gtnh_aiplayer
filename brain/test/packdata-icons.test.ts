// Item icons (src/packdata/icons.ts): which item has which icon.
// An icon's number is its place among the icons of images.sqlite, which changes with every dataset. When the file is
// replaced while the brain runs every icon would be off, so then it is better to have no icons at all.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it, onTestFinished } from 'vitest'
import { itemIconsStillValid, loadItemIcons } from '../src/packdata/icons.ts'
import type { ItemIcons } from '../src/packdata/icons.ts'
import { encodeRgbaPng } from '../src/packdata/png.ts'
import { writeImages } from './fixture-dataset.ts'
import { tmpDir } from './helpers.ts'

/** A picture of one colour per icon, so that no two are the same image. */
const png = (shade: number): Buffer => encodeRgbaPng(1, 1, Uint8Array.of(shade, shade, shade, 255))

/** The items with an icon, in the order images.sqlite gives them (by key). "Air" came out empty and has none. */
const ICONS = { 'minecraft:dirt@0': png(1), 'minecraft:dirt@2': png(2), 'minecraft:stone@0': png(3), 'mod:gem@7': png(4), 'mod:tool@32767': png(5) }

/** Sets up packdata in a temporary directory: images.sqlite with those icons. */
function pack(): { dir: string; logs: string[] } {
  const tmp = tmpDir()
  writeImages(tmp.dir, { icons: ICONS, fluidIcons: { water: png(6) }, dataset: { content_hash: 'icons-1' } })
  return { dir: tmp.dir, logs: [] }
}

function load(p: { dir: string; logs: string[] }): ItemIcons {
  const icons = loadItemIcons(p.dir, (m) => p.logs.push(m))!
  onTestFinished(() => icons.close?.())
  return icons
}

describe('item icons: which number each thing has', () => {
  it('The icon number of a thing is its place among the icons of images.sqlite (counted from 0), fluids after the items; they are handed out in sheets', () => {
    const p = pack()
    const icons = load(p)
    assert.deepEqual([icons.cell, icons.columns, icons.rows, icons.count, icons.sheets, icons.version], [32, 64, 64, 6, 1, 'icons-1-s1'])
    assert.equal(icons.indexOf('minecraft:dirt', 0), 0)
    assert.equal(icons.indexOf('minecraft:dirt', 2), 1)
    assert.equal(icons.indexOf('minecraft:stone', 0), 2)
    assert.equal(icons.indexOf('mod:gem', 7), 3)
    assert.equal(icons.indexOfFluid('water'), 5)
    assert.equal(icons.indexOfFluid('lava'), undefined)
    assert.match(p.logs.join('\n'), /Item icons \(SQLite\): 6 icons /)
    assert.equal(icons.readSheet(0)?.readUInt32BE(0), 0x89504e47)
    assert.equal(icons.readSheet(1), undefined)
  })

  it("When id/meta isn't found: the icon of this id with meta 0 is used (a worn tool), then the one for any meta, then its first; what has no icon at all has none", () => {
    const icons = load(pack())
    // A stone tool with 37 durability used: there is only the icon for meta 0
    assert.equal(icons.indexOf('minecraft:stone', 37), 2)
    // A tool in the inventory has a definite meta, and the icons only one for "any meta"
    assert.equal(icons.indexOf('mod:tool', 3), 4)
    // The gem only has an icon for meta 7: other metas use it
    assert.equal(icons.indexOf('mod:gem', 2), 3)
    assert.equal(icons.indexOf('othermod:thing', 0), undefined)
  })

  it('Those drawn empty (such as "Air") have no icon, and the panel uses the substitute', () => {
    assert.equal(load(pack()).indexOf('minecraft:air', 0), undefined)
  })
})

describe('item icons: rather none than wrong ones', () => {
  it('No images.sqlite, one without icons or one that is no database: all count as no icons, without an error, and the log says why', () => {
    const none = { dir: tmpDir().dir, logs: [] as string[] }
    assert.equal(loadItemIcons(none.dir, (m) => none.logs.push(m)), undefined)
    assert.match(none.logs.join('\n'), /No item icons \(.* has no images\.sqlite\)/)
    const empty = { dir: writeImages(tmpDir().dir, {}), logs: [] as string[] }
    assert.equal(loadItemIcons(empty.dir, (m) => empty.logs.push(m)), undefined)
    assert.match(empty.logs.join('\n'), /images\.sqlite has no item icons/)
    const broken = { dir: tmpDir().dir, logs: [] as string[] }
    fs.writeFileSync(path.join(broken.dir, 'images.sqlite'), 'not a database')
    assert.equal(loadItemIcons(broken.dir, (m) => broken.logs.push(m)), undefined)
    assert.match(broken.logs.join('\n'), /Cannot open images\.sqlite/)
  })

  it("images.sqlite was replaced while the brain runs: the icons read before can't be used any more", () => {
    const p = pack()
    const icons = load(p)
    assert.equal(itemIconsStillValid(icons), true)
    const file = path.join(p.dir, 'images.sqlite')
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000))
    assert.equal(itemIconsStillValid(icons), false)
  })
})
