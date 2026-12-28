// What a program the model writes can use besides drawing drafts (test/design.test.ts) and acting in the background
// (test/routine.test.ts): the store kept between programs, shape(), how mistakes are told (a forgotten await, nothing
// returned, calls that failed), and how values are shown.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { describe, it as base, onTestFinished } from 'vitest'
import { DesignWorkspace } from '../src/design/index.ts'
import type { PackData } from '../src/packdata/index.ts'
import { PROGRAM_GLOBALS } from '../src/script/api.ts'
import { programData } from '../src/script/sandbox.ts'
import { PROGRAM_STORE_MAX_KEYS } from '../src/store/program-store.ts'
import { itemKey, useLocalNames, withWrittenIds } from '../src/tools/format.ts'
import { ALL_TOOLS, HELPER_TOOLS, LEGACY_TOOLS, QUERY_TOOLS, noSuchToolInProgram, runTool } from '../src/tools/index.ts'
import type { ProgramToolResult, ToolResult } from '../src/tools/index.ts'
import { DEFAULT_MANUALS_DIR, FakeGame } from './agent-harness.ts'
import { openPackData, tmpDir } from './helpers.ts'
import { fails, NOW, ok, toolContext, writePackdata } from './tool-harness.ts'

const it = base.extend('s', () => setup())

function setup(opts: { dir?: string; limits?: ConstructorParameters<typeof DesignWorkspace>[0]['limits']; packdata?: PackData; arrival?: () => AbortSignal } = {}) {
  const dir = opts.dir ?? tmpDir().dir
  const design = new DesignWorkspace({ dataDir: dir, now: () => NOW, ...(opts.limits ? { limits: opts.limits } : {}), ...(opts.packdata ? { packdata: opts.packdata } : {}) })
  /** How many slow lookups are running now, and the most there were at once. */
  const peak = { now: 0, most: 0 }
  /** The lookups a program can call here: each answers with what it was asked. */
  const answers: Record<string, (input: Record<string, unknown>) => ProgramToolResult | Promise<ProgramToolResult>> = {
    echo: (input) => ({ ok: true, text: `echo ${JSON.stringify(input)}`, data: input }),
    broken: () => ({ ok: false, text: 'the chunk is not loaded\nsecond line' }),
    slow: async (input) => {
      peak.now++
      peak.most = Math.max(peak.most, peak.now)
      await new Promise((resolve) => setTimeout(resolve, 150))
      peak.now--
      return { ok: true, text: 'slow', data: input }
    },
  }
  const ctx = toolContext(new FakeGame(), dir, {
    design,
    ...(opts.arrival ? { arrival: opts.arrival } : {}),
    queryFromProgram: async (name, input) => (await answers[name]?.(input as Record<string, unknown>)) ?? { ok: false, text: `no tool named ${name}` },
  })
  const run = (code: string): Promise<ToolResult> => runTool(ALL_TOOLS, ctx, 'run_program', { code }, { maxResultChars: 30_000 })
  /** Runs a program that has to succeed, and gives what it returned. */
  const returned = async (code: string): Promise<string> => {
    const res = await ok(run(code))
    return /^Returned: ([\s\S]*)$/m.exec(res)?.[1] ?? assert.fail(res)
  }
  return { dir, run, returned, peak }
}

describe('what a program can use', () => {
  it("The names a program finds listed on its global object are the ones api.ts declares; process, module and Buffer aren't there", async ({ s }) => {
    const names = JSON.parse(await s.returned('return Object.keys(globalThis)')) as string[]
    assert.deepEqual([...names].sort(), [...PROGRAM_GLOBALS].sort())
    assert.equal(await s.returned('return [typeof process, typeof module, typeof Buffer, typeof globalThis.constructor].join()'), 'undefined,undefined,undefined,function')
  })

  it('require and fetch say what there is in their place, where a bare "is not defined" would not', async ({ s }) => {
    await fails(s.run("const fs = require('fs')"), /^The program failed at line 1, column \d+: Error: require is not available in programs: they have no files, network or modules\. Look things up with await tool\(name, input\) and data\.\*\n/)
    assert.equal(await s.returned("try { await fetch('http://x/') } catch (e) { return e.message }"), 'fetch is not available in programs: they have no files, network or modules. Look things up with await tool(name, input) and data.*')
  })
})

