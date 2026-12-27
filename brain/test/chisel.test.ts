// Chisel groups (in the packdata): blueprints often ask for one particular pattern (chisel:nucrete/7),
// and chisel variants aren't recipes, so the recipe book doesn't have them.
// The entry points are the tools the model uses (find_recipes, find_item) and the programs it writes (the library
// function total_materials, and data in programs);
// the data is a small set made up here: two groups, a few items, two recipes. The expected amounts were worked out by
// hand from it.

import assert from 'node:assert/strict'
import path from 'node:path'
import { describe, it as base } from 'vitest'
import { DesignWorkspace } from '../src/design/index.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { makeAgent, modelCalls } from './agent-harness.ts'
import type { AgentHarness } from './agent-harness.ts'
import { openPackData, tmpDir } from './helpers.ts'
import { ok, writePackdata } from './tool-harness.ts'

const it = base.extend('h', () => setup())

const NUCRETE = (meta: number) => ({ id: 'chisel:nucrete', meta, name: 'Nucrete' })
const ITEMS = [
  ...[0, 1, 2, 3].map((meta) => ({ ...NUCRETE(meta), en: 'Nucrete' })),
  { id: 'minecraft:cobblestone', meta: 0, name: 'Cobblestone', en: 'Cobblestone', ores: ['cobblestone'] },
  { id: 'chisel:cobblestone', meta: 1, name: 'Cobblestone Bricks', en: 'Cobblestone Bricks' },
  { id: 'chisel:cobblestone', meta: 2, name: 'Cracked Cobblestone Bricks', en: 'Cracked Cobblestone Bricks' },
  // Not in the group, but has the ore dictionary name the "cobblestone" group accepts
  { id: 'demo:mossy', meta: 0, name: '苔Cobblestone块', en: 'Mossy Cobble', ores: ['cobblestone'] },
  { id: 'minecraft:gravel', meta: 0, name: '沙砾', en: 'Gravel' },
  { id: 'minecraft:furnace', meta: 0, name: '熔炉', en: 'Furnace' },
  { id: 'chisel:chisel', meta: 0, name: 'chisel', en: 'Chisel' },
  { id: 'minecraft:stick', meta: 0, name: '木棍', en: 'Stick' },
]
const SHAPED = 'codechicken.nei.recipe.ShapedRecipeHandler'
const HANDLERS = [{ key: SHAPED, name: '有序合成', mod: 'Minecraft', grid: true, machines: [{ id: 'minecraft:crafting_table', meta: 0 }], recipes: 2, read: 'all' }]
const RECIPES = [
  // #0: 4 gravel make 2 structural concrete /0 (the only pattern the recipe book has a way to make)
  { h: SHAPED, in: [0, 1, 3, 4].map((g) => ({ id: 'minecraft:gravel', meta: 0, n: 1, g })), out: [{ id: 'chisel:nucrete', meta: 0, n: 2 }] },
  // #1: 8 cobblestone make 1 furnace
  { h: SHAPED, in: [0, 1, 2, 3, 5, 6, 7, 8].map((g) => ({ ore: 'cobblestone', n: 1, g, any: [['minecraft:cobblestone', 0]], more: 0 })), out: [{ id: 'minecraft:furnace', meta: 0, n: 1 }] },
]
// In the dataset's order: groups by name, the blocks of a group by id and meta as text
const CARVING = [
  { group: 'cobblestone', ore: 'cobblestone', variants: [{ id: 'chisel:cobblestone', meta: 1, name: 'Cobblestone Bricks' }, { id: 'chisel:cobblestone', meta: 2, name: 'Cracked Cobblestone Bricks' }, { id: 'minecraft:cobblestone', meta: 0, name: 'Cobblestone' }] },
  { group: 'nucrete', variants: [0, 1, 2, 3].map(NUCRETE) },
]

const HOW =
  'A chisel is a hand tool, not a machine and not a recipe: held and right-clicked it opens its own screen (open_screen with "item": the chisel), the blocks go in, and the variant wanted is clicked there (screens manual). Chisels are items: find_item "chisel".'
