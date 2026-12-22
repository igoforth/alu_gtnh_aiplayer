// "Base methods": the record of how this base makes things (taught by the owner or decided by itself).
// The entry points are the two tools the model uses (base_methods to look, set_base_method to record, change and
// delete), the places it looks at anyway (find_recipes, find_machines, inspect_block),
// the system prompt of each turn, and the panel's /api/methods. The recipe book is fixture-plan.ts's small sample,
// and the base is its fake base.
// What is recorded goes to methods.json in a temporary directory; "restart" means reading the same directory again.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it } from 'vitest'
import { BridgeApi } from '../src/bridge/api.ts'
import { loadPackData } from '../src/packdata/index.ts'
import { ManualStore } from '../src/store/manuals.ts'
import { MemoryStore } from '../src/store/memory.ts'
import { MethodStore } from '../src/store/methods.ts'
import { useLocalNames } from '../src/tools/format.ts'
import { LINE_TOOLS, runTool } from '../src/tools/index.ts'
import { methodsList } from '../src/panel/data-api.ts'
import { partMethodFor } from '../src/tools/methods.ts'
import type { Method } from '../src/store/methods.ts'
import type { LineName } from '../src/tools/index.ts'
import type { ToolContext } from '../src/tools/types.ts'
import { DEFAULT_MANUALS_DIR, FakeGame, chat, makeAgent, told } from './agent-harness.ts'
import { BENDER, P, R, RECIPES, chest, installBase, stack, writePlanFixture } from './fixture-plan.ts'
import { tmpDir } from './helpers.ts'

/** 2027-01-15: the "when" written on the entries. */
const NOW = 1_800_000_000_000
const DAY = '2027-01-15'
const BENDER_AT = { x: BENDER.x, y: BENDER.y, z: BENDER.z }

function setup(t: { onTestFinished(fn: () => void): void }, opts: { dir?: string; recipes?: Record<string, unknown>[] } = {}) {
  const tmp = opts.dir === undefined ? tmpDir() : undefined
  if (tmp) t.onTestFinished(tmp.cleanup)
  const dir = opts.dir ?? tmp!.dir
  if (!fs.existsSync(path.join(dir, 'items.jsonl'))) writePlanFixture(dir)
  // Another recipe book (exported again: other numbers, a few recipes gone)
  if (opts.recipes) fs.writeFileSync(path.join(dir, 'recipes.jsonl'), `${opts.recipes.map((r) => JSON.stringify(r)).join('\n')}\n`)
  const packdata = loadPackData(dir)
  t.onTestFinished(() => packdata.recipes?.close())
  useLocalNames(packdata.items)
  t.onTestFinished(() => useLocalNames(undefined))
  const game = new FakeGame()
  installBase(game, { boxes: [chest([stack(P.steelIngot, 20)])] })
  game.handlers['world.block'] = () => ({ id: 'gregtech:gt.blockmachines', meta: 221, name: 'Basic Bending Machine', loaded: true, tileEntity: true })
  const methods = new MethodStore(dir)
  const ctx = (line: LineName): ToolContext => ({
    botName: 'Alu',
    line,
    bridge: new BridgeApi(game),
    memory: new MemoryStore(dir, () => 300),
    manuals: new ManualStore(DEFAULT_MANUALS_DIR, `${dir}/manuals`),
    packdata,
    methods,
    reminders: { add: (dueAt) => ({ id: 'r1', dueAt }) },
    hooks: {},
    now: () => NOW,
  })
  const run = async (line: LineName, name: string, input: unknown) => {
    const res = await runTool(LINE_TOOLS[line], ctx(line), name, input)
    return { ok: res.isError !== true, text: res.content, lines: res.content.split('\n'), data: res.data as any }
  }
  return { dir, methods, run, packdata }
}