describe('items in the packdata a program reads', () => {
  /** A rod with one meta, a dust with two, a machine with a structure, and a chisel group of two bricks, one unnamed. */
  function withPackdata() {
    const tmp = tmpDir()
    writePackdata(tmp.dir, {
      items: [
        { id: 'demo:rod', meta: 0, name: '演示杆', en: 'Demo Rod', ores: ['stickDemo'] },
        { id: 'demo:dust', meta: 0, name: '演示粉', en: 'Demo Dust' },
        { id: 'demo:dust', meta: 3, name: '演示细粉', en: 'Fine Demo Dust' },
      ],
      structures: [{ id: 'demo:rig', meta: 0, name: '演示机', tiers: [1], maxTier: 1, size: [2, 1, 1], controller: [0, 0, 0], palette: [{ id: 'minecraft:air', meta: 0 }, { id: 'demo:rig', meta: 0, name: '演示机' }, { id: 'demo:dust', meta: 3 }], runs: [1, 1, 2, 1] }],
      carving: [{ group: 'bricks', ore: 'stickDemo', variants: [{ id: 'demo:brick', meta: 0, name: '演示砖' }, { id: 'demo:brick', meta: 5 }] }],
    })
    const packdata = openPackData(tmp.dir)
    // As when the brain starts: the item table decides which ids are written with their meta
    useLocalNames(packdata.items)
    onTestFinished(() => useLocalNames(undefined))
    return { packdata, ...setup({ packdata }) }
  }

  it('Every item is written as in a tool result: the id carries its meta ("mod:name/meta", the id alone only where it has no other meta) and there is no separate meta; a palette holds blocks, whose id and meta stay apart', async () => {
    const s = withPackdata()
    const got = JSON.parse(await s.returned(`
      const m = data.structure('演示机')
      return { items: data.items(), structures: data.structures(), machine: [m.id, m.name, m.tiers], row: m.rows[0], groups: data.chiselGroups() }`))
    const item = (id: string): unknown => got.items.find((i: { id: string }) => i.id === id)
    assert.deepEqual([item('demo:rod'), item('demo:dust/0'), item('demo:dust/3')], [
      { id: 'demo:rod', name: '演示杆', en: 'Demo Rod', ores: ['stickDemo'] },
      { id: 'demo:dust/0', name: '演示粉', en: 'Demo Dust' },
      { id: 'demo:dust/3', name: '演示细粉', en: 'Fine Demo Dust' },
    ])
    // The ids are the ones every tool result writes (itemKey), in the item table's order
    assert.deepEqual(got.items.map((i: { id: string }) => i.id), s.packdata.items!.all().map((i) => itemKey(i)))
    assert.equal(got.items.some((i: object) => 'meta' in i), false)
    assert.deepEqual(got.structures, [{ id: 'demo:rig', name: '演示机', tiers: [1] }])
    assert.deepEqual(got.machine, ['demo:rig', '演示机', [1]])
    assert.deepEqual(got.row, {
      tiers: [1],
      size: [2, 1, 1],
      controller: [0, 0, 0],
      blocks: [{ id: 'demo:rig', name: '演示机', n: 1 }, { id: 'demo:dust/3', name: '演示细粉', en: 'Fine Demo Dust', n: 1 }],
      palette: [{ id: 'minecraft:air', meta: 0 }, { id: 'demo:rig', meta: 0, name: '演示机' }, { id: 'demo:dust', meta: 3, name: '演示细粉', en: 'Fine Demo Dust' }],
    })
    // A variant the data only has the id of is still an entry with an id. The bricks are not in the item table, which
    // is where an id's other metas are known from: their meta 0 is the id alone
    assert.deepEqual(got.groups, [{ group: 'bricks', ore: 'stickDemo', variants: [{ id: 'demo:brick', name: '演示砖' }, { id: 'demo:brick/5' }] }])
  })

  it('The helpers take an item as that one string, and an id alone is its meta 0; a meta given beside the id is refused with the form to write', async () => {
    const s = withPackdata()
    const got = JSON.parse(await s.returned(`
      const refused = (ask) => { try { ask() } catch (e) { return e.message } }
      return {
        items: ['demo:rod', 'demo:rod/0', 'demo:dust', 'demo:dust/0', 'demo:dust/3', 'demo:dust/9', 'demo:none'].map((id) => data.item(id)?.id ?? null),
        structures: ['demo:rig', 'demo:rig/0', '演示机', 'demo:rig/1', '没有这台'].map((id) => data.structure(id)?.id ?? null),
        groups: ['demo:brick/5', 'demo:brick', 'demo:rod', 'demo:dust/3'].map((id) => data.chiselGroupsOf(id).map((g) => [g.group, g.member])),
        refused: [refused(() => data.item('demo:dust', 3)), refused(() => data.item({ id: 'demo:dust', meta: 3 })), refused(() => data.structure('demo:rig', 0)), refused(() => data.chiselGroupsOf('demo:brick', 5))],
      }`))
    assert.deepEqual(got.items, ['demo:rod', 'demo:rod', 'demo:dust/0', 'demo:dust/0', 'demo:dust/3', null, null])
    assert.deepEqual(got.structures, ['demo:rig', 'demo:rig', 'demo:rig', null, null])
    // The rod is no brick, and carries the ore-dictionary name the group takes
    assert.deepEqual(got.groups, [[['bricks', true]], [['bricks', true]], [['bricks', false]], []])
    assert.deepEqual(got.refused, [
      'data.item: give one item id, written "mod:name/meta"',
      'data.item: give one item id, written "mod:name/meta"',
      'data.structure: give the controller\'s id, written "mod:name/meta", or the machine\'s name',
      'data.chiselGroupsOf: give one item id, written "mod:name/meta"',
    ])
  })

  it('One writer: the packdata handed to a program goes through the function that writes the items of every tool result', () => {
    const rows = [{ id: 'demo:dust', meta: 3, name: 'x' }, { group: 'g', variants: [{ id: 'demo:brick', meta: 5 }] }, { id: 'demo:rig', meta: 0, blocks: [{ id: 'demo:dust', meta: 3, n: 2 }], palette: [{ id: 'demo:dust', meta: 3 }], runs: [1, 2] }]
    const lines = rows.map((row) => JSON.stringify(row)).join('\n')
    assert.deepEqual(programData(lines).split('\n').map((line) => JSON.parse(line)), rows.map((row) => withWrittenIds(row)))
    assert.equal(programData(''), '')
  })
})

