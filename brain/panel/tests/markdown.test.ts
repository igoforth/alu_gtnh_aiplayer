// The step before "Knowledge → Guide" draws a page (lib/markdown.ts): the body the brain renders (Markdown) → blocks and
// inline parts. Read wrong, the owner sees a heap of marks, links between pages do nothing, tables fall apart.
// The examples are written the way the modpack's guide really writes them (the gregtech and appliedenergistics2 books).
// Runs in Chinese, the language of the guide's pages.

import assert from 'node:assert/strict'
import { beforeAll, describe, it } from 'vitest'
import { type Block, type Inline, linkTarget, parseBlocks, parseInline, plainText, slugOf } from '@/lib/markdown'
import { useLanguage } from './catalog'

beforeAll(() => useLanguage('zho'))

/** Inline parts → a short string to compare: text as it is, the rest as <kind:…>. */
function show(nodes: Inline[]): string {
  return nodes
    .map((n) => {
      if (n.t === 'text') return n.v
      if (n.t === 'br') return '<br>'
      if (n.t === 'item') return `<item:${n.id}>`
      if (n.t === 'code') return `<code:${n.v}>`
      if (n.t === 'link') return `<link:${n.href}:${show(n.c)}>`
      if (n.t === 'abbr') return `<abbr:${n.title}:${show(n.c)}>`
      if (n.t === 'game') return `<game:${n.kind}:${show(n.c)}>`
      return `<${n.t}:${show(n.c)}>`
    })
    .join('')
}

/** One block of a kind, for reading its fields (the assertion before it checked the kind). */
function as<K extends Block['type']>(block: Block | undefined, type: K): Extract<Block, { type: K }> {
  assert.equal(block?.type, type)
  return block as Extract<Block, { type: K }>
}

describe('the guide body: inline', () => {
  it('the id in "name [id/meta]" is an item; links between pages, bold, keys and <a> with a note are each their own', () => {
    const nodes = parseInline(
      '可手持软锤 [gregtech:gt.metatool.01/14]<kbd>右键</kbd>切换，见[变压器](gregtech:power/distribution.md#变压器)和**单方块变压器**，<a title="译注：涌现">涌现</a>',
    )
    assert.equal(
      show(nodes),
      '可手持软锤 <item:gregtech:gt.metatool.01/14><kbd:右键>切换，见<link:gregtech:power/distribution.md#变压器:变压器>和<strong:单方块变压器>，<abbr:译注：涌现:涌现>',
    )
  })

  it('the "what the game shows here" sentence is one part, its kind named in Chinese; items inside are still recognised', () => {
    assert.equal(
      show(parseInline('[a recipe for [appliedenergistics2:item.ItemMultiMaterial/68] is shown here in the game]')),
      '<game:配方:a recipe for <item:appliedenergistics2:item.ItemMultiMaterial/68>>',
    )
    assert.equal(show(parseInline('[image shown here in the game: GTNH Logo (gtnh_logo.png)]')), '<game:图片:GTNH Logo (gtnh_logo.png)>')
    assert.equal(
      show(parseInline('[3D scene shown here in the game: the structure of 有源变压器 [gregtech:gt.blockmachines/15300]]')),
      '<game:立体场景:the structure of 有源变压器 <item:gregtech:gt.blockmachines/15300>>',
    )
  })

  it('escaped stars are text, not bold; unknown tags stay text; a line break is a line break', () => {
    assert.equal(show(parseInline('\\*\\*\\*\\* 和 <player>名字</player>\n下一行<br>再一行')), '**** 和 <player>名字</player><br>下一行<br>再一行')
  })

  it('where a link goes: book:path (with an optional #section) is a guide page, http is the web, # is a section of this page, anything else is not a link', () => {
    assert.deepEqual(linkTarget('gregtech:power/distribution.md#%E5%8F%98%E5%8E%8B%E5%99%A8'), {
      kind: 'page',
      path: 'gregtech:power/distribution.md',
      anchor: '变压器',
    })
    assert.deepEqual(linkTarget('appliedenergistics2:getting_started.md'), { kind: 'page', path: 'appliedenergistics2:getting_started.md' })
    assert.deepEqual(linkTarget('https://wiki.gtnewhorizons.com/wiki/Main_Page'), { kind: 'web', url: 'https://wiki.gtnewhorizons.com/wiki/Main_Page' })
    assert.deepEqual(linkTarget('#爆炸'), { kind: 'anchor', anchor: '爆炸' })
    assert.equal(linkTarget('From'), null)
  })

  it('section anchors are written as GitHub writes them (the guide links are written that way)', () => {
    assert.equal(slugOf('到达 1tick 后的超频（1toc）'), '到达-1tick-后的超频1toc')
    assert.equal(slugOf('Hot Ingot Routing'), 'hot-ingot-routing')
  })

  it("a search hit's snippet drops marks and item ids, keeping only the words", () => {
    assert.equal(
      plainText(
        '…局部电力网络由三部分构成： - **输电方块**：例如[变压器](gregtech:power/distribution.md#变压器)、有源变压器 [gregtech:gt.blockmachines/15300]。',
      ),
      '…局部电力网络由三部分构成：输电方块：例如变压器、有源变压器。',
    )
  })
})