/** The things the owner taught that evening, each recorded as an entry. */
async function teach(s: ReturnType<typeof setup>) {
  // Talk line: the owner said it in chat, and it records it directly
  await s.run('talk', 'set_base_method', { part: 'plate', way: '卷板机', from: 'ingot', by: 'owner', why: 'one ingot per plate' })
  await s.run('talk', 'set_base_method', { part: 'stick', material: 'Steel', way: '压模机', from: 'ingot', by: 'owner', why: 'two rods per ingot' })
  // Work line: decided after looking it up itself, and said by the owner while pointing at a machine
  await s.run('work', 'set_base_method', { ...P.pin, recipe: R.furnacePin, by: 'self', why: 'eight per ingot, the cheapest' })
  await s.run('work', 'set_base_method', { order: ['有序合成', '无序合成', '压模机'], by: 'owner', why: 'by hand uses no power' })
  await s.run('work', 'set_base_method', { machine: BENDER_AT, does: 'only presses plates', feed: { x: 16, y: 65, z: -8 }, collect: { x: 17, y: 64, z: -8 }, keep: 'leave the circuit alone', by: 'owner' })
}

const TAUGHT = [
  "The base's methods: 5 entries (how this base makes things: what your owner taught and what you decided; total_materials follows them).",
  'Kinds of parts (ore-dictionary prefix ← the way that makes it) (2):',
  `- plate ← 卷板机, from ingot — your owner, ${DAY}: one ingot per plate [key part:plate]`,
  `- stick of Steel ← 压模机, from ingot — your owner, ${DAY}: two rods per ingot [key part:stick:Steel]`,
  'Order of ways when nothing more specific applies:',
  `- 有序合成 > 无序合成 > 压模机 — your owner, ${DAY}: by hand uses no power [key order]`,
  'Particular things (thing ← its recipe) (1):',
  `- Steel Pin ← #${R.furnacePin} 烧制: 1× Steel Ingot → 8× Steel Pin — you, ${DAY}: eight per ingot, the cheapest [key thing:demo:pin/0]`,
  'Machines (what each is for) (1):',
  `- Basic Bending Machine at (16,64,-8): only presses plates; feed: (16,65,-8); collect: (17,64,-8); do not touch: leave the circuit alone — your owner, ${DAY} [key machine:16,64,-8]`,
]

