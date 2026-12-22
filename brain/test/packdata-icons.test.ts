// The atlas of item icons (src/packdata/icons.ts): which item has which icon.
// An icon's number is the line number in the item table, whose lines change a little in number and order with every
// full export.
// When the atlas and the item table aren't from the same export every icon would be off, so when they don't match it
// is better to have no icons at all.

import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { itemIconsStillValid, loadItemIcons } from '../src/packdata/icons.ts'
import { tmpDir } from './helpers.ts'

const ITEMS = [
  { id: 'minecraft:stone', meta: 0, name: '石头' },
  { id: 'minecraft:dirt', meta: 0, name: '泥土' },
  { id: 'minecraft:dirt', meta: 2, name: '灰化土' },
  { id: 'minecraft:air', meta: 0, name: '空气' },
  { id: 'mod:tool', meta: 32767, name: '工具（任何 meta）' },
  { id: 'mod:gem', meta: 7, name: '宝石' },
]
const sha1Of = (items: { id: string; meta: number }[]): string => crypto.createHash('sha1').update(items.map((i) => `${i.id}/${i.meta}\n`).join('')).digest('hex')

/** Sets up packdata in a temporary directory: items.jsonl and icons/ (the manifest and a fake image). */
function pack(t: { onTestFinished(fn: () => void): void }, manifest: Record<string, unknown> = {}, opts: { items?: typeof ITEMS; sheet?: boolean } = {}): { dir: string; logs: string[] } {
  const tmp = tmpDir()
  t.onTestFinished(tmp.cleanup)
  const items = opts.items ?? ITEMS
  fs.writeFileSync(path.join(tmp.dir, 'items.jsonl'), `${items.map((i) => JSON.stringify(i)).join('\n')}\n`)
  fs.mkdirSync(path.join(tmp.dir, 'icons'))
  fs.writeFileSync(path.join(tmp.dir, 'icons', 'icons.json'), JSON.stringify({ format: 1, generatedAt: '2026-11-11T16:17:48+08:00', cell: 32, columns: 2, rows: 2, count: ITEMS.length, itemsSha1: sha1Of(ITEMS), files: ['icons-000.png', 'icons-001.png'], missing: [3], ...manifest }))
  if (opts.sheet !== false) for (const name of ['icons-000.png', 'icons-001.png']) fs.writeFileSync(path.join(tmp.dir, 'icons', name), 'png')
  return { dir: tmp.dir, logs: [] }
}

describe('item icons: which number each thing has', () => {
  it('The icon number of a thing is its line number in the item table (counted from 0); the dimensions of the atlas follow the description file', (t) => {
    const p = pack(t)
    const icons = loadItemIcons(p.dir, (m) => p.logs.push(m))!
    assert.deepEqual([icons.cell, icons.columns, icons.rows, icons.count, icons.files.map((f) => path.basename(f)), icons.version], [32, 2, 2, 6, ['icons-000.png', 'icons-001.png'], '2026-11-11T16:17:48+08:00'])
    assert.equal(icons.indexOf('minecraft:stone', 0), 0)
    assert.equal(icons.indexOf('minecraft:dirt', 2), 2)
    assert.equal(icons.indexOf('mod:gem', 7), 5)
    assert.match(p.logs.join('\n'), /Item icons: 6 /)
  })

  it("When id/meta isn't found: the line of this id with meta 0 is used (a worn tool), then the one for any meta, then its first line; what isn't in the table at all has no icon", (t) => {
    const icons = loadItemIcons(pack(t).dir)!
    // A stone tool with 37 durability used: the table has only the line for meta 0
    assert.equal(icons.indexOf('minecraft:stone', 37), 0)
    // A tool in the inventory has a definite meta, and the item table only a line for "any meta"
    assert.equal(icons.indexOf('mod:tool', 3), 4)
    // The gem only has a line for meta 7: other metas use it
    assert.equal(icons.indexOf('mod:gem', 2), 5)
    assert.equal(icons.indexOf('othermod:thing', 0), undefined)
  })

  it('Those drawn empty (missing in the description file, such as "Air") count as having no icon, and the panel uses the substitute', (t) => {
    const icons = loadItemIcons(pack(t).dir)!
    assert.equal(icons.indexOf('minecraft:air', 0), undefined)
  })
})

describe("item icons: rather none than ones that don't match the item table", () => {
  it('The number in the atlas differs from the lines of the item table (not from the same export): it counts as no icons, with the reason in the log', (t) => {
    const p = pack(t, {}, { items: [...ITEMS, { id: 'mod:new', meta: 0, name: '新加的' }] })
    assert.equal(loadItemIcons(p.dir, (m) => p.logs.push(m)), undefined)
    assert.match(p.logs.join('\n'), /the atlas has 6 icons and the item table \(items\.jsonl\) 7 lines/)
  })

  it("The same number of lines in another order (itemsSha1 doesn't match): it counts as no icons", (t) => {
    const swapped = [ITEMS[1]!, ITEMS[0]!, ...ITEMS.slice(2)]
    const p = pack(t, {}, { items: swapped })
    assert.equal(loadItemIcons(p.dir, (m) => p.logs.push(m)), undefined)
    assert.match(p.logs.join('\n'), /itemsSha1 differs/)
  })

  it('No icons directory, a missing picture or a broken description file: all count as no icons, without an error', (t) => {
    const none = tmpDir()
    t.onTestFinished(none.cleanup)
    assert.equal(loadItemIcons(none.dir), undefined)
    assert.equal(loadItemIcons(pack(t, {}, { sheet: false }).dir), undefined)
    const broken = pack(t)
    fs.writeFileSync(path.join(broken.dir, 'icons', 'icons.json'), '{not json')
    assert.equal(loadItemIcons(broken.dir, (m) => broken.logs.push(m)), undefined)
    assert.match(broken.logs.join('\n'), /The item icons cannot be used/)
    // The manifest names a file outside the icons directory: not accepted
    assert.equal(loadItemIcons(pack(t, { files: ['../items.jsonl'] }).dir), undefined)
  })

  it("The atlas was exported again while the brain runs (the description file changed): the one read before can't be used any more", (t) => {
    const p = pack(t)
    const icons = loadItemIcons(p.dir)!
    assert.equal(itemIconsStillValid(icons), true)
    const file = path.join(p.dir, 'icons', 'icons.json')
    fs.writeFileSync(file, fs.readFileSync(file))
    fs.utimesSync(file, new Date(), new Date(Date.now() + 5000))
    assert.equal(itemIconsStillValid(icons), false)
  })
})
