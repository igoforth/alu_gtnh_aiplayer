// The panel in English: the panel modules that run under Node, loaded with English as the panel language, show
// English text, and still read the brain's log lines in either language (old logs and Chinese-speaking bots write
// Chinese). Plus the two pieces that tie the static page to the catalog: index.html's keys and the zho part.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { afterEach, describe, it } from 'vitest'
import { panelCatalog, setFallbackLanguage, translator } from '../src/i18n/index.ts'
import { extract } from '../scripts/i18n/collect.ts'
import { panelModule } from './panel-module.ts'

type Json = Record<string, any>
interface LogModel {
  buildTimeline(entries: Json[]): { items: Json[]; turns: Map<number | string, Json> }
  recentActivity(items: Json[], limit?: number): Json[]
  describeArgs(raw: unknown, itemName?: (id: string, meta: number) => string | undefined): string | undefined
  turnTag(item: Json): string
  msgLabel(item: Json): string
  RELAY_LABELS: Record<string, string>
}
interface Markdown {
  parseInline(text: string): Json[]
}
interface Ui {
  duration(ms: number): string
  taskName(type: string): string
  dimName(dim: number): string
  facing(yaw: number): string
  bus: { on(name: string, fn: () => void): () => void }
}
interface Names {
  itemName(id: string, meta?: number): string | undefined
}

// Loaded once for this file, in English (the panel modules are cached per test file).
setFallbackLanguage('eng')
const model = await panelModule<LogModel>('logmodel.js')
const md = await panelModule<Markdown>('markdown.js')
const ui = await panelModule<Ui>('ui.js')
const names = await panelModule<Names>('names.js')

const PUBLIC = path.join(import.meta.dirname, '..', 'src', 'panel', 'public')

let nextId = 1
let clock = 1_000_000
const e = (kind: string, text: string, extra: Json = {}): Json => ({ id: nextId++, time: (clock += 1000), kind, text, ...extra })