const COST = 'one block gives one block, nothing else is used up; what a conversion costs the chisel in durability is not in the data'
const POINTER = `   ${HOW} Every block of the group with its id: way "chisel"; in a program, data.chisel of this result, or data.chiselGroupsOf(id).`

function setup(opts: { carving?: boolean } = {}): AgentHarness & { loaded: string[] } {
  const tmp = tmpDir()
  const dir = writePackdata(path.join(tmp.dir, 'packdata'), { items: ITEMS, handlers: HANDLERS, recipes: RECIPES, ...(opts.carving === false ? {} : { carving: CARVING }) })
  const loaded: string[] = []
  const packdata = openPackData(dir, (line) => loaded.push(line))
  useLocalNames(packdata.items)
  const h = makeAgent({ dir: tmp.dir, design: new DesignWorkspace({ dataDir: tmp.dir, packdata }), packdata })
  // No machines nearby; there is a crafting table
  h.game.handlers['world.machines'] = () => ({ machines: [], total: 0 })
  h.game.handlers['world.find'] = () => ({ matches: [{ x: 8, y: 64, z: -4, id: 'minecraft:crafting_table', meta: 0, dist: 3 }], total: 1 })
  h.game.handlers['world.containers'] = () => ({ containers: [], total: 0 })
  return Object.assign(h, { loaded })
}

/** The model runs a program with run_program; returns the value it returned (JSON). */
async function program(h: AgentHarness, code: string): Promise<any> {
  const res = await ok(modelCalls(h, 'run_program', { code }))
  return JSON.parse(/^Returned: (.*)$/ms.exec(res)![1]!)
}