describe('the guide body: blocks', () => {
  const kinds = (blocks: Block[]): string[] => blocks.map((b) => b.type)

  it('headings, paragraphs, callouts (> [!WARNING]) and lists come apart; the words in a callout are its content', () => {
    const blocks = parseBlocks(
      '# 变压器\n\n> [!WARNING]\n> 变压器带电时，切换其模式会使其立刻爆炸。\n\n变压设备可以改变电压。\n\n- 最大输入电压：输入面对应等级的标准电压。\n- 输出电压：输出面对应等级的标准电压。',
    )
    assert.deepEqual(kinds(blocks), ['heading', 'quote', 'para', 'list'])
    const heading = as(blocks[0], 'heading')
    assert.deepEqual([heading.level, heading.slug], [1, '变压器'])
    const quote = as(blocks[1], 'quote')
    assert.equal(quote.alert, 'WARNING')
    assert.equal(as(quote.blocks[0], 'para').text, '变压器带电时，切换其模式会使其立刻爆炸。')
    assert.equal(as(blocks[3], 'list').items.length, 2)
  })

  it('an indented sub-list hangs under the item above', () => {
    const list = as(parseBlocks('- 许多页面有可交互场景，你可以：\n  - 用鼠标左键旋转。\n  - 使用侧面的按钮开关网格。\n- 将鼠标移至最左侧。')[0], 'list')
    assert.equal(list.items.length, 2)
    const nested = list.items[0]?.blocks ?? []
    assert.deepEqual(kinds(nested), ['para', 'list'])
    assert.equal(as(nested[1], 'list').items.length, 2)
  })

  it('a table: head, alignment, each row; \\| in a cell is text', () => {
    const table = as(parseBlocks('| 25% | 耐久损失10%的镐 |\n| :--: | --: |\n| 几近损坏的镐 | ✔ |\n| a \\| b | \\*\\*\\*\\* |')[0], 'table')
    assert.deepEqual(table.align, ['center', 'right'])
    assert.deepEqual(table.head, ['25%', '耐久损失10%的镐'])
    assert.deepEqual(table.rows, [
      ['几近损坏的镐', '✔'],
      ['a | b', '\\*\\*\\*\\*'],
    ])
  })

  it('a folded <details>: the summary is its title, an indented table inside is still read; a code block is not Markdown', () => {
    const blocks = parseBlocks(
      '### Recipes\n\n<details>\n  <summary>UEV Recipes</summary>\n\n  | Recipes | Duration |\n  | --- | --- |\n  | [gregtech:gt.metaitem.03/32319] | 300 s |\n</details>\n\n```lua\nlocal x = **1**\n```',
    )
    assert.deepEqual(kinds(blocks), ['heading', 'details', 'code'])
    const details = as(blocks[1], 'details')
    assert.equal(details.summary, 'UEV Recipes')
    assert.deepEqual(kinds(details.blocks), ['table'])
    const code = as(blocks[2], 'code')
    assert.deepEqual([code.lang, code.text], ['lua', 'local x = **1**'])
  })
})

describe('the guide body in English', () => {
  it('names what the game shows in English', async () => {
    await useLanguage('eng')
    const game = parseInline('[a recipe for [gregtech:gt.metaitem.01/11305] is shown here in the game]')
    const first = game[0]
    assert.deepEqual([first?.t, first?.t === 'game' ? first.kind : undefined], ['game', 'Recipe'])
    await useLanguage('zho')
  })
})