describe('panel in English', () => {
  afterEach(() => setFallbackLanguage('zho'))

  it('labels the lines, the speakers and the relays in English', () => {
    const { items } = model.buildTimeline([
      e('turn', 'Turn 1 started: the owner said: flatten', { turn: 1 }),
      e('turn', 'Turn 2 started: Steve said: hi', { agent: 'talk', turn: 2 }),
      e('turn', 'Turn 3 started: from the talk line: flatten', { agent: 'work', turn: 3 }),
      e('turn', 'Helper h1 started: look up steel', { agent: 'helper', helper: 'h1' }),
    ])
    assert.deepEqual(items.filter((i) => i.type === 'work').map((i) => model.turnTag(i)), ['Model', 'Talk line', 'Work line', 'Helper'])
    assert.equal(model.msgLabel({ role: 'bot', channel: 'whisper', to: 'Steve' }), 'It · whisper to Steve')
    assert.equal(model.msgLabel({ role: 'player', channel: 'public', who: 'Steve' }), 'Steve · public chat')
    assert.equal(model.RELAY_LABELS.question, 'Work line question')
  })

  it('reads English log lines: turn start and end with a model name in parentheses, relays, helper endings', () => {
    const { items, turns } = model.buildTimeline([
      e('turn', 'Turn 5 started (Official (new) / gpt-x): Steve said: design a hut', { agent: 'talk', turn: 5 }),
      e('turn', 'Turn 5 ended (2 model calls, Official (new) / gpt-x): Reached the 1-step limit per turn; step 2 was the closing step', { agent: 'talk', turn: 5 }),
      e('turn', 'Turn 6 started: Steve said: ok', { agent: 'talk', turn: 6 }),
      e('turn', 'Turn 6 ended (1 model call)', { agent: 'talk', turn: 6 }),
      e('relay', 'Work line → talk line (progress note, background only, did not wake it): Still hauling', { agent: 'work', relay: { type: 'progress', from: 'work', to: 'talk' } }),
      e('turn', 'Helper h2 started (gpt-x): compare two recipes', { agent: 'helper', helper: 'h2' }),
      e('turn', 'Helper h2 ended (3 model calls, 2 min 05 s): finished thinking', { agent: 'helper', helper: 'h2' }),
      e('relay', 'Helper h2 → talk line (finished thinking): The cheaper one is the first', { agent: 'helper', helper: 'h2', relay: { type: 'helper', from: 'helper', to: 'talk' } }),
    ])
    const cut = turns.get(5)!
    assert.deepEqual([cut.model, cut.trigger, cut.calls, cut.ending], ['Official (new) / gpt-x', 'Steve said: design a hut', 2, 'Reached the 1-step limit per turn; step 2 was the closing step'])
    assert.deepEqual([turns.get(6)!.calls, turns.get(6)!.ending], [1, undefined])
    const relays = items.filter((i) => i.type === 'relay')
    assert.deepEqual(
      relays.map((r) => [r.text, r.background, r.ending]),
      [
        ['Still hauling', true, undefined],
        ['The cheaper one is the first', false, 'finished thinking'],
      ],
    )
    const helper = turns.get('h:h2')!
    assert.deepEqual([helper.model, helper.trigger, helper.calls, helper.ending], ['gpt-x', 'compare two recipes', 3, 'finished thinking'])
  })

  it('still reads the Chinese log lines that old logs and Chinese-speaking bots write', () => {
    const { turns } = model.buildTimeline([
      e('turn', '第 7 轮开始（官方 / gpt-x）：Steve 说：在吗', { agent: 'talk', turn: 7 }),
      e('turn', '第 7 轮结束（调了 4 次模型，官方 / gpt-x）', { agent: 'talk', turn: 7 }),
    ])
    assert.deepEqual([turns.get(7)!.model, turns.get(7)!.calls], ['官方 / gpt-x', 4])
  })

  it('describes tool arguments, recent activity and guide blocks in English', () => {
    assert.equal(model.describeArgs('{"from":{"x":1,"y":2,"z":3,"slot":2},"to":{"x":4,"y":5,"z":6}}'), 'from (1,2,3) slot 2 · to (4,5,6)')
    assert.equal(model.describeArgs('{"code":"const a = 1\\nreturn a","dry":false}'), 'Program (2 lines) · dry=no')
    assert.equal(model.describeArgs('{"items":[{"id":"a:b"},{"id":"a:c"},{"id":"a:d"},{"id":"a:e"}],"spots":[{"x":1,"y":2,"z":3}]}'), 'a:b, a:c, a:d, etc. (4 in all) · 1 position')
    const { items } = model.buildTimeline([e('run', '', { agent: 'work', source: 'routine', runId: 'r1', run: { id: 'r1', kind: 'routine', name: '', status: 'done', startedAt: clock, endedAt: clock + 10, calls: 1 } })])
    assert.deepEqual(model.recentActivity(items).map((r) => [r.label, r.text]), [['Routine r1', '(no name): 1 call']])
    const game = md.parseInline('[a recipe for [gregtech:gt.metaitem.01/11305] is shown here in the game]')
    assert.deepEqual([game[0]!.t, game[0]!.kind], ['game', 'Recipe'])
  })

  it('formats durations and game words in English', () => {
    assert.deepEqual([ui.duration(400), ui.duration(11_800), ui.duration(125_000), ui.duration(4_320_000)], ['400 ms', '12 s', '2 min 05 s', '1 h 12 min'])
    assert.deepEqual([ui.taskName('haul'), ui.taskName('mystery'), ui.dimName(-1), ui.dimName(7), ui.facing(90)], ['Haul items', 'mystery', 'Nether', 'Dimension 7', 'West'])
  })

  it("shows an item's English name when the server gives one, and the name otherwise", async (t) => {
    const saved = globalThis.fetch
    t.onTestFinished(() => {
      globalThis.fetch = saved
    })
    globalThis.fetch = async () => new Response(JSON.stringify({ names: { 'gregtech:ingot/0': { name: '钢锭', en: 'Steel Ingot' }, 'gregtech:plate/0': '钢板', 'gregtech:rod/0': { name: '钢杆' } } }))
    for (const id of ['gregtech:ingot', 'gregtech:plate', 'gregtech:rod']) assert.equal(names.itemName(id), undefined)
    await new Promise<void>((resolve) => {
      const off = ui.bus.on('names', () => {
        off()
        resolve()
      })
    })
    assert.deepEqual(['gregtech:ingot', 'gregtech:plate', 'gregtech:rod'].map((id) => names.itemName(id)), ['Steel Ingot', '钢板', '钢杆'])
  })
})

describe('panel catalog', () => {
  it('every data-i18n key in index.html is listed in app.js for the collector, and has a zho translation', () => {
    const html = fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8')
    const used = [...html.matchAll(/data-i18n(?:-title|-aria-label)?="([^"]+)"/g)].map((m) => m[1]!.replaceAll('&#39;', "'"))
    assert.ok(used.length > 10)
    const listed = extract([path.join(PUBLIC, 'app.js')]).keys.get('panel')!
    for (const key of used) {
      assert.ok(listed.has(key), `app.js does not list ${key}`)
      assert.ok(panelCatalog('zho')[key], `no zho translation for ${key}`)
    }
    assert.match(html, /<html lang="en">/)
  })

  it('the zho part keeps the original Chinese', () => {
    const zho = translator('panel', 'zho')
    assert.equal(zho('Talk line'), '对话线')
    assert.equal(zho('{{name}}: {{n}} calls', { name: '搬东西', n: 3 }), '搬东西：3 次调用')
    assert.equal(zho('{{m}} min {{s}} s', { m: 2, s: '05' }), '2 分 05 秒')
  })
})