describe('base methods', () => {
  it('The four kinds of things the owner teaches (which way a kind of part is made, which recipe for a thing, the general order, what a machine is for) can be recorded by either line, with who decided it, when and why; both lines see the same ones; they are still there after a brain restart', async (t) => {
    const s = setup(t)
    assert.equal((await s.run('talk', 'base_methods', {})).text, "The base's methods are empty: nothing has been recorded yet. set_base_method records an entry.")
    // The name written when recording only has to be recognizable as one of the ways: "压模" is the extruder ("压模机")
    assert.equal((await s.run('talk', 'set_base_method', { part: 'stick', material: 'Steel', way: '压模', from: 'ingot', by: 'owner', why: 'two rods per ingot' })).text, `Recorded in the base's methods: stick of Steel ← 压模机, from ingot — your owner, ${DAY}: two rods per ingot [key part:stick:Steel]`)
    await teach(s)
    assert.deepEqual((await s.run('talk', 'base_methods', {})).lines, TAUGHT)
    assert.deepEqual((await s.run('work', 'base_methods', {})).lines, TAUGHT)
    // Only one kind, and search by words
    assert.deepEqual((await s.run('work', 'base_methods', { kind: 'part', query: 'steel' })).lines, [
      "The base's methods: 5 entries, 1 shown (how this base makes things: what your owner taught and what you decided; total_materials follows them).",
      'Kinds of parts (ore-dictionary prefix ← the way that makes it) (1):',
      TAUGHT[3],
    ])
    // Restart: another one on the same data directory
    const again = setup(t, { dir: s.dir })
    assert.deepEqual((await again.run('work', 'base_methods', {})).lines, TAUGHT)
    // Programs get structured entries
    assert.deepEqual(
      (await again.run('work', 'base_methods', { kind: 'part' })).data.entries.map((m: { key: string; prefix: string; way: string; from: string; by: string; why: string }) => [m.key, m.prefix, m.way, m.from, m.by, m.why]),
      [
        ['part:plate', 'plate', '卷板机', 'ingot', 'owner', 'one ingot per plate'],
        ['part:stick:Steel', 'stick', '压模机', 'ingot', 'owner', 'two rods per ingot'],
      ],
    )
  })

  it('Changing an entry is recording it again under the same key, and the result says which one it replaced; deleting one takes its key; a wrong key is said truthfully', async (t) => {
    const s = setup(t)
    await teach(s)
    // The owner changed his mind: steel rods on the lathe … there is no such way of making as a lathe, so by hand
    // instead
    assert.deepEqual((await s.run('talk', 'set_base_method', { part: 'stick', material: 'Steel', way: '有序合成', by: 'owner', why: 'the extruder is taken' })).lines, [
      `Changed in the base's methods: stick of Steel ← 有序合成 — your owner, ${DAY}: the extruder is taken [key part:stick:Steel]`,
      `It replaces: stick of Steel ← 压模机, from ingot — your owner, ${DAY}: two rods per ingot [key part:stick:Steel]`,
    ])
    assert.equal((await s.run('work', 'set_base_method', { remove: 'part:stick:Steel' })).text, `Removed from the base's methods: stick of Steel ← 有序合成 — your owner, ${DAY}: the extruder is taken [key part:stick:Steel]`)
    assert.deepEqual((await s.run('work', 'base_methods', { kind: 'part' })).data.entries.map((m: { key: string }) => m.key), ['part:plate'])
    const gone = await s.run('work', 'set_base_method', { remove: 'part:gear' })
    assert.deepEqual([gone.ok, gone.text], [false, 'The base\'s methods have no entry with the key "part:gear". base_methods shows the keys.'])
  })

  it("What is wrong can't be recorded, and it says what is wrong: a way whose name isn't recognized or fits several, a recipe that doesn't make the thing, no such recipe, a material without such a part, two kinds given at once, or not saying who decided it", async (t) => {
    const s = setup(t)
    const refused = async (input: Record<string, unknown>) => {
      const res = await s.run('work', 'set_base_method', input)
      assert.equal(res.ok, false, res.text)
      return res.text
    }
    assert.equal(await refused({ part: 'plate', way: '水力压裂', by: 'owner' }), 'no way of making is named "水力压裂": use a name as find_recipes lists the ways (e.g. "Bending Machine", "Shaped Crafting")')
    assert.equal(await refused({ part: 'plate', way: '合成', by: 'owner' }), '"合成" fits several ways: 有序合成, 无序合成, AE 合成. Give the one you mean by its full name')
    assert.equal(await refused({ part: 'plate', material: 'Stel', way: '卷板机', by: 'owner' }), 'No item is registered under the ore name plateStel: "material" is the rest of the ore name after the prefix, e.g. "Steel" in plateSteel.')
    assert.equal(await refused({ ...P.pin, recipe: R.bendSteel, by: 'self' }), `Recipe #${R.bendSteel} (卷板机) does not make Steel Pin [demo:pin]: it is 1× Steel Ingot + circuit 1 → 1× Steel Plate.`)
    assert.equal(await refused({ ...P.pin, recipe: 999, by: 'self' }), 'There is no recipe #999. Take the number from find_recipes (numbers change when the recipe book is re-exported).')
    assert.equal(await refused({ ...P.pin, by: 'self' }), 'A particular thing needs "recipe": the # number of the recipe that makes it (from find_recipes).')
    assert.match(await refused({ part: 'plate', way: '卷板机', order: ['有序合成'], by: 'owner' }), /^Give exactly one of: "part"/)
    assert.equal(await refused({ part: 'plate', way: '卷板机' }), 'Say who decided it: by "owner" (your owner said so) or "self" (you decided).')
    assert.equal(await refused({ machine: { x: 1, y: 2, z: 3 }, by: 'owner' }), 'A machine needs "does": what it is for, in a sentence.')
    assert.deepEqual(s.methods.list(), [])
  })

  it('The places it would look at anyway come with the entry that applies: looking up how to make a thing says what the base decided for it (or its kind of part), and looking at a machine says what it is for, where materials go in and products come out; the ways listed are complete as before', async (t) => {
    const s = setup(t)
    const plain = await s.run('work', 'find_recipes', { ...P.pin })
    await teach(s)
    // Steel pin: a recipe of its own is recorded
    const pin = await s.run('work', 'find_recipes', { ...P.pin })
    assert.equal(pin.lines[1], `The base's methods have a recipe for this thing: #${R.furnacePin} (烧制) — you, ${DAY}: eight per ingot, the cheapest.`)
    // Only this line is added
    assert.deepEqual([pin.lines[0], ...pin.lines.slice(2)], plain.lines)
    // Steel plate: nothing recorded for it alone, but for its kind of part (plate)
    assert.equal((await s.run('talk', 'find_recipes', { ...P.steelPlate })).lines[1], `The base's methods for plate parts: 卷板机, from ingot — your owner, ${DAY}: one ingot per plate.`)
    // Steel rod: the entry limited to a material
    assert.equal((await s.run('talk', 'find_recipes', { ...P.steelRod })).lines[1], `The base's methods for stick parts of Steel: 压模机, from ingot — your owner, ${DAY}: two rods per ingot.`)
    // Something nothing is recorded for: nothing is added
    assert.equal((await s.run('work', 'find_recipes', { ...P.blades })).lines.some((line) => line.includes("base's methods")), false)
    // Looking at machines: the one with an entry has it below
    const machines = await s.run('work', 'find_machines', {})
    const at = machines.lines.findIndex((line) => line.startsWith('- (16,64,-8) "Basic Bending Machine"'))
    assert.equal(machines.lines[at + 1], `    in the base's methods: only presses plates; feed: (16,65,-8); collect: (17,64,-8); do not touch: leave the circuit alone — your owner, ${DAY}`)
    assert.equal(machines.lines.filter((line) => line.includes("base's methods")).length, 1)
    assert.deepEqual((await s.run('talk', 'inspect_block', BENDER_AT)).lines, [
      '(16,64,-8): gregtech:gt.blockmachines/221 "Basic Bending Machine" [tileEntity]',
      `In the base's methods: only presses plates; feed: (16,65,-8); collect: (17,64,-8); do not touch: leave the circuit alone — your owner, ${DAY}`,
    ])
  })

  it('The recipe book is exported again and all numbers change: the recipe recorded is recognized by what it looks like (way, ingredients, products), with its number now; for one whose recipe is gone that is said truthfully, with what it was', async (t) => {
    const s = setup(t)
    await s.run('work', 'set_base_method', { ...P.pin, recipe: R.furnacePin, by: 'self', why: 'eight per ingot, the cheapest' })
    await s.run('work', 'set_base_method', { ...P.shaftShape, recipe: R.shaftShape, by: 'owner' })
    // A newly exported book: two other recipes at the very front, the dark steel plate recipe for the die (shaft) is
    // gone, and all numbers after them have changed
    const added = { h: 'gt.recipe.metalbender', in: [{ ...P.titanPlate, n: 9 }], out: [{ ...P.sheet, n: 1 }], eut: 24, ticks: 56 }
    const reexported = [added, { ...added, in: [{ ...P.titanPlate, n: 8 }] }, ...RECIPES.filter((_, n) => n !== R.shaftShape)]
    const again = setup(t, { dir: s.dir, recipes: reexported })
    const pinNow = reexported.findIndex((r) => r === RECIPES[R.furnacePin])
    assert.notEqual(pinNow, R.furnacePin)
    assert.deepEqual((await again.run('work', 'base_methods', { kind: 'thing' })).lines.slice(2), [
      `- Steel Pin ← #${pinNow} 烧制: 1× Steel Ingot → 8× Steel Pin — you, ${DAY}: eight per ingot, the cheapest [key thing:demo:pin/0]`,
      `- Extruder Shape (Shaft) ← NO LONGER IN THE RECIPE BOOK — it was 有序合成: 4× Dark Steel Plate + 1× Extruder Shape (Rod) + any craftingToolHardHammer (e.g. Hammer) (not used up) → 1× Extruder Shape (Shaft) — your owner, ${DAY} [key thing:miscutils:MU-metaitem.01/32040]`,
    ])
    assert.equal((await again.run('work', 'find_recipes', { ...P.pin })).lines[1], `The base's methods have a recipe for this thing: #${pinNow} (烧制) — you, ${DAY}: eight per ingot, the cheapest.`)
    // The entries the panel gets have the current number (recipeNow) and whether it still matches (stale): null and
    // true when it can't be found again
    const env = { book: again.packdata.recipes, items: again.packdata.items }
    const listed = methodsList(again.methods, env) as { entries: { key: string; recipeNow?: number | null; stale?: boolean }[] }
    assert.deepEqual(listed.entries.map((m) => [m.key, m.recipeNow, m.stale]), [
      ['thing:demo:pin/0', pinNow, false],
      ['thing:miscutils:MU-metaitem.01/32040', null, true],
    ])
    // Without a recipe book there is no judgment, and both fields are absent
    assert.deepEqual(Object.keys((methodsList(again.methods, {}) as { entries: object[] }).entries[0]!).filter((k) => k === 'recipeNow' || k === 'stale'), [])
    assert.equal(
      (await again.run('work', 'find_recipes', { ...P.shaftShape })).lines[1],
      `The base's methods have a recipe for this thing, but it is no longer in the recipe book (it was 有序合成: 4× Dark Steel Plate + 1× Extruder Shape (Rod) + any craftingToolHardHammer (e.g. Hammer) (not used up) → 1× Extruder Shape (Shaft)) — your owner, ${DAY}. [key thing:miscutils:MU-metaitem.01/32040]`,
    )
  })

  it('An entry on "how plates are made" doesn\'t cover double plates, tiny piles of dust and other parts that are kinds of their own; "wires" written as wireGt covers all thicknesses; one limited to a material comes first, then the one with the more specific prefix', () => {
    const part = (prefix: string, material?: string): Method => ({ kind: 'part', key: material ? `part:${prefix}:${material}` : `part:${prefix}`, prefix, way: '卷板机', by: 'owner', at: NOW, why: '', ...(material ? { material } : {}) })
    const hit = (methods: Method[], ore: string) => {
      const found = partMethodFor(methods, [ore])
      return found ? [found.entry.key, found.material] : undefined
    }
    const plate = [part('plate')]
    assert.deepEqual(hit(plate, 'plateSteel'), ['part:plate', 'Steel'])
    assert.equal(hit(plate, 'plateDoubleSteel'), undefined)
    assert.equal(hit([part('dust')], 'dustSmallIron'), undefined)
    // Not the first half of a word: plateau isn't a kind of plate
    assert.equal(hit(plate, 'plateau'), undefined)
    assert.deepEqual(hit([part('wireGt')], 'wireGt01Tin'), ['part:wireGt', '01Tin'])
    assert.deepEqual(hit([part('wireGt'), part('wireGt01')], 'wireGt01Tin'), ['part:wireGt01', 'Tin'])
    assert.deepEqual(hit([part('plate'), part('plateDouble')], 'plateDoubleSteel'), ['part:plateDouble', 'Steel'])
    assert.deepEqual(hit([part('plate'), part('plate', 'Steel')], 'plateSteel'), ['part:plate:Steel', 'Steel'])
    assert.deepEqual(hit([part('plate'), part('plate', 'Steel')], 'plateIron'), ['part:plate', 'Iron'])
  })

  it('"Taken ready-made" and "which way for the same ingredients" can be recorded too: ore dictionary prefixes, ore names and specific items all count, and what is written wrong is explained; looking up how to make a thing says that it is taken ready-made', async (t) => {
    const s = setup(t)
    assert.equal((await s.run('talk', 'set_base_method', { ready: 'ingot', by: 'owner', why: 'counting from nothing, stop at ingots' })).text, `Recorded in the base's methods: ingot parts: taken ready-made, not made — your owner, ${DAY}: counting from nothing, stop at ingots [key ready:ingot]`)
    assert.equal((await s.run('work', 'set_base_method', { ready: 'dustSteel', by: 'self' })).text, `Recorded in the base's methods: dustSteel: taken ready-made, not made — you, ${DAY} [key ready:dustSteel]`)
    assert.equal((await s.run('work', 'set_base_method', { ready: 'gregtech:gt.metaitem.01/2365', by: 'owner' })).text, `Recorded in the base's methods: Magnetic Steel Dust [gregtech:gt.metaitem.01/2365]: taken ready-made, not made — your owner, ${DAY} [key ready:gregtech:gt.metaitem.01/2365]`)
    assert.equal(
      (await s.run('talk', 'set_base_method', { use: '有序合成', over: '压模', noTools: true, by: 'owner', why: 'same materials, and by hand uses no power' })).text,
      `Recorded in the base's methods: same ingredients: 有序合成 over 压模机 (only when the 有序合成 recipe needs no tools) — your owner, ${DAY}: same materials, and by hand uses no power [key same:有序合成>压模机]`,
    )
    const refused = async (input: Record<string, unknown>) => {
      const res = await s.run('work', 'set_base_method', { by: 'owner', ...input })
      assert.equal(res.ok, false, res.text)
      return res.text
    }
    assert.equal(await refused({ ready: 'ingto' }), 'No ore name starts with "ingto": a prefix is the part of an ore name before the material, such as "ingot" in ingotSteel (find_item shows an item\'s ore names).')
    assert.equal(await refused({ ready: 'x:y' }), 'No item x:y is known: give an item id as find_item shows it, or an ore-dictionary prefix such as "ingot".')
    assert.equal(await refused({ use: '有序合成' }), '"use" and "over" go together: the way to use, and the way not to use, when both make a thing from the same ingredients.')
    assert.equal(await refused({ use: '压模机', over: '压模' }), '"use" and "over" are the same way (压模机).')
    assert.equal(await refused({ use: '水力压裂', over: '压模机' }), 'no way of making is named "水力压裂": use a name as find_recipes lists the ways (e.g. "Bending Machine", "Shaped Crafting")')
    assert.match(await refused({ ready: 'ingot', part: 'plate', way: '卷板机' }), /^Give exactly one of: "part" \(a kind of part and the way that makes it\), "ready"/)
    // Looking up how steel ingots are made: it says that they are taken ready-made (by the entry for that prefix)
    assert.equal((await s.run('work', 'find_recipes', { ...P.steelIngot })).lines[1], `The base's methods take ingot parts ready-made (total_materials does not make them) — your owner, ${DAY}: counting from nothing, stop at ingots.`)
    assert.deepEqual((await s.run('work', 'base_methods', { kind: 'ready' })).lines.slice(1), [
      // Entries recorded at the same moment are ordered by key
      'Taken ready-made (not made) (3):',
      `- dustSteel: taken ready-made, not made — you, ${DAY} [key ready:dustSteel]`,
      `- Magnetic Steel Dust [gregtech:gt.metaitem.01/2365]: taken ready-made, not made — your owner, ${DAY} [key ready:gregtech:gt.metaitem.01/2365]`,
      `- ingot parts: taken ready-made, not made — your owner, ${DAY}: counting from nothing, stop at ingots [key ready:ingot]`,
    ])
  })

  it('Every turn both lines\' system prompts have the "Base methods" section: how a kind of part is made and the general order in full, and for specific things and machines only how many there are and how to see them; a new entry is listed at the start of the next turn with the prompt unchanged, and is written into it only once the history was replaced; with none it still says that nothing is recorded', async (t) => {
    const h = makeAgent()
    t.onTestFinished(h.cleanup)
    h.agent.handleEvent(chat('Steve', 'Alu are you there'))
    h.agent.handleEvent(told('Go to the storage'))
    await h.agent.whenIdle()
    const empty = '# Base methods\nA record of how this base makes things: what the owner taught, and what you decided yourself. total_materials follows this record when breaking an item down into its materials; base_methods shows all of it, and set_base_method records, changes or deletes one entry.\n(Nothing recorded yet.)\n\n# Your memory\n'
    for (const system of [h.llm.requests[0]!.system ?? '', h.talk.requests[0]!.system ?? '']) assert.ok(system.includes(empty), system.slice(-500))
    // A few entries are recorded (the store is the one both lines share)
    h.methods.set({ kind: 'part', key: 'part:plate', prefix: 'plate', way: '卷板机', from: 'ingot', by: 'owner', at: NOW, why: 'one ingot per plate' })
    h.methods.set({ kind: 'part', key: 'part:stick:Steel', prefix: 'stick', material: 'Steel', way: '压模机', by: 'self', at: NOW, why: '' })
    h.methods.set({ kind: 'order', key: 'order', ways: ['有序合成', '组装机'], by: 'owner', at: NOW, why: 'by hand uses no power' })
    h.methods.set({ kind: 'ready', key: 'ready:ingot', match: 'prefix', text: 'ingot', by: 'owner', at: NOW, why: 'stop at ingots' })
    h.methods.set({ kind: 'ready', key: 'ready:minecraft:stone', match: 'item', text: 'minecraft:stone', name: '石头', by: 'self', at: NOW + 1, why: '' })
    h.methods.set({ kind: 'same', key: 'same:有序合成>组装机', use: '有序合成', over: '组装机', noTools: true, by: 'owner', at: NOW, why: 'the assembler uses power too' })
    h.methods.set({ kind: 'thing', key: 'thing:demo:pin/0', thing: 'demo:pin/0', name: '钢销', recipe: { ref: 51, way: 'k', wayName: '烧制', in: [], out: [], fin: [], fout: [], text: '1× Steel Ingot → 8× Steel Pin' }, by: 'self', at: NOW, why: '' })
    h.methods.set({ kind: 'machine', key: 'machine:16,64,-8', x: 16, y: 64, z: -8, does: 'only presses plates', by: 'owner', at: NOW, why: '' })
    h.agent.handleEvent(chat('Steve', 'Alu still there?'))
    h.agent.handleEvent(told('Go once more'))
    await h.agent.whenIdle()
    for (const llm of [h.llm, h.talk]) {
      assert.equal(llm.requests.at(-1)!.system, llm.requests[0]!.system)
      const opening = llm.lastUserText(llm.requests.length - 1)
      assert.ok(opening.includes('Base methods, new or changed:\nHow each kind of part is made (2 entries, by ore dictionary prefix):\n- plate ← 卷板机, from ingot (set by the owner: one ingot per plate)\n'), opening)
      assert.equal(opening.includes('only presses plates'), false)
    }
    h.history.clear()
    h.talkHistory.clear()
    h.agent.handleEvent(chat('Steve', 'Alu still there?'))
    h.agent.handleEvent(told('Go once more'))
    await h.agent.whenIdle()
    const section = [
      '# Base methods',
      'A record of how this base makes things: what the owner taught, and what you decided yourself. total_materials follows this record when breaking an item down into its materials; base_methods shows all of it, and set_base_method records, changes or deletes one entry.',
      'How each kind of part is made (2 entries, by ore dictionary prefix):',
      '- plate ← 卷板机, from ingot (set by the owner: one ingot per plate)',
      '- stick (Steel only) ← 压模机 (set by you)',
      'Treated as ready-made, not broken down further: ingot (this whole kind) (set by the owner: stop at ingots); 石头 (minecraft:stone) (set by you)',
      "When two ways use the same materials (tools don't count as materials): use 有序合成, not 组装机, but only when the 有序合成 recipe needs no tools (set by the owner: the assembler uses power too)",
      'When nothing more specific is recorded, the ways in order of preference: 有序合成 > 组装机 (set by the owner: by hand uses no power)',
      'Also recorded: the recipe chosen for 1 specific item and what 1 machine is for. base_methods has the details.',
      '',
      '# Your memory',
    ].join('\n')
    for (const system of [h.llm.requests.at(-1)!.system ?? '', h.talk.requests.at(-1)!.system ?? '']) assert.ok(system.includes(section), system.slice(-700))
    // Which recipe the steel pin uses and what the bending machine is for aren't in the prompt
    assert.equal((h.llm.requests.at(-1)!.system ?? '').includes('only presses plates'), false)
  })
})