describe('the tools a program may call', () => {
  it('Every tool a helper has is one a program may call, apart from the few named here: a lookup added to the helpers without a place in QUERY_TOOLS would be missing in programs', () => {
    // Not for programs: running a program, the talk line's view of the work line, the feedback book, and the two
    // computer tools (they read here, but type for the work line)
    const notInPrograms = ['run_program', 'work_line_status', 'report_problem', 'computer_edit', 'computer_screen']
    const missing = HELPER_TOOLS.map((tool) => tool.name).filter((name) => !QUERY_TOOLS.includes(name))
    assert.deepEqual(missing.sort(), notInPrograms.sort())
  })
})

describe('the names a program may call, as the model is told them', () => {
  it('The programs manual lists exactly the tools a run_program program can call, in both languages', () => {
    const callable = QUERY_TOOLS.filter((name) => !LEGACY_TOOLS.some((old) => old.name === name))
    for (const [file, line] of [['programs.en.md', /^- In run_program a program can call: (.+?)\. A routine/m], ['programs.md', /^- run_program 的程序能调：(.+?)。例程/m]] as const) {
      const listed = line.exec(fs.readFileSync(path.join(DEFAULT_MANUALS_DIR, file), 'utf8'))?.[1]?.split(', ') ?? assert.fail(`${file} lists them`)
      assert.deepEqual(listed, callable, file)
    }
  })

  it('A name that is no tool at all is told as that, with the closest names a program can call; a real tool gets no such text', () => {
    assert.equal(noSuchToolInProgram('list_drawer'), 'There is no tool named "list_drawer". The closest a program here can call: list_drawers, list_orders, list_offers, list_designs. The "programs" manual lists them all.')
    assert.equal(noSuchToolInProgram('no_such_tool_xyz'), 'There is no tool named "no_such_tool_xyz". The "programs" manual lists them all.')
    assert.equal(noSuchToolInProgram('go_to'), undefined)
    assert.equal(noSuchToolInProgram('find_in_storage'), undefined)
  })
})

