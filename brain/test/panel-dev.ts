// A whole fake environment for looking at the panel (without the real game or a real model):
//   mock body (mock-bridge, carrying an inventory of items with real ids) ← the real brain (a child process,
//   src/main.ts) ← a proxy ← the browser
//
//   node test/panel-dev.ts [--shape fake|real] [--lines 1|2] [--scene
//   idle|thinking|tools|routine|outage|picture|waiting] [--sample <activity log.jsonl>]
//
// The proxy (127.0.0.1:28771) passes requests on to the brain's panel (127.0.0.1:28772) unchanged; only the endpoints
// about "what it is doing" can be answered from here instead:
//   --shape real    nothing is replaced: what is shown is what the brain really gives (the model is a mock that only
//   knows a few words).
//   --shape fake    (default) /api/status, /api/log, /api/events, /api/runs and /api/runs/records are given from
//   here, in the same shape as the brain's
//                   ("The panel's data API" in docs/BRAIN_SPEC.en.md). That way moments that pass in a flash, like
//                   "thinking about step 3" or "in the middle of a routine", can be held still and looked at.
//                   The timeline is a sample log (--sample, in a shape without model_call and with two entries per
//                   routine step) converted to the current one, followed by a "now" arranged by --scene.
//   --lines 2       in the fake data the single line becomes two, talk and work (docs/TALK_WORK.en.md): each has a
//   model state of its own, and log entries have agent.
// Changing the scene needs no restart: POST /__dev/scene {"name":"routine"}; GET /__dev shows the current settings
// and the panel password.
// Disconnecting the game: POST /__dev/bridge {"up":false}, connecting it again {"up":true}.
//   --blueprints <directory>  puts the .schematic files of this directory into the mock body's blueprints (only reads
//   them, the way the real body does).
//
//   --squad         the bot leads a squad: Beta and Gamma are two more real brains (panels on the brain's port + 1 and
//   + 2, data in squad/ in the data directory) with a few jobs between them. With --shape fake, /api/squad says each is
//   busy with something else.
//
// Only ports reserved for mock services are used (see ports.ts): body 25610, model 25611, the brain's panel 28772,
// proxy 28771.
// Another checkout (worktree) uses a port range of its own: --bridge-port, --llm-port, --brain-port, --port.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { MockBridge, readSchematic } from './mock-bridge.ts'
import { MockLlm } from './mock-llm.ts'
import type { MockReply, RecordedLlmRequest } from './mock-llm.ts'

type Json = Record<string, any>