describe('chisel groups', () => {
  it('Looking up how a pattern is made: when the recipe book has no recipe for it, it says truthfully in which chisel group it is, what else is in the group and how a chisel is used; all variants are in way "chisel" and in data', async ({ h }) => {
    assert.ok(h.loaded.includes('Chisel groups: 2 groups, 7 blocks.'), h.loaded.join('\n'))
    const res = await ok(modelCalls(h, 'find_recipes', { query: 'chisel:nucrete/3' }))
    assert.deepEqual(res.split('\n'), [
      'No recipe in the recipe book makes Nucrete [chisel:nucrete/3]. It is made another way:',
      `Chisel — Nucrete [chisel:nucrete/3] is one of the 4 blocks of chisel group "nucrete": a chisel turns any block of the group into any other block of the same group (${COST}).`,
      '   It can be chiselled from any of the other 3: chisel:nucrete/0–2 "Nucrete".',
      POINTER,
    ])
    // Asking for the "chisel" way by name: a line per kind, marking the one asked about
    const all = await modelCalls(h, 'find_recipes', { query: 'chisel:nucrete/3', way: 'chisel' })
    assert.deepEqual(all.content.split('\n'), [
      `Chisel group "nucrete": 4 blocks; Nucrete [chisel:nucrete/3] is one of them. A chisel turns any block of the group into any other (${COST}).`,
      '- Nucrete [chisel:nucrete/0]',
      '- Nucrete [chisel:nucrete/1]',
      '- Nucrete [chisel:nucrete/2]',
      '- Nucrete [chisel:nucrete/3]  ← this one',
      HOW,
    ])
    // In a program: data of the same result has all variants
    assert.deepEqual(await program(h, `return (await tool('find_recipes', { query: 'chisel:nucrete/3' })).data`), {
      item: { id: 'chisel:nucrete/3', name: 'Nucrete' },
      chisel: [{ group: 'nucrete', member: true, variants: [0, 1, 2, 3].map((meta) => ({ id: `chisel:nucrete/${meta}`, name: 'Nucrete' })) }],
    })
  })

  it('The one that has a recipe: the recipe is listed as usual, and the chisel comes last as another way (without ranking); a group that takes an ore name says so', async ({ h }) => {
    const made = (await modelCalls(h, 'find_recipes', { query: 'chisel:nucrete' })).content.split('\n')
    assert.equal(made[0], "Nucrete [chisel:nucrete/0] can be made 1 way(s), 1 recipe(s) in all, and with a chisel (last entry). By way of making:")
    assert.match(made[1]!, /^1\. 有序合成 — 1 recipe\(s\); /)
    assert.equal(made[2], '   #0: 4× Gravel [minecraft:gravel] → 2× Nucrete (per Nucrete: 2 Gravel) — fits your 2x2 grid')
    assert.deepEqual(made.slice(3, 6), [
      `2. Chisel — Nucrete [chisel:nucrete/0] is one of the 4 blocks of chisel group "nucrete": a chisel turns any block of the group into any other block of the same group (${COST}).`,
      '   It can be chiselled from any of the other 3: chisel:nucrete/1–3 "Nucrete".',
      POINTER,
    ])
    // This group accepts the ore dictionary name cobblestone: things with that name can be carved into it too
    const brick = (await modelCalls(h, 'find_recipes', { query: 'chisel:cobblestone/2' })).content.split('\n')
    assert.deepEqual(brick.slice(1, 4), [
      `Chisel — Cracked Cobblestone Bricks [chisel:cobblestone/2] is one of the 3 blocks of chisel group "cobblestone": a chisel turns any block of the group into any other block of the same group (${COST}).`,
      '   It can be chiselled from any of the other 2: chisel:cobblestone/1 "Cobblestone Bricks"; minecraft:cobblestone/0 "Cobblestone".',
      '   The group also takes anything under the ore name cobblestone: such a block can be chiselled into Cracked Cobblestone Bricks [chisel:cobblestone/2] too.',
    ])
    // When finding items: things in a group are marked with the group they are in
    await ok(modelCalls(h, 'find_item', { query: 'Nucrete', limit: 1 }), /\n- Nucrete \[chisel:nucrete\/0\]: 1 recipe\(s\) make it; used in none; chisel group "nucrete"$/)
  })

  it("Looking up what something is good for: besides the recipes that use it, it lists what in its group it can be chiselled into; something that only carries the ore name and isn't in the group can be chiselled into that group too", async ({ h }) => {
    const stone = await program(h, `const r = await tool('find_recipes', { query: 'minecraft:cobblestone', uses: true }); return { text: r.text.split('\\n'), data: r.data }`)
    assert.deepEqual(stone.text, [
      'Cobblestone [minecraft:cobblestone] is an ingredient of 1 recipe(s), in 1 way(s) (the same recipe can be listed more than once in the book):',
      '- 有序合成: 1 recipe(s), e.g. makes Furnace',
      'See the recipes with "way" (one of the names above), narrowed with "output" (a word of a product), "input" (a word of another ingredient) and "circuit" (the programmed circuit number), page by page.',
      'Besides the recipes:',
      `- Chisel — Cobblestone [minecraft:cobblestone] is one of the 3 blocks of chisel group "cobblestone": a chisel turns it into any of the other 2 (${COST}): chisel:cobblestone/1–2 "Cobblestone Bricks", "Cracked Cobblestone Bricks".`,
      POINTER,
    ])
    // In the data each block is written the one way: the meta in the id, left off where the id has only meta 0
    assert.deepEqual(stone.data.chisel, [{ group: 'cobblestone', ore: 'cobblestone', member: true, variants: [{ id: 'chisel:cobblestone/1', name: 'Cobblestone Bricks' }, { id: 'chisel:cobblestone/2', name: 'Cracked Cobblestone Bricks' }, { id: 'minecraft:cobblestone', name: 'Cobblestone' }] }])
    // Mossy cobblestone isn't in the group; it only has the ore dictionary name cobblestone
    const mossy = await program(h, `const r = await tool('find_recipes', { query: 'demo:mossy', uses: true }); return { text: r.text.split('\\n'), member: r.data.chisel.map((g) => [g.group, g.member, g.variants.length]) }`)
    assert.equal(mossy.text[4], `- Chisel — Mossy Cobble [demo:mossy] carries the ore name cobblestone, which chisel group "cobblestone" (3 blocks) takes: a chisel turns it into any block of that group (${COST}): chisel:cobblestone/1–2 "Cobblestone Bricks", "Cracked Cobblestone Bricks"; minecraft:cobblestone/0 "Cobblestone".`)
    assert.deepEqual(mossy.member, [['cobblestone', false, 3]])
    // One that no recipe uses: the chisel is all there is
    const only = await program(h, `const r = await tool('find_recipes', { query: 'chisel:nucrete/2', uses: true }); return r.text.split('\\n').slice(0, 2)`)
    assert.deepEqual(only, [
      'Nothing in the recipe book uses Nucrete [chisel:nucrete/2] as an ingredient. It has another use:',
      `- Chisel — Nucrete [chisel:nucrete/2] is one of the 4 blocks of chisel group "nucrete": a chisel turns it into any of the other 3 (${COST}): chisel:nucrete/0–1, 3 "Nucrete".`,
    ])
    // Things that have nothing to do with the chisel: the result doesn't mention it
    assert.doesNotMatch((await modelCalls(h, 'find_recipes', { query: 'minecraft:furnace' })).content, /chisel|凿子/i)
  })

  it('Looking up groups by item in a program: data.chiselGroupsOf gives the groups it is in with all variants, data.chiselGroups is all groups; these data are listed in data.available', async ({ h }) => {
    const got = await program(
      h,
      `return {
        available: data.available(),
        groups: data.chiselGroups().map((g) => [g.group, g.ore ?? null, g.variants.length]),
        nucrete: data.chiselGroupsOf('chisel:nucrete/3').map((g) => [g.group, g.member, g.variants.map((v) => v.id)]),
        mossy: data.chiselGroupsOf('demo:mossy').map((g) => [g.group, g.member]),
        stick: data.chiselGroupsOf('minecraft:stick'),
      }`,
    )
    assert.deepEqual(got, {
      available: ['items', 'carving'],
      groups: [['cobblestone', 'cobblestone', 3], ['nucrete', null, 4]],
      nucrete: [['nucrete', true, ['chisel:nucrete/0', 'chisel:nucrete/1', 'chisel:nucrete/2', 'chisel:nucrete/3']]],
      mossy: [['cobblestone', false]],
      stick: [],
    })
  })

  it('Counting total materials with a step "chiselled from another of the same group": multiplied down one for one, the chisel doesn\'t count as used up, and its durability is truthfully said to be unknown; things of different groups can\'t be chiselled into each other, and it says which group each is in', async ({ h }) => {
    // 5 of /3 wanted: carved from 5 of /0; /0 is made by #0, 2 per round, so 3 rounds (1 left over) and 12 gravel
    const sum = await program(h, `const r = await tool('total_materials', { query: 'chisel:nucrete/3', count: 5, stock: false, recipes: [0], chisel: [{ id: 'chisel:nucrete/3', from: 'chisel:nucrete/0' }] }); return { ok: r.ok, text: r.text.split('\\n'), data: r.data }`)
    assert.deepEqual(sum.text, [
      "For 5× Nucrete [chisel:nucrete/3]: 2 thing(s) to make in 2 wave(s) (2 named by you); 0 thing(s) NOT DECIDED.",
      'Storage was not looked into (stock: false): everything is counted from nothing.',
      'Raw materials needed (1):',
      '- nothing in the recipe book makes it (1): 12× Gravel [minecraft:gravel]',
      'Missing capability:',
      `- for the chisel steps: a chisel (an item; find_item "chisel"), which is not used up as an ingredient — ${COST}.`,
      'Jobs, 2, by when they can start and by way:',
      'Wave 1 — these take only raw materials and what is in storage:',
      '- 有序合成 (1 job(s)) — in your own 2x2 grid',
      '  - #0 × 3 → 6× Nucrete [chisel:nucrete/0]; 1 left over [named by you]',
      'Wave 2 — these take things made in wave 1 (or earlier):',
      '- chisel:',
      '  - chisel (group "nucrete") × 5 → 5× Nucrete [chisel:nucrete/3], from 5× Nucrete [chisel:nucrete/0] [named by you]',
    ])
    assert.deepEqual(
      { target: sum.data.target, steps: sum.data.steps, raw: sum.data.raw, kept: sum.data.kept, fluids: sum.data.fluids, unused: sum.data.unused },
      {
        target: { id: 'chisel:nucrete/3', count: 5 },
        steps: [
          { recipe: 0, way: '有序合成', rounds: 3, makes: { id: 'chisel:nucrete/0', name: 'Nucrete', count: 6 }, needed: 5, rule: 'named', wave: 1, level: 1 },
          { chisel: { group: 'nucrete', from: { id: 'chisel:nucrete/0', name: 'Nucrete' } }, way: 'chisel', rounds: 5, makes: { id: 'chisel:nucrete/3', name: 'Nucrete', count: 5 }, needed: 5, rule: 'named', wave: 2, level: 0 },
        ],
        raw: [{ id: 'minecraft:gravel', name: 'Gravel', count: 12, why: 'none' }],
        kept: [{ tool: 'chisel', name: 'chisel' }],
        fluids: [],
        unused: [],
      },
    )
    // Only the chisel step and no recipe: the ingredient is another one of the group, wanted ready-made
    const only = await program(h, `const r = await tool('total_materials', { query: 'chisel:cobblestone/2', count: 64, stock: false, chisel: [{ id: 'chisel:cobblestone/2', from: 'demo:mossy' }] }); return r.data.raw`)
    assert.deepEqual(only, [{ id: 'demo:mossy', name: 'Mossy Cobble', count: 64, why: 'none' }])
    // Can't be carved across groups
    const wrong = await program(h, `const r = await tool('total_materials', { query: 'chisel:nucrete/3', chisel: [{ id: 'chisel:nucrete/3', from: 'minecraft:cobblestone' }] }); return [r.ok, r.text]`)
    assert.deepEqual(wrong, [false, 'Nucrete [chisel:nucrete/3] cannot be chiselled from Cobblestone [minecraft:cobblestone]: a chisel only turns a block into another block of the same group. Nucrete [chisel:nucrete/3] is in "nucrete"; Cobblestone [minecraft:cobblestone] is in "cobblestone".'])
    // A block of the step is one kind, written with its meta: an id that has other metas, or any meta, adds up nothing
    const bare = await program(h, `const r = await tool('total_materials', { query: 'chisel:nucrete/3', chisel: [{ id: 'chisel:nucrete/3', from: 'chisel:nucrete' }] }); return [r.ok, r.text]`)
    assert.deepEqual(bare, [false, 'chisel[0].from: "chisel:nucrete" needs its meta: that id has 4 item(s), under meta 0, 1, 2, 3. Write "chisel:nucrete/<meta>" (find_item gives the meta), or "chisel:nucrete/*" where any of them will do.'])
    const any = await program(h, `const r = await tool('total_materials', { query: 'chisel:nucrete/3', chisel: [{ id: 'chisel:nucrete/*', from: 'chisel:nucrete/0' }] }); return [r.ok, r.text]`)
    assert.deepEqual(any, [false, 'chisel[0].id: "chisel:nucrete/*" is any meta of the id, and one kind is needed here: write "chisel:nucrete/<meta>".'])
    // Nothing named, and the recipe book has no recipe for it (it can only be carved): say truthfully that there is
    // none and don't expand it
    const nothing = await program(h, `const r = await tool('total_materials', { query: 'chisel:nucrete/3', stock: false }); return r.text.split('\\n').slice(2, 5)`)
    assert.deepEqual(nothing, ['Nothing is expanded: no recipe is settled for the target itself — nothing in the recipe book makes it.', 'Raw materials needed (1):', '- nothing in the recipe book makes it (1): 1× Nucrete'])
  })

  it("Without these data (the dataset has no chisel groups): everything is as before, looking up how to make something doesn't mention the chisel, and in a program there are no groups", async () => {
    const h = setup({ carving: false })
    assert.equal(h.loaded.some((line) => /chisel/i.test(line)), false)
    assert.equal((await modelCalls(h, 'find_recipes', { query: 'chisel:nucrete/3' })).content, "The recipe book has no recipe that makes Nucrete [chisel:nucrete/3]. \"uses\": true shows what it is used for.")
    assert.deepEqual(await program(h, `return [data.available(), data.chiselGroups(), data.chiselGroupsOf('chisel:nucrete/3')]`), [['items'], [], []])
    const sum = await program(h, `const r = await tool('total_materials', { query: 'chisel:nucrete/3', chisel: [{ id: 'chisel:nucrete/3', from: 'chisel:nucrete/0' }] }); return [r.ok, r.text]`)
    assert.deepEqual(sum, [false, 'There is no chisel data on this brain, so a chisel step cannot be checked.'])
  })
})