describe('values kept between programs', () => {
  it('What one program keeps the next one finds, a brain started later on the same data directory too; keys lists them and delete forgets one', async ({ s }) => {
    assert.equal(await s.returned("store.set('stock', { iron: 64, places: [{ x: 1, y: 2, z: 3 }] })\nstore.set('page', 3)\nreturn store.get('nothing') === undefined"), 'true')
    assert.equal(await s.returned("return store.get('stock').places[0].z + store.get('page')"), '6')
    const later = setup({ dir: s.dir })
    assert.equal(await later.returned("return store.keys().map((k) => k.key + ':' + k.chars + ':' + (k.savedAt === 1800000000000))"), '["stock:42:true","page:1:true"]')
    assert.equal(await later.returned("return [store.delete('page'), store.delete('page'), store.keys().length]"), '[true,false,1]')
  })

  it('What a program kept stays kept when it fails afterwards; a Map and a Set are kept as an object and a list', async ({ s }) => {
    await fails(s.run("store.set('progress', { done: new Set([1, 2]), names: new Map([['a', 1]]) })\nthrow new Error('later')"))
    assert.equal(await s.returned("return store.get('progress')"), '{"done":[1,2],"names":{"a":1}}')
  })

  it('The limits say what they are and what to do: a value too large, too many names, a value that is no JSON', async ({ s }) => {
    assert.equal(
      await s.returned("try { store.set('big', 'x'.repeat(200001)) } catch (e) { return e.message }"),
      'store.set("big"): the value is 200003 characters as JSON, and one value holds at most 200000. Keep the fields you need, or split it over several names',
    )
    assert.equal(
      await s.returned(`for (let i = 0; i < ${PROGRAM_STORE_MAX_KEYS}; i++) store.set('k' + i, i)\ntry { store.set('one-more', 1) } catch (e) { return e.message }`),
      'store.set("one-more"): 100 names are kept already, which is the most. Delete some with store.delete(name); store.keys() lists them',
    )
    assert.equal(await s.returned("store.set('k0', 'replaced')\nreturn store.get('k0')"), 'replaced')
    assert.equal(await s.returned('try { store.set("f", undefined) } catch (e) { return e.message }'), 'store.set: undefined cannot be kept; store.delete(name) forgets a name')
    // What JSON would change isn't kept as something else
    assert.equal(await s.returned('const out = []\nfor (const v of [() => 1, { n: NaN }, [12n]]) try { store.set("v", v) } catch (e) { out.push(e.message) }\nreturn out.join(" | ") + " / " + store.get("v")'), 'a function cannot be kept: a kept value is JSON | NaN cannot be kept: a kept value is JSON | a big integer (write it as a number or a text) cannot be kept: a kept value is JSON / undefined')
    assert.equal(await s.returned('try { store.get(7) } catch (e) { return e.message }'), 'store: the name must be a text, e.g. store.set("stock", items)')
  })
})

describe('finding out what a result holds', () => {
  it('shape gives the fields and their types without the contents: a list by its length and what its entries hold, a field only some entries have marked optional', async ({ s }) => {
    const code = `const r = await tool('echo', { machines: [{ x: 1, y: 64, z: -3, name: 'Steam Macerator', active: true, tanks: [] }, { x: 2, y: 64, z: -3, name: 'A machine with quite a long name', active: false, tanks: [{ fluid: 'water', amount: 1000 }], progress: 40 }], total: 2, note: null })
return shape(r.data)`
    assert.equal(await s.returned(code), '{ machines: [2 × { x: 1, y: 64, z: -3, name: "Steam Macerator", active: true, tanks: [], progress?: 40 }], total: 2, note: null }')
    assert.equal(await s.returned("return shape({ a: { b: { c: { d: 1 } } }, list: [[1, 2], [3]], text: 'y'.repeat(30) }, 2)"), '{ a: { b: { 1 fields } }, list: [2 × [2 entries]], text: string(30) }')
    assert.equal(await s.returned('return shape([new Map([[1, 2]]), new Set()])'), '[2 × Map(1)]')
  })
})