const BRAIN = path.resolve(import.meta.dirname, '..')
const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`)
  return i !== -1 && process.argv[i + 1] !== undefined ? process.argv[i + 1]! : fallback
}
const SHAPE = arg('shape', 'fake')
const LINES = Number(arg('lines', '1'))
let scene = arg('scene', 'idle')
const DATA_DIR = path.resolve(BRAIN, arg('data', 'data/panel-dev'))
const SAMPLE = path.resolve(BRAIN, arg('sample', 'data/panel-sample/activity-2026-11-11.jsonl'))
const PACKDATA = path.resolve(BRAIN, arg('packdata', process.env.AIPLAYER_PACKDATA ?? 'packdata'))
const BRIDGE_PORT = Number(arg('bridge-port', '25610'))
const LLM_PORT = Number(arg('llm-port', '25611'))
const BRAIN_PORT = Number(arg('brain-port', '28772'))
const PROXY_PORT = Number(arg('port', '28771'))
const BLUEPRINTS = arg('blueprints', '')
const TOKEN = 'mock-token'
const BOT = 'Alu'
const MEMBERS = process.argv.includes('--squad') ? ['Beta', 'Gamma'] : []
const SQUAD_DIR = path.join(DATA_DIR, 'squad')

// ── The mock body: an inventory of items, armor, people nearby, terrain below its feet ──

const bridge = new MockBridge({ port: BRIDGE_PORT, token: TOKEN, bots: [BOT, ...MEMBERS], autoFinishMs: 6000 })
const bot = bridge.bots.get(BOT)!
// Real blueprints: read the way the real body does, and what blueprint.list / read / check answer with
if (BLUEPRINTS) {
  for (const file of fs.readdirSync(BLUEPRINTS).filter((f) => f.endsWith('.schematic'))) {
    const name = file.slice(0, -'.schematic'.length)
    try {
      bridge.blueprints.set(name, readSchematic(name, fs.readFileSync(path.join(BLUEPRINTS, file))))
    } catch (e) {
      bridge.blueprints.set(name, { name, error: e instanceof Error ? e.message : String(e) })
    }
  }
}
bot.pos = { x: -521.5, y: 69, z: 43.5 }
bot.health = 17
bot.food = 15
bot.inventory = [
  { slot: 0, id: 'TConstruct:pickaxe', meta: 0, count: 1, name: 'Steel Pickaxe', durability: 0.83 },
  { slot: 1, id: 'TConstruct:shovel', meta: 0, count: 1, name: 'Steel Shovel', durability: 0.41 },
  { slot: 2, id: 'TConstruct:hatchet', meta: 0, count: 1, name: 'Steel Hatchet', durability: 0.12 },
  { slot: 3, id: 'chisel:diamondChisel', meta: 0, count: 1, name: 'Diamond Chisel', durability: 0.96 },
  { slot: 4, id: 'gregtech:gt.metatool.01', meta: 22, count: 1, name: 'Screwdriver' },
  { slot: 6, id: 'minecraft:torch', meta: 0, count: 48, name: 'Torch' },
  { slot: 7, id: 'minecraft:bread', meta: 0, count: 12, name: 'Bread' },
  { slot: 8, id: 'Backpack:backpack', meta: 0, count: 1, name: 'Backpack' },
  { slot: 9, id: 'minecraft:dirt', meta: 0, count: 64, name: 'Dirt' },
  { slot: 10, id: 'minecraft:dirt', meta: 0, count: 64, name: 'Dirt' },
  { slot: 11, id: 'chisel:dirt', meta: 0, count: 64, name: 'Dirt' },
  { slot: 12, id: 'minecraft:cobblestone', meta: 0, count: 64, name: 'Cobblestone' },
  { slot: 13, id: 'minecraft:planks', meta: 0, count: 37, name: 'Oak Wood Planks' },
  { slot: 14, id: 'minecraft:log', meta: 0, count: 9, name: 'Oak Wood' },
  { slot: 15, id: 'minecraft:glass', meta: 0, count: 16, name: 'Glass' },
  { slot: 18, id: 'gregtech:gt.metaitem.01', meta: 11305, count: 24, name: 'Steel Ingot' },
  { slot: 19, id: 'gregtech:gt.metaitem.01', meta: 17305, count: 6, name: 'Steel Plate' },
  { slot: 20, id: 'gregtech:gt.metaitem.01', meta: 27305, count: 16, name: 'Steel Screw' },
  { slot: 21, id: 'gregtech:gt.metaitem.01', meta: 2032, count: 5, name: 'Iron Dust' },
  { slot: 22, id: 'gregtech:gt.metaitem.01', meta: 2019, count: 2, name: 'Aluminium Dust' },
  { slot: 23, id: 'gregtech:gt.metaitem.01', meta: 5036, count: 3, name: 'Crushed Zinc Ore' },
  { slot: 24, id: 'IC2:itemRecipePart', meta: 12, count: 4, name: 'Shaft (Refined Iron)' },
  { slot: 27, id: 'harvestcraft:wovencottonItem', meta: 0, count: 3, name: 'Woven Cotton' },
  { slot: 28, id: 'Backpack:tannedLeather', meta: 0, count: 5, name: 'Tanned Leather' },
  { slot: 29, id: 'gregtech:gt.integrated_circuit', meta: 1, count: 1, name: 'Programmed Circuit 1' },
  { slot: 30, id: 'minecraft:coal', meta: 1, count: 20, name: 'Charcoal' },
  { slot: 31, id: 'gregtech:gt.blockmachines', meta: 11, count: 2, name: 'LV Machine Hull' },
  { slot: 32, id: 'adventurebackpack:backpackComponent', meta: 6, count: 1, name: 'Copter Blades' },
  { slot: 35, id: 'unknownmod:mystery_widget', meta: 3, count: 7, name: 'Mystery Widget' },
]
bridge.players = [
  { name: '阿露', uuid: 'uuid-owner', dim: 0, pos: { x: -517.5, y: 69, z: 38.5 } },
  { name: 'Steve', uuid: 'uuid-steve', dim: 0, pos: { x: -560.5, y: 71, z: 90.5 } },
  { name: 'Exporter', uuid: 'uuid-exp', dim: -1, pos: { x: 0.5, y: 64, z: 0.5 } },
]
/** Real people who left (POST /__dev/bot { players: false }). */
let awayPlayers: typeof bridge.players = []
/** The GUI it has open (null when none is). */
let openScreen: Json | null = null

bridge.on('bot.status', () => {
  const online = bot.online
  const base = { name: bot.name, uuid: `uuid-${bot.name}`, online, settings: bot.settings, task: bot.task, queue: bot.queue }
  if (!online) return base
  return {
    ...base,
    dim: 0,
    pos: bot.pos,
    block: { x: Math.floor(bot.pos.x), y: Math.floor(bot.pos.y), z: Math.floor(bot.pos.z) },
    yaw: -160,
    pitch: 8,
    onGround: true,
    inWater: false,
    health: bot.health,
    maxHealth: 20,
    food: bot.food,
    xpLevel: 7,
    heldSlot: 0,
    held: bot.inventory.find((i) => i.slot === 0) ?? null,
    inventory: bot.inventory,
    armor: [
      { id: 'minecraft:leather_boots', meta: 0, count: 1, name: 'Leather Boots', durability: 0.7 },
      null,
      { id: 'minecraft:iron_chestplate', meta: 0, count: 1, name: 'Iron Chestplate', durability: 0.9 },
      { id: 'minecraft:iron_helmet', meta: 0, count: 1, name: 'Iron Helmet', durability: 0.55 },
    ],
    freeSlots: 36 - bot.inventory.length,
  }
})
bridge.on('screen.look', () => openScreen ?? { open: false })

/**
 * A piece of fake terrain with ups and downs: grass, a river, sandy banks, a stone path, a few trees, a cobblestone
 * foundation.
 */
bridge.on('world.scan', (p) => {
  const x1 = Math.min(Number(p.x1), Number(p.x2))
  const x2 = Math.max(Number(p.x1), Number(p.x2))
  const z1 = Math.min(Number(p.z1), Number(p.z2))
  const z2 = Math.max(Number(p.z1), Number(p.z2))
  const palette = ['minecraft:grass', 'minecraft:water', 'minecraft:sand', 'minecraft:stonebrick', 'minecraft:log', 'minecraft:cobblestone', 'minecraft:planks', 'chisel:marble', 'gregtech:gt.blockmachines']
  const heights: number[][] = []
  const tops: number[][] = []
  const noise = (x: number, z: number): number => Math.sin(x * 0.19) * 1.6 + Math.cos(z * 0.23) * 1.4 + Math.sin((x + z) * 0.07) * 2.2
  for (let z = z1; z <= z2; z++) {
    const hRow: number[] = []
    const tRow: number[] = []
    for (let x = x1; x <= x2; x++) {
      const river = Math.abs(z - (60 + Math.sin(x * 0.12) * 5))
      let top = 0
      let h = Math.round(69 + noise(x, z))
      if (river < 2.2) {
        top = 1
        h = 66
      } else if (river < 3.6) {
        top = 2
        h = 67
      }
      if (x >= -530 && x <= -512 && z >= 34 && z <= 48 && river >= 3.6) {
        top = (x + z) % 7 === 0 ? 7 : 5
        h = 68
        if (x >= -526 && x <= -520 && z >= 36 && z <= 41) {
          top = 6
          h = 72
        }
      }
      if (x === -510 && river >= 2.2) {
        top = 3
        h = Math.max(h, 68)
      }
      if (top === 0 && (x * 31 + z * 17) % 53 === 0) {
        top = 4
        h += 5
      }
      if (x === -515 && z === 45) {
        top = 8
        h = 69
      }
      hRow.push(h)
      tRow.push(top)
    }
    heights.push(hRow)
    tops.push(tRow)
  }
  return { x1, z1, x2, z2, heights, tops, palette, liquidPalette: [1], stats: { minY: 66, maxY: 78, modeY: 69, meanY: 69.2, columns: (x2 - x1 + 1) * (z2 - z1 + 1), unloaded: 0 }, liquidColumns: 0, tileEntities: [] }
})

function setScreen(on: boolean): void {
  openScreen = on
    ? {
        open: true,
        screen: 'ContainerChisel',
        slotCount: 97,
        slots: [
          ...['minecraft:dirt', 'chisel:dirt', 'chisel:dirt', 'chisel:dirt'].map((id, n) => ({ slot: n, takesNothing: true, item: { id, meta: n > 1 ? n : 0, count: 1, name: 'Dirt' } })),
          ...Array.from({ length: 20 }, (_, n) => ({ slot: 4 + n, takesNothing: true })),
          { slot: 60, item: { id: 'minecraft:dirt', meta: 0, count: 64, name: 'Dirt' } },
          { slot: 61, ghost: true, item: { id: 'gregtech:gt.integrated_circuit', meta: 1, count: 1, name: 'Programmed Circuit 1' } },
          ...bot.inventory.map((i) => ({ slot: 62 + i.slot, own: true, item: { id: i.id, meta: i.meta, count: i.count, name: i.name } })),
        ],
        // What the GUI has besides slots (in the shape of "Controls of a GUI" in docs/PROTOCOL.en.md; the content is
        // made up, to see how the panel draws it)
        controls: [
          { panel: 'basicmachine.fluidextractor.tier.02', key: 'powerSwitch:0', kind: 'switch', value: true },
          { panel: 'basicmachine.fluidextractor.tier.02', key: 'fluidAutoOutput:0', kind: 'switch', value: false },
          { panel: 'basicmachine.fluidextractor.tier.02', key: 'powerfail:0', kind: 'switch', value: false, readOnly: true },
          { panel: 'basicmachine.fluidextractor.tier.02', key: 'cover_panel_west', kind: 'panel', open: false },
          { panel: 'basicmachine.fluidextractor.tier.02', key: 'auto_sync:tank:3', kind: 'fluid', fluid: 'molten.steel', name: 'Molten Steel', amount: 288, capacity: 32000, fills: false, drains: true },
          { panel: 'basicmachine.fluidextractor.tier.02', key: 'auto_sync:tank:4', kind: 'fluid', capacity: 16000, fills: true, drains: false },
          { panel: 'basicmachine.fluidextractor.tier.02', key: 'outputSide', kind: 'choice', value: 'WEST', options: ['NORTH', 'SOUTH', 'WEST', 'EAST'] },
          { panel: 'basicmachine.fluidextractor.tier.02', key: 'progress:0', kind: 'value', value: '37 / 80' },
        ],
      }
    : null
}

// ── Fake data in the current shape ──

interface Entry extends Json {
  id: number
  time: number
  kind: string
  text: string
}

const entries: Entry[] = []
const runFiles = new Map<string, Json[]>()
const runList: Json[] = []
const listeners = new Set<(e: Entry) => void>()
let nextId = 1

function add(e: Omit<Entry, 'id' | 'time'> & { time?: number }): Entry {
  const entry = { ...e, id: nextId++, time: e.time ?? Date.now() } as Entry
  entries.push(entry)
  for (const fn of listeners) fn(entry)
  return entry
}

function update(id: number, patch: Json): void {
  const at = entries.findIndex((e) => e.id === id)
  if (at < 0) return
  entries[at] = { ...entries[at]!, ...patch }
  for (const fn of listeners) fn(entries[at]!)
}

function callText(c: Json): string {
  if (c.state === 'thinking') return `Step ${c.step}: thinking`
  return `Step ${c.step}: ${(c.ms / 1000).toFixed(1)} s, ${c.inputTokens} (${c.cacheReadTokens} from cache) in / ${c.outputTokens} out tokens${c.toolCalls ? `, wants to call ${c.toolCalls} tool${c.toolCalls === 1 ? '' : 's'}` : ''}`
}

/**
 * Converts the sample log to the current shape (the boundaries between steps are guessed from the time between
 * entries: the seconds in which the model was thinking).
 */
function convertSample(file: string): void {
  let rows: Json[]
  try {
    rows = fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter((l) => l.trim().length > 0)
      .map((l) => JSON.parse(l) as Json)
  } catch {
    console.log(`[dev] No sample log (${file}); the timeline starts empty.`)
    return
  }
  // Only up to the owner's last test in the sample (after it there is a run of chat from other tests)
  const cut = rows.findLastIndex((r) => r.kind === 'turn' && r.time < 1794383400000)
  rows = rows.slice(0, cut + 1)
  const shift = Date.now() - 20 * 60_000 - (rows[rows.length - 1]?.time ?? Date.now())
  const routines = new Map<string, { entry: Entry; file: string; records: Json[]; run: Json; pending: Map<string, Json> }>()
  let program: { entry: Entry; file: string; records: Json[]; run: Json; pending: Map<string, Json> } | undefined
  let programs = 0
  const steps = new Map<number, { n: number; lastResultAt: number; callEntry?: Entry; tools: number; tokens: number }>()
  const stepOf = (turn: number, time: number, opens: boolean): number => {
    let s = steps.get(turn)
    if (!s) {
      s = { n: 0, lastResultAt: time, tools: 0, tokens: 2000 + (turn % 7) * 9000 }
      steps.set(turn, s)
    }
    // Something that came more than half a second after the last tool result: the model was thinking again
    if (opens && (s.n === 0 || time - s.lastResultAt > 500)) {
      s.n++
      s.tools = 0
      s.tokens += 1800 + ((turn * 131 + s.n * 977) % 2600)
      const ms = Math.max(600, time - s.lastResultAt)
      const call = { state: 'done', purpose: 'turn', step: s.n, startedAt: s.lastResultAt + shift, ms, model: 'gpt-6-luna', inputTokens: s.tokens, outputTokens: 60 + ((turn * 37 + s.n * 53) % 420), cacheReadTokens: s.n === 1 ? 0 : Math.round(s.tokens * 0.93), stop: 'tool_calls', toolCalls: 0 }
      s.callEntry = add({ kind: 'model_call', turn, step: s.n, time: s.lastResultAt + shift, text: callText(call), call })
    }
    return s.n
  }
  const runRecord = (r: { records: Json[]; pending: Map<string, Json>; run: Json }, row: Json, text: string): void => {
    if (row.kind === 'tool_call') {
      let input: unknown = text
      try {
        input = JSON.parse(text)
      } catch {
        /* arguments that were cut: as they are */
      }
      const rec = { t: 'call', time: row.time + shift, n: ++r.run.calls, tool: row.who, input, ok: true, text: '', ms: 0 }
      r.records.push(rec)
      r.pending.set(row.who, rec)
    } else {
      const rec = r.pending.get(row.who)
      if (!rec) return
      rec.ok = row.isError !== true
      rec.text = row.detail ?? text
      rec.ms = row.time + shift - rec.time
      const task = /^(\w+) \w+ \[(done|failed|canceled)\]/.exec(text)
      if (task) {
        rec.task = task[1]
        r.run.tasks++
      }
      if (!rec.ok) r.run.errors++
    }
  }
  for (const row of rows) {
    const time = row.time + shift
    const text = String(row.text ?? '')
    if (row.kind === 'tool_call' || row.kind === 'tool_result') {
      const routine = /^\[例程 (r\d+)\] ?/.exec(text)
      if (routine) {
        const r = routines.get(routine[1]!)
        if (!r) continue
        runRecord(r, row, text.slice(routine[0].length))
        if (row.kind === 'tool_result' && row.isError) add({ kind: 'tool_result', who: row.who, time, text: text.slice(routine[0].length), detail: row.detail, isError: true, source: 'routine', runId: routine[1] })
        continue
      }
      if (text.startsWith('[程序] ')) {
        if (!program) {
          const id = `p${++programs}`
          const file = `program-${id}.jsonl`
          const run = { id, kind: 'program', name: '', status: 'running', startedAt: time, calls: 0, tasks: 0, errors: 0, file }
          program = { entry: add({ kind: 'run', source: 'program', runId: id, time, text: '', run: { ...run } }), file, records: [{ t: 'start', time, id, kind: 'program', name: '', code: '' }], run, pending: new Map() }
          runFiles.set(file, program.records)
        }
        runRecord(program, row, text.slice(5))
        continue
      }
      if (typeof row.turn === 'number') {
        const s = steps.get(row.turn)
        if (row.kind === 'tool_call') {
          const n = stepOf(row.turn, row.time, true)
          const st = steps.get(row.turn)!
          st.tools++
          if (st.callEntry) update(st.callEntry.id, { call: { ...st.callEntry.call, toolCalls: st.tools }, text: callText({ ...st.callEntry.call, toolCalls: st.tools }) })
          if (st.callEntry) st.callEntry.call.toolCalls = st.tools
          add({ ...row, id: undefined, time, source: 'model', step: n } as any)
        } else {
          // The result of run_program is back: the program run in it ends here
          if (row.who === 'run_program' && program) {
            program.run.status = row.isError ? 'failed' : 'done'
            program.run.endedAt = time
            program.records.push({ t: 'end', time, status: program.run.status, ending: 'the program finished', calls: program.run.calls, tasks: 0, errors: program.run.errors })
            update(program.entry.id, { run: { ...program.run }, text: `Program ${program.run.id}: ${program.run.calls} calls` })
            runList.unshift({ ...program.run })
            program = undefined
          }
          add({ ...row, id: undefined, time, source: 'model', step: s?.n ?? 1 } as any)
          if (s) s.lastResultAt = row.time
        }
        continue
      }
    }
    if (row.kind === 'model_text' && typeof row.turn === 'number') {
      const n = stepOf(row.turn, row.time, true)
      const st = steps.get(row.turn)!
      if (st.callEntry && st.tools === 0) {
        const call = { ...st.callEntry.call, stop: 'end' }
        st.callEntry.call = call
        update(st.callEntry.id, { call, text: callText(call) })
      }
      add({ ...row, id: undefined, time, step: n } as any)
      continue
    }
    if (row.kind === 'turn' && typeof row.turn === 'number' && text.includes('轮开始')) {
      add({ ...row, id: undefined, time } as any)
      steps.set(row.turn, { n: 0, lastResultAt: row.time, tools: 0, tokens: 2000 + (row.turn % 7) * 9000 })
      continue
    }
    const started = /^例程 (r\d+)（([\s\S]*?)）开始在后台跑/.exec(text)
    if (started) {
      const id = started[1]!
      const file = `routine-${new Date(time).toISOString().replace(/\D/g, '').slice(0, 14)}-${id}.jsonl`
      const run = { id, kind: 'routine', name: started[2], status: 'running', startedAt: time, calls: 0, tasks: 0, errors: 0, file }
      add({ kind: 'info', time, text, detail: row.detail, source: 'routine', runId: id, run: { ...run } })
      const r = { entry: add({ kind: 'run', source: 'routine', runId: id, time, text: '', run: { ...run } }), file, records: [{ t: 'start', time, id, kind: 'routine', name: started[2], code: row.detail ?? '' }] as Json[], run, pending: new Map<string, Json>() }
      routines.set(id, r)
      runFiles.set(file, r.records)
      continue
    }
    const ended = /^例程 (r\d+)（([\s\S]*?)）(跑完了|停了)：?([\s\S]*)$/.exec(text)
    if (ended) {
      const r = routines.get(ended[1]!)
      if (r) {
        r.run.status = ended[3] === '跑完了' ? 'done' : 'stopped'
        r.run.endedAt = time
        r.records.push({ t: 'end', time, status: r.run.status, ending: ended[4], calls: r.run.calls, tasks: r.run.tasks, errors: r.run.errors })
        update(r.entry.id, { run: { ...r.run }, text: `Routine ${r.run.id} (${r.run.name}): ${r.run.status === 'done' ? 'finished' : 'stopped'}, tool calls: ${r.run.calls}` })
        add({ kind: row.kind, time, text, detail: row.detail, source: 'routine', runId: r.run.id, run: { ...r.run } })
        runList.unshift({ ...r.run })
        routines.delete(ended[1]!)
        continue
      }
    }
    add({ ...row, id: undefined, time } as any)
  }
  console.log(`[dev] The sample log became ${entries.length} entries in the current shape and ${runFiles.size} program runs.`)
}

// ── The scenes of "now": what the state endpoint answers and what the timeline ends with ──

const MODELS = { talk: { provider: 'mock API', model: 'mock-fast' }, work: { provider: 'mock API', model: 'mock-deep' }, main: { provider: 'mock API', model: 'mock-deep' } }
let live: { agents: Json[] } = { agents: [] }
let ticker: NodeJS.Timeout | undefined
let liveTurn = 900

function idleAgent(agent: string, extra: Json = {}): Json {
  const two = agent !== 'main'
  return {
    agent,
    name: BOT,
    ...(two ? { title: agent === 'talk' ? 'The talk line' : 'The work line', history: agent === 'talk' ? { turns: 12, hasSummary: false, estimatedTokens: 5400, threshold: 60000 } : { turns: 80, hasSummary: true, estimatedTokens: 152000, threshold: 200000 } } : {}),
    model: { state: 'idle', ...MODELS[agent as keyof typeof MODELS], lastCall: { time: Date.now() - 95_000, ok: true, durationMs: agent === 'talk' ? 1400 : 4210, model: 'mock', inputTokens: agent === 'talk' ? 9800 : 48211, outputTokens: 212, cacheReadTokens: agent === 'talk' ? 8800 : 44100 } },
    turn: null,
    pending: 0,
    ...extra,
  }
}

const noBody = (): Json => ({ ...(LINES === 2 ? { waitingAnswer: null, lastReport: lastReport } : {}), routine: null, lastRoutine: runList.find((r) => r.kind === 'routine') ?? null, body: { online: bot.online, task: null, queue: [] } })
/** In the two-line scene, what the work line last sent to the talk line. */
let lastReport: Json | null = null

function setScene(name: string): void {
  scene = name
  clearInterval(ticker)
  setScreen(false)
  const now = Date.now()
  const worker = LINES === 2 ? 'work' : 'main'
  const agents: Json[] = LINES === 2 ? [idleAgent('talk'), idleAgent('work', noBody())] : [idleAgent('main', noBody())]
  const w = agents[agents.length - 1]!
  const turn = ++liveTurn
  const tag = LINES === 2 ? { agent: worker } : {}
  if (name === 'thinking' || name === 'tools') {
    if (LINES === 2) {
      add({ kind: 'command', who: 'Panel', time: now - 31_000, text: 'Chisel all the dirt you carry into chiseled dirt and put it in the chest at (-519,69,85).' })
      add({ kind: 'turn', turn: turn + 1000, agent: 'talk', time: now - 30_500, text: `Turn ${turn + 1000} started (mock API / mock-fast): Your owner says to you from the panel: Chisel all the dirt you carry…`, detail: '[For you to handle]\nYour owner says to you from the panel: Chisel all the dirt you carry into chiseled dirt and put it in the chest at (-519,69,85).\n\n[Current state]\nWork line: idle' })
      const c = { state: 'done', purpose: 'turn', step: 1, startedAt: now - 30_000, ms: 1900, model: 'mock-fast', inputTokens: 5210, outputTokens: 96, cacheReadTokens: 4400, stop: 'tool_calls', toolCalls: 1 }
      add({ kind: 'model_call', turn: turn + 1000, step: 1, agent: 'talk', time: now - 30_000, text: callText(c), call: c })
      add({ kind: 'say', who: BOT, agent: 'talk', turn: turn + 1000, step: 1, time: now - 28_000, text: 'Right, I am off to chisel it.' })
      add({ kind: 'tool_call', turn: turn + 1000, step: 1, agent: 'talk', source: 'model', who: 'tell_worker', time: now - 27_800, text: '{"text":"Chisel all the dirt you carry into chiseled dirt (chisel:dirt) with the diamond chisel and put it in the chest at (-519,69,85)."}' })
      add({ kind: 'relay', agent: 'talk', turn: turn + 1000, step: 1, time: now - 27_750, text: 'Talk line → work line: Chisel all the dirt you carry into chiseled dirt (chisel:dirt) with the diamond chisel and put it in the chest at (-519,69,85).', detail: 'Chisel all the dirt you carry into chiseled dirt (chisel:dirt) with the diamond chisel and put it in the chest at (-519,69,85).\n\n[The owner\'s own words]\n(panel) Chisel all the dirt you carry into chiseled dirt and put it in the chest at (-519,69,85).', relay: { type: 'tell', from: 'talk', to: 'work', quotes: 1 } })
      add({ kind: 'tool_result', turn: turn + 1000, step: 1, agent: 'talk', source: 'model', who: 'tell_worker', time: now - 27_700, text: 'Handed to the working line; it starts now.' })
      add({ kind: 'turn', turn: turn + 1000, agent: 'talk', time: now - 26_000, text: `Turn ${turn + 1000} ended (1 model call, mock API / mock-fast)` })
    } else {
      add({ kind: 'command', who: 'Panel', time: now - 27_000, text: 'Chisel all the dirt you carry into chiseled dirt and put it in the chest at (-519,69,85).' })
    }
    add({ kind: 'turn', turn, ...tag, time: now - 26_000, text: `Turn ${turn} started (mock API / mock-deep): ${LINES === 2 ? 'From the talk line: Chisel all the dirt you carry into chiseled dirt…' : 'Your owner says to you from the panel: Chisel all the dirt you carry…'}`, detail: `[For you to handle]\n${LINES === 2 ? 'From the talk line: Chisel all the dirt you carry into chiseled dirt (chisel:dirt) with the diamond chisel and put it in the chest at (-519,69,85).\nThe owner\'s own words: Chisel all the dirt you carry into chiseled dirt and put it in the chest at (-519,69,85).' : 'Your owner says to you from the panel: Chisel all the dirt you carry into chiseled dirt and put it in the chest at (-519,69,85).'}\n\n[Current state]\nAlu: online in overworld (dim 0) at block (-522,69,43), health 17/20, food 15` })
    const c1 = { state: 'done', purpose: 'turn', step: 1, startedAt: now - 26_000, ms: 6400, model: 'mock-deep', inputTokens: 181204, outputTokens: 412, cacheReadTokens: 176900, cacheWriteTokens: 4100, stop: 'tool_calls', toolCalls: 1 }
    add({ kind: 'model_call', turn, step: 1, ...tag, time: now - 26_000, text: callText(c1), call: c1 })
    add({ kind: 'tool_call', turn, step: 1, ...tag, source: 'model', who: 'read_manual', time: now - 19_500, text: '{"name":"screens"}' })
    add({ kind: 'tool_result', turn, step: 1, ...tag, source: 'model', who: 'read_manual', time: now - 19_450, text: 'Manual "screens": read it to use a screen that no task covers (a chisel, a machine of another mod).', detail: 'Manual "screens": read it to use a screen that no task covers (a chisel, a machine of another mod).\n\nOpen it with open_screen first and look at the slots; Shift-click a slot of your own and the item goes where it belongs in the screen…' })
    const c2 = { state: 'done', purpose: 'turn', step: 2, startedAt: now - 19_400, ms: 5100, model: 'mock-deep', inputTokens: 184460, outputTokens: 158, cacheReadTokens: 181204, stop: 'tool_calls', toolCalls: 2 }
    add({ kind: 'model_call', turn, step: 2, ...tag, time: now - 19_400, text: callText(c2), call: c2 })
    add({ kind: 'tool_call', turn, step: 2, ...tag, source: 'model', who: 'open_screen', time: now - 14_200, text: '{"item":{"id":"chisel:diamondChisel"}}' })
    add({ kind: 'tool_result', turn, step: 2, ...tag, source: 'model', who: 'open_screen', time: now - 14_100, text: 'Screen "ContainerChisel" is open (97 slots in all).', detail: 'Screen "ContainerChisel" is open (97 slots in all).\nIts slots (61):\n- slot 0 (OUTPUT): empty\n- slot 60: empty\n…' })
    add({ kind: 'tool_call', turn, step: 2, ...tag, source: 'model', who: 'click_slot', time: now - 14_000, text: '{"slot":71,"shift":true}' })
    add({ kind: 'tool_result', turn, step: 2, ...tag, source: 'model', who: 'click_slot', time: now - 13_900, text: 'Screen "ContainerChisel" is open (97 slots in all).' })
    setScreen(true)
    if (name === 'thinking') {
      const c3 = { state: 'thinking', purpose: 'turn', step: 3, startedAt: now - 8000 }
      add({ kind: 'model_call', turn, step: 3, ...tag, time: now - 8000, text: callText(c3), call: c3 })
      w.model = { state: 'thinking', ...MODELS[worker as keyof typeof MODELS], turn, step: 3, since: now - 8000, lastCall: { time: now - 14_300, ok: true, durationMs: 5100, model: 'mock-deep', inputTokens: 184460, outputTokens: 158, cacheReadTokens: 181204 } }
      w.turn = { id: turn, startedAt: now - 26_000, steps: 2, maxSteps: 60, ...(LINES === 2 ? { about: 'From the talk line: Chisel all the dirt you carry into chiseled dirt (chisel:dirt) with the diamond chisel and put it in the chest at (-519,69,85).' } : {}) }
    } else {
      const c3 = { state: 'done', purpose: 'turn', step: 3, startedAt: now - 13_800, ms: 4900, model: 'mock-deep', inputTokens: 186020, outputTokens: 122, cacheReadTokens: 184460, stop: 'tool_calls', toolCalls: 1 }
      add({ kind: 'model_call', turn, step: 3, ...tag, time: now - 13_800, text: callText(c3), call: c3 })
      add({ kind: 'tool_call', turn, step: 3, ...tag, source: 'model', who: 'deposit_items', time: now - 8800, text: '{"container":{"x":-519,"y":69,"z":85},"items":[{"id":"chisel:dirt","meta":0,"count":64}]}' })
      w.model = { state: 'tools', ...MODELS[worker as keyof typeof MODELS], turn, step: 3, lastCall: { time: now - 8900, ok: true, durationMs: 4900, model: 'mock-deep', inputTokens: 186020, outputTokens: 122, cacheReadTokens: 184460 } }
      w.turn = { id: turn, startedAt: now - 26_000, steps: 3, maxSteps: 60, ...(LINES === 2 ? { about: 'From the talk line: Chisel all the dirt you carry into chiseled dirt (chisel:dirt) with the diamond chisel and put it in the chest at (-519,69,85).' } : {}) }
      w.body = { online: true, task: { id: 'tmwbq001', type: 'deposit', state: 'running', progress: { done: 2, total: 5, phase: 'walking to the chest' }, startedAt: now - 8700 }, queue: [{ id: 'tmwbq002', type: 'withdraw', state: 'queued' }] }
      w.pending = 1
    }
  } else if (name === 'routine') {
    const id = `r${runList.filter((r) => r.kind === 'routine').length + 1}`
    const file = `routine-live-${id}.jsonl`
    const run: Json = { id, kind: 'routine', name: 'chisel the dirt stack by stack into the chest', status: 'running', startedAt: now - 64_000, calls: 312, tasks: 150, errors: 1, waiting: 'withdraw_items {"container":{"x":-519,"y":69,"z":85},"items":[{"id":"minecraft:dirt","meta":0,"count":64}]}', file, limitMs: 7_200_000 }
    const code = "const chest = {x:-519,y:69,z:85}\nfor (let n = 0; n < 40; n++) {\n  await tool('withdraw_items', {container: chest, items: [{id:'minecraft:dirt', meta:0, count:64}]})\n  await tool('open_screen', {item:{id:'chisel:diamondChisel'}})\n  await tool('click_slot', {slot: 89, shift: true})\n  await tool('click_slot', {slot: 1, shift: true})\n  await tool('close_screen', {})\n  await tool('deposit_items', {container: chest, items: [{id:'chisel:dirt', meta:0, count:64}]})\n  log('done ' + (n + 1))\n}\nreturn 'ok'"
    add({ kind: 'info', time: now - 64_000, ...tag, text: `Routine ${id} (${run.name}) started running in the background.`, detail: code, source: 'routine', runId: id, run: { ...run, calls: 0, tasks: 0, errors: 0, waiting: undefined } })
    const runEntry = add({ kind: 'run', time: now - 64_000, ...tag, source: 'routine', runId: id, text: `Routine ${id} (${run.name}): running`, run: { ...run } })
    add({ kind: 'tool_result', time: now - 31_000, ...tag, who: 'click_slot', source: 'routine', runId: id, isError: true, text: 'No screen is open right now.', detail: 'Arguments: {"slot":89,"shift":true}\n\nNo screen is open right now. A screen can take a moment to appear after opening: look again with open_screen without arguments.' })
    const records: Json[] = [{ t: 'start', time: now - 64_000, id, kind: 'routine', name: run.name, code }]
    const TOOLS = ['withdraw_items', 'open_screen', 'click_slot', 'click_slot', 'close_screen', 'deposit_items']
    for (let n = 1; n <= run.calls; n++) {
      const tool = TOOLS[(n - 1) % TOOLS.length]!
      const task = tool === 'withdraw_items' || tool === 'deposit_items'
      records.push({ t: 'call', time: now - 64_000 + n * 200, n, tool, input: task ? { container: { x: -519, y: 69, z: 85 }, items: [{ id: tool === 'withdraw_items' ? 'minecraft:dirt' : 'chisel:dirt', meta: 0, count: 64 }] } : tool === 'click_slot' ? { slot: n % 2 ? 89 : 1, shift: true } : {}, ok: n !== 157, text: n === 157 ? 'No screen is open right now.' : task ? `tmwb${n} ${tool === 'withdraw_items' ? 'withdraw' : 'deposit'} [done] result={"moved":64}` : 'Screen "ContainerChisel" is open (97 slots in all).', ms: task ? 420 : 48, ...(task ? { task: `tmwb${n}` } : {}) })
      if (n % 6 === 0) records.push({ t: 'log', time: now - 64_000 + n * 200, text: `done ${n / 6}` })
    }
    runFiles.set(file, records)
    w.routine = run
    w.lastRoutine = null
    w.body = { online: true, task: { id: 'tmwbr150', type: 'withdraw', state: 'running', progress: { done: 0, total: 1, phase: 'opening the chest' }, startedAt: now - 900 }, queue: [] }
    // Running: a few more calls per second, with the summary entry updated in place
    ticker = setInterval(() => {
      run.calls += 3
      run.tasks += 1
      const tool = TOOLS[run.calls % TOOLS.length]!
      run.waiting = `${tool} {"container":{"x":-519,"y":69,"z":85}}`
      records.push({ t: 'call', time: Date.now(), n: run.calls, tool, input: {}, ok: true, text: 'ok', ms: 50 })
      update(runEntry.id, { run: { ...run }, text: `Routine ${id} (${run.name}): running, tool calls so far: ${run.calls}` })
      w.body.task = { id: `tmwbr${run.tasks}`, type: run.tasks % 2 ? 'deposit' : 'withdraw', state: 'running', progress: { done: run.tasks % 3, total: 3, phase: run.tasks % 2 ? 'putting into the chest' : 'opening the chest' }, startedAt: Date.now() }
    }, 1000)
  } else if (name === 'waiting' && LINES === 2) {
    // The work line asked a question that nobody has answered yet (that scene ends with a question)
    w.waitingAnswer = { text: 'The blade is done; I have it. Only 13 steel screws are left: shall I make some more?', since: now - 95_000 }
    w.lastReport = { type: 'question', text: 'The blade is done; I have it. Only 13 steel screws are left: shall I make some more?', time: now - 95_000 }
  } else if (name === 'picture' && samplePicture) {
    // It looked at a draft: the tool result has an image, and the block data is stored along with it
    add({ kind: 'command', who: 'Panel', time: now - 20_000, text: 'Look at the cabin draft and tell me which way the door faces.' })
    add({ kind: 'turn', turn, ...tag, time: now - 19_000, text: `Turn ${turn} started (mock API / mock-deep): Your owner says to you from the panel: Look at the cabin draft…` })
    const c = { state: 'done', purpose: 'turn', step: 1, startedAt: now - 19_000, ms: 4200, model: 'mock-deep', inputTokens: 52000, outputTokens: 80, cacheReadTokens: 50000, stop: 'tool_calls', toolCalls: 1 }
    add({ kind: 'model_call', turn, step: 1, ...tag, time: now - 19_000, text: callText(c), call: c })
    add({ kind: 'tool_call', turn, step: 1, ...tag, source: 'model', who: 'view_draft', time: now - 14_500, text: '{"name":"cabin"}' })
    add({ kind: 'tool_result', turn, step: 1, ...tag, source: 'model', who: 'view_draft', time: now - 14_300, text: 'Draft "cabin": 9×7×7, 292 blocks of 5 kinds. A picture of it is attached.', detail: 'Draft "cabin": 9×7×7, 292 blocks of 5 kinds. A picture of it is attached.\n- Oak Wood Planks × 96\n- Cobblestone × 63\n…', pictures: [samplePicture], scenes: [samplePicture] })
    const c2 = { state: 'done', purpose: 'turn', step: 2, startedAt: now - 14_200, ms: 3100, model: 'mock-deep', inputTokens: 53100, outputTokens: 40, cacheReadTokens: 52000, stop: 'tool_calls', toolCalls: 1 }
    add({ kind: 'model_call', turn, step: 2, ...tag, time: now - 14_200, text: callText(c2), call: c2 })
    add({ kind: 'tool_call', turn, step: 2, ...tag, source: 'model', who: 'say', time: now - 11_000, text: '{"message":"The door is in the middle of the south side, two blocks high."}' })
    add({ kind: 'say', who: BOT, time: now - 10_950, text: 'The door is in the middle of the south side, two blocks high.' })
    add({ kind: 'tool_result', turn, step: 2, ...tag, source: 'model', who: 'say', time: now - 10_900, text: 'Said in public chat.' })
    add({ kind: 'turn', turn, ...tag, time: now - 10_000, text: `Turn ${turn} ended (2 model calls, mock API / mock-deep)` })
  } else if (name === 'outage') {
    add({ kind: 'error', ...tag, text: 'The model call failed: HTTP 529 overloaded_error: Overloaded. Trying again in 60 s, or right away if the model settings change.' })
    w.model = { state: 'outage', ...MODELS[worker as keyof typeof MODELS], outage: { failures: 4, since: now - 240_000, nextRetryAt: now + 42_000, lastError: 'HTTP 529 overloaded_error: Overloaded' }, lastCall: { time: now - 18_000, ok: false, errorKind: 'overloaded', error: 'HTTP 529 overloaded_error: Overloaded' } }
    w.pending = 2
  }
  live = { agents }
}

/**
 * A scene with two lines (in the brain's shape: what the talk line writes is say, and exchanges between the lines are
 * relay):
 * the owner speaks → the talk line answers and hands over a job → the work line works (starting a routine) → reports
 * → the talk line passes it on → another job is handed over → the work line finishes and asks a question.
 */
function playTwoLines(): void {
  const t0 = Date.now() - 9 * 60_000
  let t = t0
  const at = (sec: number): number => (t = t0 + sec * 1000)
  const model = (agent: string): string => (agent === 'talk' ? 'mock-fast' : 'mock-deep')
  const call = (agent: string, turn: number, step: number, ms: number, tools: number, input: number, stop = 'tool_calls'): void => {
    const c = { state: 'done', purpose: 'turn', step, startedAt: t, ms, model: model(agent), inputTokens: input, outputTokens: 80 + step * 31, cacheReadTokens: Math.round(input * 0.9), stop, toolCalls: tools }
    add({ kind: 'model_call', agent, turn, step, time: t, text: callText(c), call: c })
    t += ms
  }
  const tool = (agent: string, turn: number, step: number, who: string, args: string, result: string, detail?: string, ms = 60): void => {
    add({ kind: 'tool_call', agent, turn, step, source: 'model', who, time: t, text: args })
    t += ms
    add({ kind: 'tool_result', agent, turn, step, source: 'model', who, time: t, text: result, ...(detail ? { detail } : {}) })
  }
  const say = (turn: number, step: number, text: string): void => void add({ kind: 'say', who: BOT, agent: 'talk', turn, step, time: (t += 40), text })
  const relay = (agent: string, turn: number, step: number, type: string, text: string, extra: Json = {}): void => {
    const head = agent === 'talk' ? 'Talk line → work line' : `Work line → talk line${type === 'question' ? ' (question)' : type === 'result' ? ' (stopped)' : ''}`
    add({ kind: 'relay', agent, turn, step, time: (t += 30), text: `${head}: ${text}`, relay: { type, from: agent, to: agent === 'talk' ? 'work' : 'talk', ...(extra.quotes ? { quotes: extra.quotes } : {}) }, ...(extra.detail ? { detail: extra.detail } : {}) })
    if (agent === 'work') lastReport = { type, text, time: t }
  }
  const start = (agent: string, turn: number, trigger: string): void => void add({ kind: 'turn', agent, turn, time: t, text: `Turn ${turn} started (mock API / ${model(agent)}): ${trigger}`, detail: `[For you to handle]\n${trigger}` })
  const end = (agent: string, turn: number, calls: number): void => void add({ kind: 'turn', agent, turn, time: (t += 20), text: `Turn ${turn} ended (${calls} model call${calls === 1 ? '' : 's'}, mock API / ${model(agent)})` })

  add({ kind: 'info', time: at(-30), text: 'Connected to the game server (mod v0.1.0-mock).' })
  add({ kind: 'event', time: at(0), text: '阿露 joined the server' })
  add({ kind: 'chat', who: '阿露', time: at(20), text: 'Alu, move everything the drawers hold fewer than 128 of into this chest in front of me' })
  at(21)
  start('talk', 41, '阿露 says: Alu, move everything the drawers hold fewer than 128 of into this chest in front of me')
  call('talk', 41, 1, 1800, 1, 6120)
  say(41, 1, 'Right, I will move it and tell you when it is done.')
  tool('talk', 41, 1, 'tell_worker', '{"text":"Move everything the drawer controller at (-511,71,86) manages that there are fewer than 128 of into the chest in front of her. Report how many kinds you moved when done."}', 'Handed to the working line; it starts now.')
  relay('talk', 41, 1, 'tell', 'Move everything the drawer controller at (-511,71,86) manages that there are fewer than 128 of into the chest in front of her. Report how many kinds you moved when done.', { quotes: 1, detail: 'Move everything the drawer controller at (-511,71,86) manages that there are fewer than 128 of into the chest in front of her. Report how many kinds you moved when done.\n\n[The owner\'s own words]\n阿露: Alu, move everything the drawers hold fewer than 128 of into this chest in front of me\n(She stands at (-513,69,93), facing north, pointing at the compressed chest at (-509,69,90))' })
  end('talk', 41, 1)

  start('work', 42, 'From the talk line: Move everything the drawer controller at (-511,71,86) manages that there are fewer than 128 of into the chest…')
  call('work', 42, 1, 5200, 1, 42100)
  tool('work', 42, 1, 'read_manual', '{"name":"routines"}', 'Manual "routines": read it when one job takes dozens of tool calls in a row.', 'Manual "routines": read it when one job takes dozens of tool calls in a row.\n\n…')
  call('work', 42, 2, 4700, 1, 47900)
  tool('work', 42, 2, 'list_drawers', '{"x":-511,"y":71,"z":86,"below":128}', '81 drawer slot(s) hold fewer than 128; these are 1–40.', '81 drawer slot(s) hold fewer than 128; these are 1–40.\n- (-515,70,86) slot 0: 4× Silver Ingot [gregtech:gt.metaitem.01/11054]\n…')
  call('work', 42, 3, 7900, 1, 52300)
  const rid = 'r7'
  const file = 'routine-two-lines-r7.jsonl'
  const run: Json = { id: rid, kind: 'routine', name: 'clear out the low-stock drawer items', status: 'running', startedAt: t, calls: 0, tasks: 0, errors: 0, file }
  tool('work', 42, 3, 'start_routine', '{"name":"clear out the low-stock drawer items","code":"const controller={x:-511,y:71,z:86}…"}', `Routine ${rid} started. It runs in the background; end your turn now.`)
  add({ kind: 'info', agent: 'work', time: t, text: `Routine ${rid} (${run.name}) started running in the background.`, detail: "const controller={x:-511,y:71,z:86}, chest={x:-509,y:69,z:90}\nfor (const s of slots) {\n  await tool('haul_items', {from: s, to: chest})\n}", source: 'routine', runId: rid, run: { ...run } })
  const runEntry = add({ kind: 'run', agent: 'work', time: t, source: 'routine', runId: rid, text: '', run: { ...run } })
  call('work', 42, 4, 2100, 0, 53100, 'end')
  add({ kind: 'model_text', agent: 'work', turn: 42, step: 4, time: t, text: 'The routine is running; I am waiting for its result.' })
  end('work', 42, 4)

  add({ kind: 'chat', who: '阿露', time: at(70), text: 'By the way, how is the blade for the copter pack made?' })
  at(71)
  start('talk', 43, '阿露 says: By the way, how is the blade for the copter pack made?')
  call('talk', 43, 1, 1500, 2, 6900)
  tool('talk', 43, 1, 'find_item', '{"query":"Copter Blades"}', '"Copter Blades" matches 1 item.', '"Copter Blades" matches 1 item.\n- Copter Blades [adventurebackpack:backpackComponent/6]: 1 recipe(s)')
  tool('talk', 43, 1, 'find_recipes', '{"id":"adventurebackpack:backpackComponent","meta":6}', 'Copter Blades can be made 1 way(s).', 'Copter Blades [adventurebackpack:backpackComponent/6] can be made 1 way(s), 1 recipe(s) in all.\n1. 有序合成 — 4× Wrought Iron Rod, 3× Steel Screw, Screwdriver (not consumed)')
  call('talk', 43, 2, 1700, 0, 7800, 'end')
  say(43, 2, 'The blade is made at a crafting table: 4 wrought iron rods, 3 steel screws and a screwdriver. I carry all of it. Shall I make one?')
  end('talk', 43, 2)

  at(118)
  const recs: Json[] = [{ t: 'start', time: run.startedAt, id: rid, kind: 'routine', name: run.name, code: '' }]
  for (let n = 1; n <= 83; n++) recs.push({ t: 'call', time: run.startedAt + n * 900, n, tool: n < 3 ? 'list_drawers' : 'haul_items', input: n < 3 ? { x: -511, y: 71, z: 86, below: 128, page: n } : { from: { x: -515, y: 70, z: 86, slot: n % 4 }, to: { x: -509, y: 69, z: 90 } }, ok: true, text: n < 3 ? '81 drawer slot(s)…' : `tmwc${n} haul [done] result={"moved":${(n * 7) % 120}}`, ms: 850, ...(n < 3 ? {} : { task: `tmwc${n}` }) })
  recs.push({ t: 'end', time: t, status: 'done', ending: 'the program finished', calls: 83, tasks: 81, errors: 0, value: 'moved 81/81 kinds' })
  runFiles.set(file, recs)
  Object.assign(run, { status: 'done', endedAt: t, calls: 83, tasks: 81 })
  update(runEntry.id, { run: { ...run }, text: `Routine ${rid} (${run.name}): finished, tool calls: 83, tasks started: 81` })
  add({ kind: 'info', agent: 'work', time: t, text: `Routine ${rid} (${run.name}) finished: the program finished`, detail: `Routine ${rid} ("${run.name}") finished: the program finished. 83 tool call(s), 81 task(s), 77 s in all.\nIt returned: moved 81/81 kinds; failed []`, source: 'routine', runId: rid, run: { ...run } })
  runList.unshift({ ...run })
  start('work', 44, `A routine you started has a result; look at it and decide what to do next: Routine ${rid} finished…`)
  call('work', 44, 1, 4300, 0, 55800, 'end')
  add({ kind: 'model_text', agent: 'work', turn: 44, step: 1, time: t, text: 'All 81 kinds the drawers held fewer than 128 of are now in the compressed chest at (-509,69,90), none failed. The chest has 12 slots left.' })
  relay('work', 44, 1, 'result', 'All 81 kinds the drawers held fewer than 128 of are now in the compressed chest at (-509,69,90), none failed. The chest has 12 slots left.')
  end('work', 44, 1)
  start('talk', 45, 'The work line has stopped; it left this: All 81 kinds the drawers held fewer than 128 of are now in the compressed chest at (-509,69,90), none failed. The chest has 12 slots left.')
  call('talk', 45, 1, 1300, 0, 8400, 'end')
  say(45, 1, 'Done: all 81 kinds are in the compressed chest in front of you, none failed, and it has 12 slots left.')
  end('talk', 45, 1)

  add({ kind: 'chat', who: '阿露', time: at(150), text: 'Good, make one of those blades then' })
  at(151)
  start('talk', 46, '阿露 says: Good, make one of those blades then')
  call('talk', 46, 1, 1600, 1, 9100)
  say(46, 1, 'Right, making it now.')
  tool('talk', 46, 1, 'tell_worker', '{"text":"Make 1 Copter Blades (adventurebackpack:backpackComponent/6): crafting table, you carry the materials."}', 'Handed to the working line; it starts now.')
  relay('talk', 46, 1, 'tell', 'Make 1 Copter Blades (adventurebackpack:backpackComponent/6): crafting table, you carry the materials.', { quotes: 1, detail: 'Make 1 Copter Blades (adventurebackpack:backpackComponent/6): crafting table, you carry the materials.\n\n[The owner\'s own words]\n阿露: Good, make one of those blades then' })
  end('talk', 46, 1)
  start('work', 47, 'From the talk line: Make 1 Copter Blades (adventurebackpack:backpackComponent/6): crafting table, you carry the materials.')
  call('work', 47, 1, 5600, 1, 58200)
  tool('work', 47, 1, 'craft_item', '{"id":"adventurebackpack:backpackComponent","meta":6,"count":1}', 'Task tmwd001 (craft) started. It runs in the game on its own.')
  end('work', 47, 1)
  add({ kind: 'event', agent: 'work', time: at(166), text: 'Task tmwd001 (craft) finished. Result: crafted 1× Copter Blades' })
  start('work', 48, 'Task tmwd001 (craft) finished.')
  call('work', 48, 1, 3900, 1, 59000)
  tool('work', 48, 1, 'report', '{"text":"The blade is done; I have it. Only 13 steel screws are left: shall I make some more?","question":true}', 'Sent to the talking line; waiting for an answer.')
  relay('work', 48, 1, 'question', 'The blade is done; I have it. Only 13 steel screws are left: shall I make some more?')
  end('work', 48, 1)
  start('talk', 49, 'The work line asks: The blade is done; I have it. Only 13 steel screws are left: shall I make some more?')
  call('talk', 49, 1, 1400, 0, 9800, 'end')
  say(49, 1, 'The blade is done; I have it. Only 13 steel screws are left: shall I make some more?')
  end('talk', 49, 1)
}

// ── Mock model: each line answers by a few fixed rules (only for looking at the panel, not a model) ──

/**
 * Knows these words (all from what the owner says to it), in English or Chinese:
 *   flatten / haul / store     the talk line answers and hands it to the work line; the work line starts a task of
 *   the body and leaves a sentence when done
 *   ask             the work line first asks a question without acting (and waits for the answer); when the owner
 *   says something more, the talk line passes it on and it goes ahead accordingly
 *   routine         the work line starts a routine in the background (a series of queries)
 *   slow            the work line thinks a little longer (6 seconds per step), to see "thinking"
 *   stop            the talk line halts it (stop_work)
 *   look up / how to make      the talk line looks it up and answers itself without disturbing the work line
 *   keep looking    the talk line looks things up step after step until the step limit of the turn; in the wrap-up
 *   step it says a sentence in public chat and writes one to the owner
 *   keep working    handed to the work line, which looks at things step after step until the step limit; in the
 *   wrap-up step it writes how far it got (which the program reports to the talk line for it)
 *                   a lower limit under "Settings → Limits" on the panel shows it faster
 * To anything else the talk line answers with just a sentence.
 */
/**
 * The wrap-up step the program gives when the step limit of a turn is reached: the sentence after the last tool
 * result (closingNote in agent.ts).
 */
const CLOSING_STEP = /This turn has reached the (\d+)-step limit per turn\. You get one more step to wrap up|这一轮到了每轮 (\d+) 步的上限。再给你一步收尾/
/** The heading of what a turn has to deal with, and the headings of the parts after it (context.ts). */
const TO_HANDLE = /\[(?:For you to handle|需要你处理的事)\]/
const BACKGROUND = /\[(?:Recent events|Current state|最近发生的事|当前状态)/
/** What the talk line is told when a helper has ended: its id, how it ended, the first line of what it wrote. */
const HELPER_ENDED = /Helper (h\d+), which you sent out, ([^(\n]+?) \([\s\S]*?(?:What it handed back|The last thing it wrote) \(verbatim; only you can see it\):\n([^\n]*)/
const HELPER_ENDED_ZHO = /你派出去的子思维 (h\d+) ([^（\n]+)（[\s\S]*?(?:它交回的话|它最后写下的话)（原样，只有你看得到）：\n([^\n]*)/
/**
 * The handoff note written by the mock model (with the sections the prompt asks for and made-up content, to see how
 * the panel shows it).
 */
function handover(talk: boolean): string {
  const sections = talk
    ? [
        ['Jobs and requests from the owner and others', '- [00:05] 阿露: "Flatten this ground under my feet for me."\n- [00:06] 阿露: "Take it slowly, and leave the road alone."'],
        ['What was being discussed when this stretch ended', 'The owner asked it to flatten the ground slowly; it answered "Right, I will see to it" and handed it to the work line. The owner then pressed "Stop everything" on the panel.'],
        ['Jobs handed to the work line', '- Flatten (-526,39) to (-519,46), y=69: done the first time; stopped the second time.'],
        ["Questions from the work line and the owner's answers", '- Q: flatten down to which level? A: "Just to y=69".'],
        ['Promises', '(none)'],
        ['Conclusions it found', '- y=69 underfoot; the road next to it is y=68.'],
        ['People', '- 阿露: the owner.'],
      ]
    : [
        ['Jobs and requests from the owner', '- Flatten the ground to y=69 and leave the road alone.'],
        ['What it was doing when this stretch ended', 'The second flattening was stopped; no task is running.'],
        ['Finished', '- t1 flatten: removed 37 blocks.'],
        ['What it changed and has not restored', '(none)'],
        ['Places and things', '- The base (-522,69,43).'],
        ['Facts it found out', '(none)'],
        ["What didn't work, and pitfalls", '(none)'],
        ['Unsolved problems and promises', '(none)'],
      ]
  return `<analysis>In order of time: flattening first, one question about the level, the owner answered y=69, done; then flattening slowly, which was stopped.</analysis>\n<summary>\n${sections.map(([title, body]) => `## ${title}\n${body}`).join('\n\n')}\n</summary>`
}

/** Helper: answers by which step it is at: look at the inventory, list drafts, draw a draft, hand back. */
function helperResponder(messages: any[]): MockReply {
  const step = messages.filter((m) => m.role === 'assistant').length + 1
  const usage = { input: 9000 + step * 2500, output: 160, cacheRead: 8000 }
  const last = messages[messages.length - 1]
  const final = typeof last?.content === 'string' && /reached the \d+-step limit|到了 \d+ 步的上限/.test(last.content)
  if (final || step >= 5) return { text: 'Not finished: reached the step limit.', usage, delayMs: 1500 }
  if (step === 1) return { text: 'First, what I carry and whether there are chests nearby.', toolCalls: [{ name: 'get_status', input: {} }], usage, delayMs: 4000 }
  if (step === 2) return { toolCalls: [{ name: 'list_designs', input: { kind: 'drafts' } }, { name: 'find_item', input: { query: 'Steel Ingot' } }], usage, delayMs: 4000 }
  if (step === 3) {
    const code = `const b = blueprint(5, 4, 5)\nb.fill(0, 0, 0, 4, 0, 4, 'minecraft:cobblestone')\nb.walls(0, 1, 0, 4, 2, 4, 'minecraft:planks')\nb.set(2, 1, 0, null).set(2, 2, 0, null)\nb.fill(0, 3, 0, 4, 3, 4, 'minecraft:stonebrick')\nb.save('storehouse')\nreturn '5×4×5'`
    return { text: 'None of the existing drafts fits, so I will draw a 5×5 one.', toolCalls: [{ name: 'run_program', input: { code } }], usage, delayMs: 5000 }
  }
  return {
    text: 'The draft "storehouse" is drawn: 5×4×5, cobblestone floor, plank walls, stone brick roof, a doorway on the south side.\nMaterials: 25 cobblestone, 30 planks, 25 stone bricks; the 37 planks carried are enough, the cobblestone has to come from the warehouse.\nIt would go well east of the row of compressed chests south of the main base; hand it to the work line once the owner agrees.',
    usage,
    delayMs: 3000,
  }
}

function twoLineResponder(req: RecordedLlmRequest): MockReply {
  const messages: any[] = Array.isArray(req.body?.messages) ? req.body.messages : []
  const last = messages[messages.length - 1]
  const text = typeof last?.content === 'string' ? last.content : Array.isArray(last?.content) ? last.content.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('\n') : ''
  const afterTool = last?.role === 'tool'
  const tools: string[] = Array.isArray(req.body?.tools) ? req.body.tools.map((t: any) => t?.function?.name ?? t?.name) : []
  // Writing a handoff note (compacting history, a trial on the panel): with the sections asked for; other calls
  // without tools (testing the connection) get a sentence
  if (tools.length === 0) {
    const system = String(messages.find((m) => m.role === 'system')?.content ?? req.body?.system ?? '')
    if (/handoff note|交接记录/.test(system)) return { text: handover(/talk line|对话线/.test(system.slice(0, 80))), delayMs: 2500, usage: { input: 30000, output: 1800 } }
    return { text: 'pong' }
  }
  const talk = tools.includes('tell_worker')
  // (Opening messages of several turns may be merged into one, see below: the last part counts)
  const todo = text.split(TO_HANDLE).at(-1)?.split(BACKGROUND)[0] ?? ''
  // A helper sent off by the talk line: looks things up step by step, draws a draft and hands back a text (a few
  // seconds per step, to see "thinking")
  const system = String(messages.find((m) => m.role === 'system')?.content ?? '')
  if (/^(?:You are the part of .+?'s mind that she sent out to think about one thing|你是 \S+ 派出去专门想一件事的那部分心思)/.test(system)) return helperResponder(messages)
  const usage = { input: talk ? 6200 : 48000, output: 90, cacheRead: talk ? 5400 : 45000 }

  // What the message that starts this turn (not what follows tool results) has to be dealt with
  const textIn = (m: any): string => (typeof m?.content === 'string' ? m.content : Array.isArray(m?.content) ? m.content.filter((p: any) => p?.type === 'text').map((p: any) => p.text).join('\n') : '')
  // (When the last turn ended with an empty text, the opening messages of both turns are merged into one: take the
  // last part)
  const turnOpening = textIn([...messages].reverse().find((m) => m.role === 'user' && TO_HANDLE.test(textIn(m))))
  const openingTodo = turnOpening.split(TO_HANDLE).at(-1)?.split(BACKGROUND)[0] ?? ''
  // "keep looking" and "keep working": the step limit is reached and the wrap-up step is given; the talk line says a
  // sentence in public chat and writes one to the owner, the work line writes how far it got
  const closing = CLOSING_STEP.exec(text)
  if (closing) {
    const limit = closing[1] ?? closing[2]
    const asked = messages.filter((m) => m.role === 'assistant').length
    return talk
      ? { text: `Looked things up for ${asked} steps and reached the ${limit}-step limit per turn: checked what I carry and the surroundings, the draft is not drawn yet.`, toolCalls: [{ name: 'say', input: { text: 'I reached the step limit halfway: checked what I carry and the surroundings, the draft is not drawn yet. Call me and I will go on' } }], usage, delayMs: 4000 }
      : { text: `Looked at the status ${asked} times and reached the limit; no work started yet.`, usage, delayMs: 4000 }
  }
  if ((talk ? /keep looking|一直查/i : /keep working|一直干/i).test(openingTodo)) return { text: afterTool ? '' : 'One step at a time.', toolCalls: [{ name: 'get_status', input: {} }], usage, delayMs: 800 }

  if (talk) {
    if (afterTool) {
      // Noted on the list, or a helper was sent off: just answer
      const asked = messages[messages.length - 2]?.tool_calls?.[0]?.function?.name
      return { text: asked === 'todo' ? 'Noted.' : asked === 'start_helper' ? 'Sent part of my mind to think about it; I will tell you when it is done.' : '', usage }
    }
    // The helper handed back: answer the owner with the first sentence of it (written on the panel only)
    const ended = HELPER_ENDED.exec(todo) ?? HELPER_ENDED_ZHO.exec(todo)
    if (ended) return { text: `Helper ${ended[1]} ${ended[2]}: ${ended[3]}`, usage }
    if (/Helper h\d+, which you sent out|你派出去的子思维 h\d+/.test(todo)) return { text: 'That helper did not finish thinking; I can send another if you want.', usage }
    // The owner says "note down: …": put it on the to-do list (also first when it arrives together with something
    // from the work line)
    // The owner says "quietly tell someone: …": whisper to that player in the game
    const secret = /(?:from the panel|对你说)[:：]\s*(?:quietly tell|悄悄告诉)\s*(\S+?)\s*[:：，,]\s*([^\n]+)/i.exec(todo)
    if (secret) return { toolCalls: [{ name: 'whisper', input: { player: secret[1]!, message: secret[2]!.trim() } }], usage }
    const remember = /(?:from the panel|对你说)[:：]\s*(?:note down|记(?:一下|上))[:：，,]?\s*([^\n]+)/i.exec(todo)
    if (remember) return { toolCalls: [{ name: 'todo', input: { add: [{ text: remember[1]!.trim() }] } }], usage }
    const fromWorker = /(?:The work line|with the work line|干活线)(.*?)[:：]\s*([\s\S]*)/.exec(todo)
    if (fromWorker) {
      const body = fromWorker[2]!.split('\n')[0]!.slice(0, 120)
      if (/^ asks\b|提问|问你/.test(fromWorker[1]!)) return { text: `It asks: ${body} What do you say?`, usage }
      if (/went wrong with the work line|状况/.test(todo)) return { text: `Something went wrong: ${body}`, usage }
      return { text: `From the work line: ${body}`, usage }
    }
    const said = /(?:says|whispers to you|says to you from the panel|说)[:：]\s*([\s\S]*)/.exec(todo)?.[1]?.split('\n')[0]?.trim() ?? todo.trim().slice(0, 80)
    if (/\bstop\b|停/i.test(said)) return { text: 'Right, stopping everything.', toolCalls: [{ name: 'stop_work', input: { reason: 'the owner said stop' } }], usage }
    // "think about …", "design …", "work out …": send off a helper to think (with the owner's original words in the
    // task)
    if (/^(?:think about|design|work out|想想|设计|算算)/i.test(said)) return { toolCalls: [{ name: 'start_helper', input: { task: `The owner said on the panel: ${said}\nThe main warehouse is the row of compressed chests south of (-522,69,43). Look things up and work them out properly, and name the draft once it is drawn.` } }], usage }
    if (/look up|how to make|查|怎么做/i.test(said)) return { toolCalls: [{ name: 'find_item', input: { query: 'Steel Ingot' } }], usage }
    if (/\b(?:flatten|haul|move|store|ask|routine|slow|slowly|make|get|chisel|keep working)\b|y=\d+|平|搬|存|问|例程|慢|做|拿|凿|干/i.test(said)) return { text: 'Right, I will see to it.', toolCalls: [{ name: 'tell_worker', input: { text: said } }], usage }
    return { text: 'I am here. (I am a mock model and only know the words "flatten", "haul", "ask", "routine", "slow", "stop" and "look up".)', usage }
  }

  // Work line
  // Whether this turn is a "slow" one: look at what it was given at the start of this turn (what was said earlier
  // doesn't count)
  const opening = [...messages].reverse().find((m) => m.role === 'user')
  const openingText = typeof opening?.content === 'string' ? opening.content : ''
  const slow = /\bslow(?:ly)?\b|慢/i.test(openingText.split(TO_HANDLE).at(-1)?.split(BACKGROUND)[0] ?? '') ? { delayMs: 6000 } : {}
  // The to-do list woke it (it was idle with unfinished items on the list): don't act and don't leave anything (which
  // would wake the talk line and make it say something in chat)
  if (!afterTool && /You have stopped \(|工作清单上还有/.test(todo)) return { text: '', usage }
  if (afterTool) {
    const result = typeof last.content === 'string' ? last.content : ''
    // A task or routine was started: this turn ends here, to be woken again when it ends
    // A task was started: leave "started" (the task is still running, so this reaches the talk line only as
    // background); a routine was started or a question asked: this turn ends here
    if (/Task \S+ \(flatten\) started/i.test(result)) return { text: 'Flattening has started; I will look again when it is done.', usage, ...slow }
    if (/started|runs in the background|waiting for an answer|Sent to/i.test(result)) return { text: '', usage, ...slow }
    if (/You are at|Within \d+ blocks/.test(result)) return { text: 'Looked around; nothing that matters nearby.', usage, ...slow }
    return { text: '', usage, ...slow }
  }
  if (/Task \S+ \([^)]*\) finished|完成了/.test(todo)) return { text: 'Done, no errors.', usage, ...slow }
  if (/Task \S+ \([^)]*\) failed|失败了/.test(todo)) return { toolCalls: [{ name: 'report', input: { text: 'That task did not work out. Shall I try another way?', question: true } }], usage, ...slow }
  if (/Routine r\d+ .*(?:finished|stopped)|例程.*(有结果|跑完|停)/.test(todo)) return { text: 'The routine finished: looked around 6 times, no errors.', usage, ...slow }
  if (/被叫停|stopped/i.test(todo)) return { text: '', usage }
  if (/\broutine\b|例程/i.test(todo)) {
    return { toolCalls: [{ name: 'start_routine', input: { name: 'take a look around', code: "for (let n = 0; n < 6; n++) {\n  const r = await tool('look_around', {})\n  log('look ' + (n + 1) + ': ' + r.text.slice(0, 30))\n  await tool('get_status', {})\n}\nreturn 'looked 6 times'" } }], usage, ...slow }
  }
  if (/\bask\b|问/i.test(todo) && !/\banswer\b|\bdown to\b|\bjust\b|回答|平到|就/i.test(todo)) return { toolCalls: [{ name: 'report', input: { text: 'Flatten down to which level? It is y=69 underfoot and y=68 on the road next to it.', question: true } }], usage, ...slow }
  if (/\b(?:haul|move|store)\b|搬|存/i.test(todo)) return { toolCalls: [{ name: 'look_around', input: {} }, { name: 'deposit_items', input: { container: { x: 12, y: 64, z: -4 }, items: [{ id: 'minecraft:dirt', count: 64 }] } }], usage, ...slow }
  if (/\bflatten\b|平|y=\d+/i.test(todo)) return { toolCalls: [{ name: 'flatten_area', input: { x1: -526, z1: 39, x2: -519, z2: 46, y: 69 } }], usage, ...slow }
  return { text: 'I do not know what you want me to do.', usage, ...slow }
}

// ── The proxy ──

function forward(req: http.IncomingMessage, res: http.ServerResponse): void {
  const upstream = http.request({ host: '127.0.0.1', port: BRAIN_PORT, method: req.method, path: req.url, headers: req.headers }, (up) => {
    res.writeHead(up.statusCode ?? 502, up.headers)
    up.pipe(res)
  })
  upstream.on('error', () => {
    res.writeHead(502, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 'bad_gateway', message: 'The brain process is not running' } }))
  })
  req.pipe(upstream)
}

/** Asks the brain for some JSON as this browser (its cookie, and the host the cookie is named after). */
function askBrain(req: http.IncomingMessage, route: string): Promise<{ status: number; body: Json }> {
  return new Promise((resolve) => {
    const r = http.get({ host: '127.0.0.1', port: BRAIN_PORT, path: route, headers: { host: req.headers.host ?? '', cookie: req.headers.cookie ?? '' } }, (up) => {
      let body = ''
      up.on('data', (c) => (body += c))
      up.on('end', () => {
        try {
          resolve({ status: up.statusCode ?? 502, body: JSON.parse(body) as Json })
        } catch {
          resolve({ status: 502, body: {} })
        }
      })
    })
    r.on('error', () => resolve({ status: 502, body: {} }))
  })
}

/** Whether this browser is logged in (the endpoints answered here also require it). */
const authed = async (req: http.IncomingMessage): Promise<boolean> => (await askBrain(req, '/api/session')).body.authenticated === true

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': Buffer.byteLength(text) })
  res.end(text)
}

function readBody(req: http.IncomingMessage): Promise<Json> {
  return new Promise((resolve) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      try {
        resolve(JSON.parse(body || '{}'))
      } catch {
        resolve({})
      }
    })
  })
}

async function fake(req: http.IncomingMessage, res: http.ServerResponse, url: URL): Promise<boolean> {
  const route = `${req.method} ${url.pathname}`
  const q = url.searchParams
  if (route === 'GET /api/status') {
    for (const a of live.agents) if (a.body) a.body.online = bot.online
    json(res, 200, { time: Date.now(), agents: live.agents })
    return true
  }
  if (route === 'GET /api/log') {
    const limit = Math.max(1, Math.min(500, Number(q.get('limit') ?? 300) || 300))
    if (q.has('before')) {
      const before = Number(q.get('before'))
      const older = entries.filter((e) => e.id < before)
      json(res, 200, { entries: older.slice(Math.max(0, older.length - limit)), more: older.length > limit })
    } else {
      const after = Number(q.get('after') ?? 0) || 0
      const newer = entries.filter((e) => e.id > after)
      json(res, 200, { entries: newer.slice(Math.max(0, newer.length - limit)), more: newer.length > limit })
    }
    return true
  }
  if (route === 'GET /api/events') {
    const after = Number(req.headers['last-event-id'] ?? q.get('after') ?? 0) || 0
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' })
    res.write('retry: 3000\n\n')
    const frame = (e: Entry): string => `id: ${e.id}\ndata: ${JSON.stringify(e)}\n\n`
    const newer = entries.filter((e) => e.id > after)
    for (const e of newer.slice(Math.max(0, newer.length - 300))) res.write(frame(e))
    const fn = (e: Entry): void => void res.write(frame(e))
    listeners.add(fn)
    req.on('close', () => listeners.delete(fn))
    return true
  }
  if (route === 'GET /api/runs') {
    json(res, 200, { runs: runList.slice(0, Number(q.get('limit') ?? 50) || 50) })
    return true
  }
  if (route === 'GET /api/runs/records') {
    const file = q.get('file') ?? runList.find((r) => r.id === q.get('id'))?.file ?? ''
    const records = runFiles.get(file)
    if (!records) {
      json(res, 404, { error: { code: 'not_found', message: 'There is no record of this run' } })
      return true
    }
    const after = Number(q.get('after') ?? 0) || 0
    const limit = Math.max(1, Math.min(1000, Number(q.get('limit') ?? 200) || 200))
    const page = records.slice(after, after + limit)
    json(res, 200, { file, total: records.length, next: after + page.length, records: page })
    return true
  }
  if (route === 'POST /api/command') {
    const body = await readBody(req)
    const text = String(body.text ?? '').trim()
    if (!text) {
      json(res, 400, { error: { code: 'bad_request', message: 'The instruction cannot be empty' } })
      return true
    }
    add({ kind: 'command', who: 'Panel', text })
    // After a second it "thinks" for two seconds and answers with a sentence
    const agent = LINES === 2 ? 'talk' : undefined
    const turn = ++liveTurn + 5000
    const who = live.agents[0]!
    setTimeout(() => {
      const startedAt = Date.now()
      add({ kind: 'turn', turn, ...(agent ? { agent } : {}), text: `Turn ${turn} started (mock API / mock): Your owner says to you from the panel: ${text.slice(0, 40)}`, detail: `[For you to handle]\nYour owner says to you from the panel: ${text}` })
      const thinking = add({ kind: 'model_call', turn, step: 1, ...(agent ? { agent } : {}), text: 'Step 1: thinking', call: { state: 'thinking', purpose: 'turn', step: 1, startedAt } })
      const before = who.model
      who.model = { ...before, state: 'thinking', turn, step: 1, since: startedAt }
      who.turn = { id: turn, startedAt, steps: 0, maxSteps: 60 }
      setTimeout(() => {
        const c = { state: 'done', purpose: 'turn', step: 1, startedAt, ms: Date.now() - startedAt, model: 'mock', inputTokens: 5120, outputTokens: 48, cacheReadTokens: 4000, stop: agent ? 'end' : 'tool_calls', toolCalls: agent ? 0 : 1 }
        update(thinking.id, { text: callText(c), call: c })
        if (agent) {
          // Two lines: what the talk line writes is what it says
          add({ kind: 'say', who: BOT, agent, turn, step: 1, text: `(mock) Received: ${text.slice(0, 60)}` })
        } else {
          add({ kind: 'tool_call', turn, step: 1, source: 'model', who: 'say', text: JSON.stringify({ message: `(mock) Received: ${text.slice(0, 60)}` }) })
          add({ kind: 'say', who: BOT, text: `(mock) Received: ${text.slice(0, 60)}` })
          add({ kind: 'tool_result', turn, step: 1, source: 'model', who: 'say', text: 'Said in public chat.' })
        }
        add({ kind: 'turn', turn, ...(agent ? { agent } : {}), text: `Turn ${turn} ended (1 model call, mock API / mock)` })
        who.model = before
        who.turn = null
      }, 2500)
    }, 800)
    json(res, 200, { ok: true })
    return true
  }
  if (route === 'POST /api/work/stop') {
    if (LINES !== 2) return false
    const w = live.agents[live.agents.length - 1]!
    const result = { ok: true, turn: w.model?.state === 'thinking' || w.model?.state === 'tools', routine: w.routine?.id ?? null, tasks: (w.body?.task ? 1 : 0) + (w.body?.queue?.length ?? 0), dropped: w.pending ?? 0 }
    add({ kind: 'relay', text: 'Panel → work line: stop', relay: { type: 'stop', from: 'panel', to: 'work' } })
    setScene('idle')
    json(res, 200, result)
    return true
  }
  if (route === 'POST /api/routine/stop' || route === 'POST /api/tasks/cancel') {
    const stopped = live.agents.some((a) => a.routine)
    if (route === 'POST /api/routine/stop' && stopped) add({ kind: 'info', text: 'The running routine was stopped on the panel.' })
    setScene('idle')
    json(res, 200, route.endsWith('stop') ? { stopped } : { canceled: 1 })
    return true
  }
  return false
}

/** Set by POST /__dev/status: until this moment every /api/status is held back and answered only then. */
let statusHeldUntil = 0

const proxy = http.createServer((req, res) => {
  void (async () => {
    const url = new URL(req.url ?? '/', 'http://dev.local')
    // blueprintReads: how many times the mock body has answered blueprint.read so far (to see how often the game is
    // asked when opening the page and looking at thumbnails)
    if (url.pathname === '/__dev' && req.method === 'GET') {
      const blueprintReads = bridge.requests.filter((r) => r.method === 'blueprint.read').length
      return json(res, 200, { shape: SHAPE, lines: LINES, scene, entries: entries.length, blueprintReads, password: readPassword() })
    }
    if (url.pathname === '/__dev/scene' && req.method === 'POST') {
      const body = await readBody(req)
      setScene(String(body.name ?? 'idle'))
      return json(res, 200, { scene })
    }
    if (url.pathname === '/__dev/status' && req.method === 'POST') {
      // For the next while (holdMs) every /api/status is held back until then: to see what the page looks like before
      // the state first arrives and whether it corrects itself afterwards
      const body = await readBody(req)
      statusHeldUntil = Date.now() + Math.max(0, Number(body.holdMs) || 0)
      return json(res, 200, { heldUntil: statusHeldUntil })
    }
    if (url.pathname === '/__dev/bridge' && req.method === 'POST') {
      // Disconnect or connect the game: { up: false } stops the mock body listening and disconnects the brain (to see
      // what the page says when "not connected to the game"), { up: true } starts it again (the brain reconnects by
      // itself)
      const body = await readBody(req)
      if (body.up === false) await bridge.stop()
      else if (body.up === true) await bridge.start()
      return json(res, 200, { ok: true })
    }
    if (url.pathname === '/api/status' && statusHeldUntil > Date.now()) await new Promise((resolve) => setTimeout(resolve, statusHeldUntil - Date.now()))
    if (url.pathname === '/__dev/bot' && req.method === 'POST') {
      // Changes the body: { health?, food?, screen?, players? }. players: false means that all real people have left
      // the server (to see automatic login and logout), true that they are back
      const body = await readBody(req)
      if (typeof body.health === 'number') bot.health = body.health
      if (typeof body.food === 'number') bot.food = body.food
      if (typeof body.screen === 'boolean') setScreen(body.screen)
      if (body.players === false) {
        awayPlayers = awayPlayers.length > 0 ? awayPlayers : [...bridge.players]
        for (const p of awayPlayers) bridge.playerLeave(p.name)
      } else if (body.players === true) {
        for (const p of awayPlayers) bridge.playerJoin(p.name)
        awayPlayers = []
      }
      return json(res, 200, { ok: true })
    }
    if (SHAPE !== 'real' && url.pathname.startsWith('/api/') && ['/api/status', '/api/log', '/api/events', '/api/runs', '/api/runs/records', '/api/command', '/api/routine/stop', '/api/tasks/cancel', '/api/work/stop'].includes(url.pathname)) {
      if (!(await authed(req))) return json(res, 401, { error: { code: 'unauthorized', message: 'Log in first' } })
      if (await fake(req, res, url)) return
    }
    if (SHAPE !== 'real' && MEMBERS.length > 0 && url.pathname === '/api/squad') {
      const { status, body } = await askBrain(req, '/api/squad')
      const doing: Json = { [BOT]: { state: 'thinking' }, Beta: { state: 'task', detail: 'dig' }, Gamma: { state: 'routine', detail: 'Nether brick run' } }
      for (const m of body.squad?.members ?? []) m.doing = doing[m.name] ?? m.doing
      return json(res, status, body)
    }
    forward(req, res)
  })()
})

function readPassword(): string {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'config.json'), 'utf8')).panel.password
  } catch {
    return ''
  }
}

// ── Start ──

async function brainApi(cookie: string, method: string, route: string, body?: unknown): Promise<Json> {
  const origin = `http://127.0.0.1:${BRAIN_PORT}`
  const res = await fetch(`${origin}${route}`, { method, headers: { cookie, ...(method !== 'GET' ? { origin, 'content-type': 'application/json' } : {}) }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  return (await res.json()) as Json
}

/** Once the brain is up: log in and, when there are no model providers, configure two that point to the mock model. */
async function seedBrain(): Promise<void> {
  const origin = `http://127.0.0.1:${BRAIN_PORT}`
  const login = await fetch(`${origin}/api/login`, { method: 'POST', headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({ password: readPassword() }) })
  const cookie = login.headers.getSetCookie()[0]?.split(';')[0] ?? ''
  const have = await brainApi(cookie, 'GET', '/api/providers')
  if ((have.providers ?? []).length === 0) {
    const first = await brainApi(cookie, 'POST', '/api/providers', { kind: 'openai-chat', label: 'mock API', baseUrl: `http://127.0.0.1:${LLM_PORT}/v1`, apiKey: 'sk-mock-not-a-real-key', model: 'mock-deep' })
    const id = first.provider?.id
    if (id) await brainApi(cookie, 'POST', `/api/providers/${id}/models`, { name: 'mock-fast', label: 'mock-fast' })
    await brainApi(cookie, 'POST', '/api/providers', { kind: 'anthropic-messages', label: 'mock API (Anthropic wire format)', baseUrl: `http://127.0.0.1:${LLM_PORT}`, apiKey: 'sk-ant-mock-not-a-real-key', model: 'claude-mock' })
    console.log('[dev] Gave the brain two providers that point to the mock model.')
  }
  // The members get theirs through the leader's panel, as the owner would do it
  for (const name of MEMBERS) {
    const at = `/bots/dev-${name.toLowerCase()}/api/providers`
    for (let n = 0; n < 40; n++) {
      const theirs = await brainApi(cookie, 'GET', at)
      if (Array.isArray(theirs.providers)) {
        if (theirs.providers.length === 0) await brainApi(cookie, 'POST', at, { kind: 'openai-chat', label: 'mock API', baseUrl: `http://127.0.0.1:${LLM_PORT}/v1`, apiKey: 'sk-mock-not-a-real-key', model: 'mock-deep' })
        break
      }
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
}

/**
 * "Base methods": a few taught by the owner and a few decided by itself, of all four kinds; one for a "specific
 * thing" is deliberately made impossible to find in the recipe book (to see what an outdated one looks like).
 * Writes methods.json in the data directory directly (which the brain reads at the start), so who decided it and when
 * can be chosen.
 */
async function seedMethods(packdata: ReturnType<typeof import('../src/packdata/index.ts')['loadPackData']>): Promise<void> {
  if (fs.existsSync(path.join(DATA_DIR, 'methods.json')) || !packdata.recipes) return
  const { buildMethod } = await import('../src/tools/methods.ts')
  const { MethodStore } = await import('../src/store/methods.ts')
  {
    const store = new MethodStore(DATA_DIR)
    const env = { book: packdata.recipes, items: packdata.items, fluids: packdata.fluids }
    const day = 24 * 3600 * 1000
    const now = Date.now()
    const plans: [Record<string, unknown>, number][] = [
      [{ part: 'plate', way: '卷板机', from: 'ingot', by: 'owner', why: 'The bending machine takes one ingot per plate, half of what the hammer needs' }, 6],
      [{ part: 'stick', material: 'Steel', way: '车床', from: 'ingot', by: 'self', why: 'The lathe gives a small pile of dust as well; the extruder shape is not made yet' }, 4],
      [{ part: 'screw', way: '车床', from: 'bolt', by: 'owner', why: '' }, 3],
      [{ part: 'ring', way: '压模机', from: 'stick', by: 'self', why: 'The extruder makes one ring per rod' }, 3.5],
      [{ ready: 'ingot', by: 'owner', why: 'Ingots all come from the warehouse, no need to start from ore' }, 2.5],
      [{ ready: 'minecraft:stone/0', by: 'self', why: 'There is a big chest of stone in the warehouse' }, 2.2],
      [{ ready: 'gregtech:gt.metaitem.01/11019', by: 'owner', why: 'Ask the owner for aluminium ingots' }, 2.1],
      [{ use: '有序合成', over: '组装机', noTools: true, by: 'owner', why: 'The assembler costs power; craft by hand whenever that takes no tools' }, 1.5],
      [{ order: ['卷板机', '车床', '压模机', '有序合成'], by: 'owner', why: 'No crafting by hand where a machine can do it' }, 5],
      [{ id: 'gregtech:gt.metaitem.01', meta: 23305, recipe: 198685, by: 'self', why: 'The lathe makes one rod per ingot' }, 2],
      [{ id: 'gregtech:gt.metaitem.01', meta: 17305, recipe: 206332, by: 'owner', why: 'Cut the steel block into plates, nine at a time' }, 1],
      [{ machine: { x: -510, y: 70, z: 84 }, does: 'Only makes steel plates: do not use it for anything else', feed: { x: -510, y: 71, z: 84 }, collect: { x: -509, y: 70, z: 84 }, keep: 'Leave the output cover on its side alone', by: 'owner', why: 'The owner built it for this' }, 0.5],
    ]
    for (const [input, daysAgo] of plans) {
      const built = buildMethod(input as never, { ...env, now: now - daysAgo * day, ...(input.machine ? { machineName: 'Basic Bending Machine' } : {}) })
      if ('error' in built) {
        console.log(`[dev] A base method was not added: ${built.error}`)
        continue
      }
      // A few are deliberately made not to match (as after the recipe book and item table are exported again): the
      // recipe for steel plates, the way used for rings, items like aluminium ingots
      if (built.entry.kind === 'thing' && built.entry.thing === 'ore:plateSteel') built.entry.recipe = { ...built.entry.recipe, ref: 999_999, in: built.entry.recipe.in.map(([k, n]) => [k, n + 1] as [string, number]) }
      if (built.entry.kind === 'part' && built.entry.prefix === 'ring') built.entry.way = 'Ring Press (retired)'
      if (built.entry.kind === 'ready' && built.entry.text === 'gregtech:gt.metaitem.01' && built.entry.meta === 11019) Object.assign(built.entry, { key: 'ready:oldmod:aluminium_ingot/0', text: 'oldmod:aluminium_ingot', meta: 0, name: 'Aluminium Ingot (retired)' })
      store.set(built.entry)
    }
    console.log(`[dev] Added ${store.list().length} base methods.`)
  }
}

/**
 * A conversation (put into today's log when the data directory has none yet): something she said in each place,
 * public chat, whisper, panel only (reply), what the program said for her, and log entries of an earlier form (say
 * without channel, with the whisper marked by "（私聊 somebody）" at the start of the text).
 * The brain reads it back as its own log at the start, so the panel shows what the brain gives. Turns aren't written
 * (the brain counts its own from the beginning and they would collide).
 */
function seedConversation(): void {
  const dir = path.join(DATA_DIR, 'logs')
  if (fs.existsSync(dir) && fs.readdirSync(dir).some((f) => f.startsWith('activity-'))) return
  fs.mkdirSync(dir, { recursive: true })
  const t0 = Date.now() - 40 * 60_000
  let id = 0
  const at = (minutes: number) => t0 + minutes * 60_000
  const rows: Json[] = [
    // The earlier form: say has no channel, and a whisper is marked at the start of the text
    { kind: 'chat', who: '阿露', text: 'Alu, where are you', time: at(0) },
    { kind: 'say', agent: 'talk', who: BOT, text: 'South of the base, flattening the ground', time: at(0.2) },
    { kind: 'say', agent: 'talk', who: BOT, text: '（私聊 阿露）我在你家门口了，开个门？', time: at(0.3) },
    // The current form
    { kind: 'chat', who: 'Steve', text: 'Alu, look at the blast furnace for me', time: at(10) },
    { kind: 'say', agent: 'talk', who: BOT, channel: 'public', text: 'Right, I am on my way', time: at(10.2) },
    { kind: 'whisper', who: 'Steve', text: 'And lend me two stacks of iron ingots', time: at(12) },
    { kind: 'say', agent: 'talk', who: BOT, channel: 'whisper', to: 'Steve', text: 'My owner has not said I may lend things; I will ask her first', time: at(12.2) },
    { kind: 'command', who: 'Panel', text: 'How is it going today?', time: at(20) },
    { kind: 'reply', agent: 'talk', who: BOT, text: 'The ground to the south is flat. Blast furnace no. 2 still lacks firebricks; I am waiting for Steve to bring them. Steve would like to borrow two stacks of iron ingots: is that all right?', time: at(20.2) },
    // What the program said for her: in the game (when the model API has problems), and on the panel only
    { kind: 'say', who: BOT, channel: 'public', text: 'Something is wrong with my head; I will stop for a moment and be right back.', detail: 'The program said this for it, not the model', time: at(30) },
    { kind: 'reply', who: BOT, text: "The talk line's model interface failed 3 times in a row; trying again in 30 seconds.", detail: 'The program said this for it, not the model', time: at(30.1) },
  ]
  const lines = rows.map((r) => JSON.stringify({ id: ++id, ...r }))
  const d = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  fs.writeFileSync(path.join(dir, `activity-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.jsonl`), `${lines.join('\n')}\n`)
}

/** The id of the rough picture in the sample (empty when it wasn't made). */
let samplePicture = ''

/**
 * When the data directory is empty, put a few things in so that each page has something to show: two drafts, some
 * memories, two feedback entries.
 */
async function seedData(): Promise<void> {
  const { DesignWorkspace } = await import('../src/design/index.ts')
  const { loadPackData } = await import('../src/packdata/index.ts')
  const { MemoryStore } = await import('../src/store/memory.ts')
  const { FeedbackStore } = await import('../src/store/feedback.ts')
  const packdata = loadPackData(PACKDATA, () => {})
  const design = new DesignWorkspace({ dataDir: DATA_DIR, packdata })
  await seedMethods(packdata)
  if (design.drafts.list().length === 0) {
    const hut = `const b = blueprint(9, 7, 7)
b.fill(0, 0, 0, 8, 0, 6, 'minecraft:cobblestone')
b.walls(0, 1, 0, 8, 3, 6, 'minecraft:planks')
for (const [x, z] of [[0,0],[8,0],[0,6],[8,6]]) b.line(x, 1, z, x, 3, z, 'minecraft:log')
b.set(4, 1, 6, null).set(4, 2, 6, null)
for (const x of [2, 6]) b.set(x, 2, 6, 'minecraft:glass').set(x, 2, 0, 'minecraft:glass')
for (let y = 0; y < 3; y++) b.fill(y, 4 + y, 0, 8 - y, 4 + y, 6, 'minecraft:stonebrick')
b.save('cabin')
return 'a 9×7×7 cabin'`
    const flag = `const colors = [14, 14, 0, 0, 11, 11]
const b = blueprint(12, 6, 1)
for (let y = 0; y < 6; y++) for (let x = 0; x < 12; x++) b.set(x, y, 0, 'minecraft:wool/' + colors[5 - y])
b.save('tricolor')`
    for (const code of [hut, flag]) {
      const made = await design.run(code)
      if (made.outcome.status !== 'ok') console.log(`[dev] A draft failed: ${JSON.stringify(made.outcome).slice(0, 200)}`)
    }
  }
  // A rough picture it has looked at (shown below the tool result on the chat page), with the blocks it was drawn
  // from (so the 3D preview can be opened)
  const hutDraft = design.drafts.get('cabin')
  if (hutDraft) {
    const { BlockLooks, blocksOfGrid, gridFromDraft, renderView } = await import('../src/render/index.ts')
    const { PictureStore } = await import('../src/store/pictures.ts')
    const grid = gridFromDraft(hutDraft.draft)
    const png = renderView(grid, new BlockLooks(design.colors()), { view: 'iso', from: 'southeast' }, { maxSize: 480, title: 'Draft' }).png
    samplePicture = new PictureStore(DATA_DIR).save(png, blocksOfGrid(grid))
  }
  seedConversation()
  // To-do list: a few open ones, one waiting for someone, two done, written by either side
  const { TodoStore } = await import('../src/store/todo.ts')
  const todoStore = new TodoStore(DATA_DIR)
  if (todoStore.list().length === 0) {
    const t0 = Date.now()
    todoStore.apply({ add: [{ text: 'Flatten the ground south of the base, y=69' }, { text: 'Ask 阿露 whether to go mining together tomorrow' }] }, 'talk', t0 - 5 * 3600_000)
    todoStore.apply({ change: [{ id: 1, state: 'done' }, { id: 2, state: 'done' }] }, 'work', t0 - 4 * 3600_000)
    todoStore.apply({ add: [{ text: 'Repair blast furnace no. 2', note: 'No hurry; wait until there are enough firebricks' }] }, 'talk', t0 - 3 * 3600_000)
    todoStore.apply({ change: [{ id: 3, waitingFor: 'Steve to bring the firebricks' }] }, 'work', t0 - 2 * 3600_000)
    todoStore.apply({ add: [{ text: 'Move the steel ingots you carry into the drawer wall' }] }, 'work', t0 - 40 * 60_000)
    todoStore.apply({ add: [{ text: 'Make 4 basic bending machines', note: 'They go on the east side of the ground floor' }] }, 'owner', t0 - 20 * 60_000)
  }
  // Two reminders: one set by the talk line, one by the work line (each wakes the line that set it)
  const { ReminderStore } = await import('../src/store/reminders.ts')
  const reminders = new ReminderStore(DATA_DIR)
  if (reminders.list().length === 0) {
    reminders.add(Date.now() + 6 * 3600_000, 'Ask 阿露 whether to go mining together tomorrow', Date.now(), 'talk')
    reminders.add(Date.now() + 40 * 60_000, 'See whether the blast furnace has finished its steel ingots; if so, put them in the warehouse', Date.now(), 'work')
  }
  const memory = new MemoryStore(DATA_DIR, () => 4000)
  if (memory.list().length === 0) {
    memory.set('home:base', 'The main base, around (-522,69,43). The warehouse is the row of compressed chests to the south; the drawer wall is at (-511,71,86).')
    memory.set("the owner's habits", 'When 阿露 says "this chest" she means the one under her crosshair; ask before touching a container with pipes on it.')
    memory.set('chisel', 'Right-click with the diamond chisel to open the screen, Shift-click dirt into it, then Shift-click the pattern you want to take it out. One stack at a time.')
  }
  const feedback = new FeedbackStore(DATA_DIR)
  if (feedback.list().length === 0) {
    const context = { bot: BOT, brainVersion: '0.1.0', modVersion: 'v0.1.0-mock', turn: 93, instruction: 'Your owner says to you from the panel: Store 192 dirt in the drawer in one go', recentTools: [{ tool: 'use_item', input: '{"id":"minecraft:dirt","on":{"x":-519,"y":69,"z":85}}', result: 'Task tmwbpmfe7 (use) started.' }, { tool: 'deposit_items', input: '{"container":{"x":-519,"y":69,"z":85},"items":[{"id":"minecraft:dirt","count":192}]}', result: 'tmwbpmfe8 deposit [done] result={"moved":192}' }], tasks: [{ id: 'tmwbpmfe7', type: 'use', state: 'done' }] }
    feedback.submit({ title: 'No way to test holding right-click on a drawer', category: 'missing_tool', goal: 'Hold right-click like a player and store everything of one kind in the drawer at once', problem: 'use_item clicks only once, and one right-click stores just the stack in hand; the 192 dirt are still in the inventory.', wish: 'Give use_item a parameter for how long to hold (or how many clicks in a row).' }, context)
    feedback.submit({ title: 'The screens manual does not give the slot numbers of the chisel screen', category: 'data_or_manual', goal: 'Chisel dirt into chiseled dirt with the diamond chisel', problem: 'The manual says "look at the slots", but the chisel screen has 60 output slots and nothing says which is which pattern, so I had to try them one by one.', wish: 'Add a sentence to the manual: output slots come in the order on the screen, and the tool result has their names.' }, { ...context, turn: 78 })
  }
}

/** The squad's shared file: who is in it, and jobs that are open, waiting for an answer and ended. */
async function seedSquad(): Promise<void> {
  const { SquadStore } = await import('../src/store/squad.ts')
  const join = (name: string, dir: string, role: 'leader' | 'member') => {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    const id = path.join(dir, 'squad-id')
    if (!fs.existsSync(id)) fs.writeFileSync(id, `dev-${name.toLowerCase()}`)
    const store = new SquadStore(SQUAD_DIR, { id: fs.readFileSync(id, 'utf8').trim(), name, role })
    store.join(Date.now())
    return store
  }
  const leader = join(BOT, DATA_DIR, 'leader')
  const [beta, gamma] = MEMBERS.map((name) => join(name, path.join(SQUAD_DIR, name), 'member'))
  if (leader.openJobs().length === 0 && leader.endedJobs(1).length === 0) {
    const now = Date.now()
    const min = 60_000
    const plates = leader.assign('Beta', 'Silver Tide', 'Press 64 steel plates in the bending machine and leave them in the chest by the door.', 'work', now - 190 * min)
    beta!.report(plates.id, 'done', '64 steel plates are in the chest at (-519, 69, 40).', now - 150 * min)
    const wood = leader.assign('Gamma', 'Hollow Oak', 'Bring back 128 oak logs from the forest north of the base.', 'talk', now - 140 * min)
    gamma!.report(wood.id, 'failed', 'The forest is gone: only 31 logs were left. They are in the wood chest.', now - 95 * min)
    const quarry = leader.assign('Beta', 'Midnight Quarry', 'Clear the ground south of the base down to y=69, 32 by 32, and put the stone into the drawer wall. Leave the two torches at the corners standing.', 'work', now - 42 * min)
    beta!.report(quarry.id, 'progress', 'About two thirds done; the drawers for cobblestone are nearly full.', now - 6 * min)
    const nether = leader.assign('Gamma', 'Ember Gate', 'Fetch 256 nether bricks from the fortress and come back through the same portal.', 'talk', now - 25 * min)
    gamma!.report(nether.id, 'question', 'A blaze spawner is in the way. Break it, or go around?', now - 2 * min)
    beta!.claim('South drawer wall', { job: quarry.id, note: 'storing stone' }, now - 40 * min)
  }
  for (const store of [leader, beta!, gamma!]) {
    store.leave()
    store.close()
  }
}

/** Starts a real brain against the mock body; `extra` is what differs between the bots. */
const startBrain = (extra: Record<string, string>) =>
  spawn(process.execPath, ['--disable-sigusr1', 'src/main.ts'], {
    cwd: BRAIN,
    env: { ...process.env, AIPLAYER_PANEL_HOST: '127.0.0.1', AIPLAYER_BRIDGE_PORT: String(BRIDGE_PORT), AIPLAYER_BRIDGE_TOKEN: TOKEN, AIPLAYER_PACKDATA: PACKDATA, ...(MEMBERS.length > 0 ? { AIPLAYER_SQUAD_DIR: SQUAD_DIR } : {}), ...extra },
    stdio: ['ignore', 'pipe', 'inherit'],
  })

async function main(): Promise<void> {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 })
  await seedData().catch((e) => console.log(`[dev] Could not put samples into the data directory: ${e instanceof Error ? e.message : String(e)}`))
  await bridge.start()
  const llm = new MockLlm()
  llm.fallback = twoLineResponder
  await llm.start(LLM_PORT)

  // The timeline of the fake data doesn't use the brain's own log; with --shape real the brain reads the sample in
  // the data directory
  if (SHAPE !== 'real') {
    if (LINES === 2) playTwoLines()
    else convertSample(SAMPLE)
    setScene(scene)
  }

  if (MEMBERS.length > 0) await seedSquad()
  const child = startBrain({ AIPLAYER_PANEL_PORT: String(BRAIN_PORT), AIPLAYER_DATA_DIR: DATA_DIR, ...(MEMBERS.length > 0 ? { AIPLAYER_SQUAD_ROLE: 'leader' } : {}) })
  const members = MEMBERS.map((name, n) => {
    const dir = path.join(SQUAD_DIR, name)
    // A bot's name is only in its config
    if (!fs.existsSync(path.join(dir, 'config.json'))) fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ bot: { name } }), { mode: 0o600 })
    const member = startBrain({ AIPLAYER_PANEL_PORT: String(BRAIN_PORT + 1 + n), AIPLAYER_DATA_DIR: dir, AIPLAYER_SQUAD_ROLE: 'member' })
    member.stdout.resume()
    return member
  })
  let ready = false
  child.stdout.on('data', (chunk: Buffer) => {
    const text = chunk.toString()
    // the password isn't printed to the terminal
    for (const line of text.split('\n')) if (line.trim() && !line.includes('panel password')) console.log(`[brain] ${line}`)
    if (!ready && text.includes('panel address')) {
      ready = true
      void seedBrain().then(
        () => console.log(`[dev] Panel: http://127.0.0.1:${PROXY_PORT}/  (${SHAPE !== 'real' ? `fake data, ${LINES} line${LINES === 1 ? '' : 's'}, scene ${scene}` : 'what the brain really gives'}; the password is in GET /__dev)`),
        (e) => console.log(`[dev] Could not configure the brain's models: ${e instanceof Error ? e.message : String(e)}`),
      )
    }
  })
  child.on('exit', (code) => {
    console.log(`[dev] The brain process exited (${code}).`)
    process.exit(code ?? 1)
  })
  proxy.listen(PROXY_PORT, '127.0.0.1')

  const stop = (): void => {
    clearInterval(ticker)
    for (const brain of [child, ...members]) brain.kill('SIGTERM')
    proxy.close()
    void bridge.stop()
    void llm.stop()
    setTimeout(() => process.exit(0), 1500).unref()
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