describe('mistakes a program is told about', () => {
  it.for([
    ['Reading a result off a tool call that was not awaited says so, in place of "cannot read properties of undefined"', fails, "const r = tool('echo', { n: 1 })\nreturn r.data.n", /^The program failed at line 2, column \d+: TypeError: tool\("echo"\) was not awaited: write const r = await tool\(\.\.\.\) and read r\.data from that\n/],
    ['A program that runs to its end while tool calls it made have no result yet is told how many, which, and what to write', ok, "tool('slow', { n: 1 })\ntool('slow', {})\nreturn 'done'", /^2 tool call\(s\) had no result yet when the program ended \(slow \{"n":1\}; slow \{\}\), so it never saw what they gave: put await before every tool\(\.\.\.\)\.\nReturned: done$/m],
    ['A program that returns and logs nothing is told to return a value', ok, "const r = await tool('echo', { n: 1 })\nr.data", /^The program finished in [\d.]+ s\.\nIt returned nothing and logged nothing: end the program with "return <value>" to see a result\.$/],
    ['Tool calls that failed are named in the result when the program failed on what they left out', fails, "const r = await tool('broken', { x: 1 })\nreturn r.data.items.length", /^The program failed at line 2, column \d+: TypeError: [^\n]+\n(?:Call stack[^\n]*\n)?No draft was saved\. Fix the program and run it again\.\n1 of its 1 tool call\(s\) failed:\n- broken \{"x":1\} → the chunk is not loaded$/],
  ] as const)('%s', async ([, ends, code, told], { s }) => {
    await ends(s.run(code), told)
  })
})

describe('how a program runs', () => {
  it('Several lookups awaited together run at the same time', async ({ s }) => {
    await ok(s.run("const all = await Promise.all([1, 2, 3, 4].map((n) => tool('slow', { n })))\nreturn all.map((r) => r.data.n)"), /^Returned: \[1,2,3,4\]$/m)
    assert.equal(s.peak.most, 4)
  })

  it('A value is shown as JSON with what JSON would lose written out: a Map, a Set, a big integer, a value that contains itself, an unawaited call', async ({ s }) => {
    const code = `const self = { name: 'loop' }
self.me = self
return { map: new Map([['a', 1]]), pairs: new Map([[{ x: 1 }, 2]]), set: new Set(['x']), big: 12n, self, bytes: new Uint8Array([1, 2]), err: new RangeError('no'), nan: NaN, call: tool('echo', {}) }`
    assert.equal(await s.returned(code), '{"map":{"a":1},"pairs":[[{"x":1},2]],"set":["x"],"big":"12n","self":{"name":"loop","me":"[circular]"},"bytes":[1,2],"err":"RangeError: no","nan":"NaN","call":"[promise: not awaited]"}')
  })

  it('The lines of its tool calls do not count toward the limit on output, so a program that makes many calls is not stopped for them; large inputs in calls it never awaits do count', async () => {
    const s = setup({ limits: { outputBytes: 4000 } })
    assert.equal(await s.returned("let n = 0\nfor (let i = 0; i < 200; i++) n += (await tool('echo', { i, pad: 'p'.repeat(40) })).data.i\nreturn n"), '19900')
    await fails(s.run("for (let i = 0; i < 20; i++) { tool('slow', { pad: 'x'.repeat(6000) }); store.keys() }\nreturn 1"), /^The program was stopped: it produced too much output\./)
    await fails(s.run("return 'y'.repeat(20000)"), /^The program was stopped: it produced too much output\./)
  })

  it('A wait inside run_program ends early when a waking event arrives for the line', async () => {
    const arrived = new AbortController()
    const s = setup({ arrival: () => arrived.signal })
    setTimeout(() => arrived.abort(), 120)
    const t0 = Date.now()
    await fails(s.run('await wait(5)\nreturn 1'), /wait ended early: a new event arrived for you to handle after this step/)
    assert.ok(Date.now() - t0 < 2500)
  })
})
