// Works against the real mod: a mock model service (answering by script) + a really started brain process + the test
// server's bridge (127.0.0.1:25591; for another checkout's test server see live-brain.ts).
// Each line has a mock model service: the script is the work line's (which operates the body); the talk line has the
// one that only relays (talkRelay in mock-llm.ts):
// what comes from the panel or in whispers it hands to the work line unchanged, and what the work line leaves when it
// stops, or asks, it says in public chat with say (in the scripts the work line stops and leaves a sentence whenever
// it is done with something).
//
//   npm run live:testserver                       runs the scenarios that don't need a server restart (about 2
//   minutes)
//   npm run live:testserver -- --restart-server   adds a "test server restart" at the end (1–2 minutes more, with the
//   test server unavailable meanwhile)
//   npm run live:testserver -- --only flatten,home   runs only scenarios whose names contain these words
//   npm run live:testserver -- --transcript /tmp/live.txt   writes what the model was shown each time and its answers
//   to a file
//
// Requirements: the test server is running (tools/testserver status), the bot Alu is online with a Tinkers' pickaxe
// and shovel (otherwise run tools/test-kit.sh Alu first),
// and there are two chests within 32 blocks, one of them empty. The give_items scenario needs another bot (Scout by
// default) online and is skipped otherwise.
// It isn't part of npm test: it needs the real game server and really digs and places blocks in the world (in a very
// small area, see pickFlattenWindow).
// Chests and the inventory are restored; at the end it prints what changed in the inventory and the chests compared
// with the start.
// It connects only to the test server's bridge; production's ports are hard-coded in ports.ts and always refused. No
// real model API is used.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeClient } from '../src/bridge/client.ts'
import type { BotStatus, BridgeEvent, ScanResult, TaskInfo } from '../src/bridge/protocol.ts'
import { REPO_ROOT, TESTSERVER_BRIDGE_PORT, TOKEN_FILE, lastTurnText, rcon, run, say, sleep, stamp, startBrain, until } from './live-brain.ts'
import type { Step } from './live-brain.ts'
import { MockLlm, talkRelay } from './mock-llm.ts'
import type { MockReply, RecordedLlmRequest } from './mock-llm.ts'
import { RESERVED_PORTS } from './ports.ts'

const BOT = process.env.LIVE_BOT ?? 'Alu'
/**
 * Who give_items gives to: another bot that is online (the test server has no real people). A few snowballs are
 * thrown at its feet, and nothing else is done to it.
 */
const OTHER = process.env.LIVE_OTHER_BOT ?? 'Scout'
const HOME = 'braintest'
/**
 * The two chests used here (placed on the test server for this purpose; one empty and one with goods).
 * LIVE_CHESTS="x,y,z;x,y,z" uses others.
 * Only these two are used: the world also has natural chests such as those in dungeons, and it must never go looking
 * for "the nearest chest" itself.
 */
const CHESTS = (process.env.LIVE_CHESTS ?? '-51,99,-87;-47,99,-83').split(';').map((t) => {
  const [x, y, z] = t.split(',').map(Number)
  return { x: x!, y: y!, z: z! }
})
const ARGS = process.argv.slice(2)
const RESTART_SERVER = ARGS.includes('--restart-server')
const ONLY = ARGS.includes('--only') ? (ARGS[ARGS.indexOf('--only') + 1] ?? '').split(',').filter(Boolean) : []
const TRANSCRIPT = ARGS.includes('--transcript') ? ARGS[ARGS.indexOf('--transcript') + 1] : undefined

// ── Main flow ──

interface Outcome {
  name: string
  ok: boolean
  /** A requirement wasn't met and it didn't run (doesn't count as passed). */
  skipped?: string
  seconds: number
  notes: string[]
  error?: string
}

/** Thrown in a scenario for "a requirement isn't met, this one can't run". */
class Skip extends Error {}

async function main(): Promise<number> {
  assert.ok(!RESERVED_PORTS.includes(TESTSERVER_BRIDGE_PORT) || TESTSERVER_BRIDGE_PORT === 25591, "only the test server's bridge may be connected to")
  if (!fs.existsSync(TOKEN_FILE)) {
    console.error(`The test server's bridge token file is missing: ${TOKEN_FILE}\nThe test server has to have been started once with the mod.`)
    return 2
  }

  // The script's own bridge connection: only for looking at the real situation (state, tasks, events) without the
  // brain
  const events: BridgeEvent[] = []
  const observer = new BridgeClient({
    address: () => ({ host: '127.0.0.1', port: TESTSERVER_BRIDGE_PORT }),
    token: () => fs.readFileSync(TOKEN_FILE, 'utf8').trim(),
    clientName: 'brain-live-driver',
    reconnectMinMs: 500,
    reconnectMaxMs: 3000,
  })
  observer.onEvent((e) => events.push(e))
  observer.start()
  const game = new BridgeApi(observer)
  try {
    await until("connected to the test server's bridge", () => observer.isConnected(), 8000)
  } catch {
    console.error(`Could not connect to the test server's bridge (127.0.0.1:${TESTSERVER_BRIDGE_PORT}): ${observer.status().lastError ?? 'unknown reason'}\nFirst make sure tools/testserver status says running.`)
    observer.stop()
    return 2
  }
  const hello = observer.status().hello!
  say(`Connected to the test server: mod ${hello.modVersion}, protocol ${hello.protocol}, epoch ${hello.serverEpoch}`)

  let status: BotStatus = await game.botStatus(BOT).catch(() => ({ name: BOT, online: false }))
  if (!status.online) {
    console.error(`${BOT} is not online. Bring it online first (tools/bridge.py call bot.spawn '{"name":"${BOT}"}').`)
    observer.stop()
    return 2
  }
  const tools = (status.inventory ?? []).filter((i) => i.id.startsWith('TConstruct:')).map((i) => i.id)
  if (!tools.includes('TConstruct:shovel') || !tools.includes('TConstruct:pickaxe')) {
    console.error(`${BOT} has no Tinkers' pickaxe or shovel (it has: ${tools.join(', ') || 'none'}). Run tools/test-kit.sh ${BOT} first.`)
    observer.stop()
    return 2
  }
  // Clear leftover tasks so that something half finished from the last run doesn't interfere
  await game.taskCancel(BOT)
  await sleep(300)

  if (TRANSCRIPT) fs.writeFileSync(TRANSCRIPT, `Live run ${new Date().toLocaleString('en-GB')}\n`)
  const llm = new MockLlm()
  // Only one kind of request outside the script is expected: when the history is too long, the brain has the model
  // write a summary (that request has no tools).
  let summaryCalls = 0
  llm.fallback = (req) => {
    const tools = req.api === 'openai' ? req.body?.tools : req.body?.tools
    if (Array.isArray(tools) && tools.length > 0) return { text: '' }
    summaryCalls++
    return { text: `(Summary no. ${summaryCalls} written by the live script) A series of live-test actions was done on the test server: the home ${HOME} was set, a small piece of ground was flattened, things were stored, taken out and moved between two chests; all of it is finished and nothing is left over.` }
  }
  await llm.start() // a temporary port
  // The talk line's model: only relays
  const talkLlm = new MockLlm()
  talkLlm.fallback = talkRelay()
  await talkLlm.start()
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiplayer-live-'))
  fs.chmodSync(dataDir, 0o700)
  let brain = await startBrain(dataDir)
  const password = /generated the panel password: (\S+)/.exec(brain.output())![1]!
  say(`The brain has started, panel ${brain.origin}, data directory ${dataDir}`)

  const outcomes: Outcome[] = []
  const findings: string[] = []
  const fixtureChanges: string[] = []
  let scripted = 0

  // The inventory and chests at the start: some scenarios use the chests, and at the end they are compared with how
  // things are then
  const totals = (items: readonly { id: string; meta?: number; count: number }[] | undefined) => {
    const m = new Map<string, number>()
    for (const it of items ?? []) m.set(it.meta ? `${it.id}/${it.meta}` : it.id, (m.get(it.meta ? `${it.id}/${it.meta}` : it.id) ?? 0) + it.count)
    return m
  }
  const readChests = async () => (await game.worldContainers({ bot: BOT }, { radius: 32 })).containers ?? []
  const chestAt = async (at: { x: number; y: number; z: number }) => (await game.worldContainers(at, { radius: 1 })).containers?.find((c) => c.x === at.x && c.y === at.y && c.z === at.z)
  const directTask = async (task: { type: string } & Record<string, unknown>, timeoutMs = 120_000) => {
    const mark = events.length
    const res = await game.taskStart(BOT, task)
    return until(`${task.type} (to restore things) to end`, () => {
      const e = events.slice(mark).find((ev) => ev.event === 'task.update' && (ev.data.task as TaskInfo).id === res.task.id && ['done', 'failed', 'canceled'].includes((ev.data.task as TaskInfo).state) && (ev.data.task as TaskInfo).finishedAt !== undefined)
      return e ? (e.data.task as TaskInfo) : undefined
    }, timeoutMs)
  }
  // Scenarios that use the chests need it to stand next to those two. When it doesn't, have it walk there first (and
  // don't run when it can't, instead of making do elsewhere).
  for (const c of CHESTS) {
    const block = await game.worldBlock(c)
    if (block.id !== 'minecraft:chest') {
      console.error(`(${c.x},${c.y},${c.z}) is not a chest (${block.loaded === false ? 'the chunk is not loaded' : block.id}). Name the two chests for the live run with LIVE_CHESTS.`)
      observer.stop()
      return 2
    }
  }
  const base = CHESTS[CHESTS.length - 1]!
  const farFromChests = () => Math.hypot((status.block?.x ?? 0) - base.x, (status.block?.z ?? 0) - base.z)
  if (farFromChests() > 8) {
    say(`${BOT} is ${Math.round(farFromChests())} blocks from the chests of the live run; walking it there first`)
    const walk = await directTask({ type: 'goto', x: base.x, y: base.y, z: base.z, range: 3 }, 300_000)
    status = await game.botStatus(BOT)
    if (walk.state !== 'done' || farFromChests() > 8) {
      console.error(`${BOT} cannot walk to the chests (${JSON.stringify(walk.error ?? walk.result)}); it is at ${JSON.stringify(status.block)}. Get it close to (${base.x},${base.y},${base.z}) and run again.`)
      observer.stop()
      return 2
    }
  }
  const startInventory = totals(status.inventory)
  const startChests = (await readChests()).filter((c) => CHESTS.some((k) => k.x === c.x && k.y === c.y && k.z === c.z))
  /** The empty chest (for unloading and temporary storage) and the one with goods (haul's source). */
  const emptyChest = startChests.find((c) => (c.usedSlots ?? 0) === 0)
  const stockChest = startChests.find((c) => (c.usedSlots ?? 0) > 0)
  const posOf = (c: { x: number; y: number; z: number }) => ({ x: c.x, y: c.y, z: c.z })
  /** Has the body do a task directly, without the brain, and waits for it to end. Only for restoring the fixture. */
  /** Reads a chest's contents from list_containers's tool result (which is how "the model" knows what is in it). */
  const parseChest = (text: string, at: { x: number; y: number; z: number }) => {
    const line = text.split('\n').find((l) => l.includes(`(${at.x},${at.y},${at.z})`))
    assert.ok(line, `the result of list_containers has the chest at (${at.x},${at.y},${at.z}): ${text.slice(0, 300)}`)
    const items: { id: string; meta?: number; count: number }[] = []
    for (const m of line.slice(line.indexOf('slots used:')).matchAll(/(\d+)× ([^\s\/,]+)(?:\/(\d+))?/g)) {
      items.push(m[3] === undefined ? { id: m[2]!, count: Number(m[1]) } : { id: m[2]!, meta: Number(m[3]), count: Number(m[1]) })
    }
    return items
  }
  /**
   * Recorded here when what "the model" sees isn't as expected (the mock model service doesn't report an error, which
   * would put the brain into its backoff for API failures).
   */
  const scriptErrors: string[] = []
  const failIfScriptBroke = () => {
    if (scriptErrors.length > 0) throw new Error(`What the model saw is not as expected: ${scriptErrors.splice(0).join(' ‖ ')}`)
  }

  /**
   * Queues the model answers for this scenario. Each can be fixed or decided after looking at "what the model was
   * shown last".
   */
  const script = (...steps: Step[]) => {
    scripted += steps.length
    llm.enqueue(
      ...steps.map((s) => (req: RecordedLlmRequest): MockReply => {
        const seen = lastTurnText(req)
        let reply: MockReply
        try {
          reply = typeof s === 'function' ? s(seen, req) : s
        } catch (e) {
          scriptErrors.push(e instanceof Error ? e.message : String(e))
          reply = { text: '' }
        }
        if (TRANSCRIPT) {
          const said = [reply.text ? `text: ${reply.text}` : '', ...(reply.toolCalls ?? []).map((c) => `call ${c.name} ${JSON.stringify(c.input ?? {})}`)].filter(Boolean)
          fs.appendFileSync(
            TRANSCRIPT,
            `\n━━━ Model call ${llm.requests.length} (${req.api}, ${stamp()}) ━━━\n[What the model saw (the last message)]\n${seen}\n[The model's reply (scripted)]\n${said.join('\n') || '(empty text, the turn ends)'}\n`,
          )
        }
        return reply
      }),
    )
  }
  const modelCalls = () => llm.requests.length
  const idle = async () => {
    // The brain's turn is over and the answers in the script are used up
    await until('the brain to be idle with the script used up', async () => {
      if (llm.remaining !== 0) return false
      const overview = await brain.call('GET', '/overview')
      return overview.agent.busy === false && overview.agent.pending === 0 && overview.talk.busy === false && overview.talk.pending === 0
    }, 30_000)
  }
  const eventsSince = (mark: number) => events.slice(mark)
  const taskEnd = (mark: number, type: string, timeoutMs: number) =>
    until(`the ${type} task to end`, () => {
      failIfScriptBroke()
      const e = eventsSince(mark).find((ev) => ev.event === 'task.update' && ev.data.bot === BOT && (ev.data.task as TaskInfo).type === type && ['done', 'failed', 'canceled'].includes((ev.data.task as TaskInfo).state))
      return e ? (e.data.task as TaskInfo) : undefined
    }, timeoutMs)
  const botSaid = (mark: number, re: RegExp, timeoutMs = 20_000) =>
    until(`${BOT} to say ${re} in chat`, () => {
      failIfScriptBroke()
      return eventsSince(mark).find((ev) => ev.event === 'chat' && ev.data.player === BOT && re.test(String(ev.data.message)))
    }, timeoutMs)
  const command = (text: string) => brain.call('POST', '/command', { text })

  const scenario = async (name: string, fn: (notes: string[]) => Promise<void>) => {
    if (ONLY.length > 0 && !ONLY.some((w) => name.includes(w))) return
    say(`▶ ${name}`)
    const started = Date.now()
    const notes: string[] = []
    const callsBefore = modelCalls()
    const scriptedBefore = scripted
    const summariesBefore = summaryCalls
    try {
      await fn(notes)
      await idle()
      failIfScriptBroke()
      await sleep(600) // leave a little time to see whether there are unplanned model calls
      // Calls that write a summary don't count as "woken too often"
      const extra = modelCalls() - callsBefore - (scripted - scriptedBefore) - (summaryCalls - summariesBefore)
      if (extra > 0) {
        const texts = llm.requests.slice(-extra - (summaryCalls - summariesBefore)).map((r) => lastTurnText(r).split('[Current state]')[0]!.trim().slice(0, 300))
        findings.push(`In "${name}" the model was woken ${extra} more times than the script expected. The last requests: ${texts.join(' ‖ ')}`)
      }
      outcomes.push({ name, ok: true, seconds: (Date.now() - started) / 1000, notes })
      say(`  ✔ passed (${((Date.now() - started) / 1000).toFixed(1)} s)`)
      for (const n of notes) say(`    · ${n}`)
    } catch (e) {
      if (e instanceof Skip) {
        outcomes.push({ name, ok: false, skipped: e.message, seconds: 0, notes })
        say(`  – skipped (not verified): ${e.message}`)
        return
      }
      const error = [e instanceof Error ? e.message : String(e), ...scriptErrors.splice(0)].join(' ‖ ')
      outcomes.push({ name, ok: false, seconds: (Date.now() - started) / 1000, notes, error })
      say(`  ✖ failed: ${error}`)
      for (const n of notes) say(`    · ${n}`)
      const log = await brain.call('GET', '/log').catch(() => ({ entries: [] }))
      for (const entry of (log.entries as { kind: string; who?: string; text: string }[]).slice(-14)) say(`    | ${entry.kind} ${entry.who ?? ''} ${entry.text.slice(0, 220)}`)
      // Clear what is left of the script so it doesn't get into the next scenario, and stop the task at hand as well
      scripted -= llm.clearScript()
      await game.taskCancel(BOT).catch(() => {})
      await sleep(1500)
    }
  }

  try {
    // ── Preparation: configure models on the panel (Anthropic-compatible first, OpenAI-compatible in the second
    // half) and bring the bot "online" ──
    script({ text: 'pong' })
    const anthropic = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'mock Anthropic', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-0001', model: 'claude-live' })
    const test = await brain.call('POST', '/providers/test', { id: anthropic.provider.id, kind: 'anthropic-messages', label: 'mock Anthropic', baseUrl: llm.anthropicBaseUrl, apiKey: '', model: 'claude-live' })
    assert.equal(test.ok, true, 'testing the connection on the panel')
    const openai = await brain.call('POST', '/providers', { kind: 'openai-chat', label: 'mock OpenAI', baseUrl: llm.openaiBaseUrl, apiKey: 'sk-live-fake-0002', model: 'gpt-live' })
    // The talk line uses another provider (the one that only relays), the work line the one configured above
    const forTalk = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'talk line (relays only)', baseUrl: talkLlm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-0003', model: 'talk-live' })
    await brain.call('POST', '/models/use', { providerId: forTalk.provider.id, modelId: forTalk.provider.models[0].id, line: 'talk' })
    await until('the brain connected to the test server', async () => (await brain.call('GET', '/overview')).bridge.state === 'connected', 10_000)
    await brain.call('POST', '/bot/spawn', {})
    // Lower the threshold of history compaction so that it is sure to happen in this run; the scenarios after that
    // also show that work goes on after compacting
    await brain.call('PUT', '/bot', { limits: { historyTokenThreshold: 12_000 } })
    const overview = await brain.call('GET', '/overview')
    assert.equal(overview.bot.status.online, true)
    say(`Ready: the panel's overview has ${BOT} online at ${JSON.stringify(overview.bot.status.block)}, free inventory slots ${overview.bot.status.freeSlots}`)

    // ── 1. Setting a home (to teleport back later from farther away) ──
    let homeBlock = status.block!
    await scenario('set_home: make the current position a home and note it in memory', async (notes) => {
      status = await game.botStatus(BOT)
      homeBlock = status.block!
      const mark = events.length
      let probe = ''
      script(
        {
          toolCalls: [
            { name: 'set_home', input: { name: HOME, note: 'temporary home of the live run' } },
            { name: 'list_homes', input: {} },
            // Ask along the way whether the block at its feet can be dug now (bot.probe)
            { name: 'probe_block', input: { x: homeBlock.x, y: homeBlock.y - 1, z: homeBlock.z } },
            // Joining a team that doesn't exist: the command is on the allow list (not denied), and the server says
            // it can't be found
            { name: 'join_team', input: { team: 'no_such_team_xyz' } },
          ],
        },
        (text) => {
          assert.match(text, new RegExp(`Home '${HOME}' set!`), 'the real reply of sethome')
          assert.match(text, new RegExp(`${BOT}: \\d+ / 99: .*${HOME}`), 'the real reply of home list')
          const m = /^\(-?\d+,\d+,-?\d+\): \S+.*\nYou can dig it in about [\d.]+ s \(\d+ ticks\) using (TConstruct:\w+:\d+ \(slot \d+\)|your bare hand)\./m.exec(text)
          assert.ok(m, `the result of probe_block: ${text.slice(-400)}`)
          probe = m[0].replace('\n', ' / ')
          assert.match(text, /Could not join\. The server replied: Team 'no_such_team_xyz' not found!/, 'the real reply of team join')
          return { text: `Home set, it is called ${HOME}.` }
        },
      )
      await command(`Make the place you are standing at a home, called ${HOME}`)
      await botSaid(mark, /Home set/)
      const memory = await brain.call('GET', '/memory')
      const note = (memory.notes as { key: string; text: string }[]).find((n) => n.key === `home:${HOME}`)
      assert.ok(note, 'the memory has a home entry')
      assert.match(note.text, new RegExp(`\\(${homeBlock.x},${homeBlock.y},${homeBlock.z}\\) dim 0 — temporary home of the live run`))
      notes.push(`home at (${homeBlock.x},${homeBlock.y},${homeBlock.z}), memory: ${note.text}`)
      notes.push(`probe_block of the block underfoot: ${probe}`)
    })

    // ── 2. A command from the panel → get_status + scan_area → a small flatten → woken by the end of the task → say
    // ──
    let flat: { x1: number; z1: number; y: number } | undefined
    await scenario('flatten: an instruction from the panel → look at the state and the terrain → flatten a small piece of ground → woken when the task ends → answer', async (notes) => {
      const area = await pickFlattenWindow(game, BOT)
      notes.push(`the area picked: x ${area.x1}..${area.x2}, z ${area.z1}..${area.z2} (${area.note})`)
      const mark = events.length
      let chosenY = -1
      let firstTurnDoneAt = 0
      // The answers of both turns are queued before the command: 3 steps in the first (look → act → finish) and 2 in
      // the second, after being woken by the end of the task
      script(
        { toolCalls: [{ name: 'get_status', input: {} }, { name: 'scan_area', input: { x1: area.x1, z1: area.z1, x2: area.x2, z2: area.z2 } }] },
        (text) => {
          // "The model" reads the most common height from the real scan result and takes it as the height to flatten
          // to
          assert.match(text, new RegExp(`${BOT}: online in overworld`), 'the result of get_status')
          const m = /most common (\d+)/.exec(text)
          assert.ok(m, `the result of scan_area has the most common height: ${text.slice(0, 300)}`)
          chosenY = Number(m[1])
          return {
            thinking: { thinking: `Most of this ground is at y=${chosenY}, so I will flatten it to that height.`, signature: 'sig-live' },
            toolCalls: [
              { name: 'flatten_area', input: { x1: area.x1, z1: area.z1, x2: area.x2, z2: area.z2, y: chosenY } },
            ],
          }
        },
        (text) => {
          assert.match(text, /Task t\w+ \(flatten\) started\./, 'the tool result after the task started')
          firstTurnDoneAt = Date.now()
          return { text: '' }
        },
        // The task ends → the brain is woken → it answers. The answer is taken from the real task result.
        (text) => {
          const m = /Task (t\w+) \(flatten\) finished\. Result: (\{.*\})/.exec(text)
          assert.ok(m, `sees the task result when woken: ${text.slice(0, 400)}`)
          const result = JSON.parse(m[2]!)
          return { text: `Flat now: dug ${result.removed} blocks, filled in ${result.placed}.` }
        },
      )
      await command(`Flatten the small piece of ground x ${area.x1}..${area.x2}, z ${area.z1}..${area.z2}; pick the height yourself.`)
      const task = await taskEnd(mark, 'flatten', 180_000)
      assert.equal(task.state, 'done', `how flatten ended: ${JSON.stringify(task.error ?? task.result)}`)
      const report = await botSaid(mark, /Flat now: dug \d+ blocks/)
      // No model calls while the bot works: between the end of the first turn and the end of the task, no request
      // reached the model
      const duringWork = llm.requests.filter((r) => r.at > firstTurnDoneAt + 50 && r.at < (task.finishedAt ?? 0)).length
      assert.equal(duringWork, 0, 'no model call while the task runs')
      const seconds = ((task.finishedAt ?? 0) - (task.startedAt ?? 0)) / 1000
      notes.push(`task ${task.id}: ${seconds.toFixed(1)} s, result ${JSON.stringify(task.result)}`)
      notes.push(`it said: ${String(report.data.message)}`)
      assert.equal(task.result?.level, chosenY)
      flat = { x1: area.x1, z1: area.z1, y: chosenY }
      if (task.result?.climbingBlocksLeftStanding) findings.push(`flatten ${task.id} left ${String(task.result.climbingBlocksLeftStanding)} climbing blocks standing.`)
      // It really is flat in the world: within the area (except for skipped columns) every height is chosenY
      const after = await game.worldScan(area)
      const skippedColumns = Object.values((task.result?.skipped ?? {}) as Record<string, number>).reduce((a, b) => a + b, 0)
      const off = after.heights.flat().filter((y) => y !== chosenY).length
      notes.push(`scanned again after flattening: ${after.heights.flat().length - off}/${after.heights.flat().length} columns at y=${chosenY}`)
      if (off > skippedColumns) {
        // The brain's side works; the task reports "done, nothing skipped" while the world isn't flat, which has to
        // be looked at on the body's side
        findings.push(
          `flatten ${task.id} (x ${area.x1}..${area.x2}, z ${area.z1}..${area.z2}, y=${chosenY}) reported done with ${skippedColumns} columns skipped, but a second scan has ${off} columns not at y=${chosenY}: ${JSON.stringify(after.heights)}. Running flatten again with the same arguments clears them.`,
        )
      }
    })

    // ── 2b. clear_area (with dropoff) → fetch what was unloaded into the chest → fill_area puts it back ──
    await scenario('clear + dropoff + fill: clear a small piece, things are unloaded into a chest by themselves, take them back, fill it in again', async (notes) => {
      if (!flat || !emptyChest || !stockChest) {
        throw new Skip('needs flatten to have run, and an empty chest and a stocked one nearby')
      }
      const y = flat.y
      const box = { x1: flat.x1, y1: y, z1: flat.z1, x2: flat.x1 + 1, y2: y, z2: flat.z1 + 1 }
      const cells = [0, 1].flatMap((dx) => [0, 1].map((dz) => ({ x: box.x1 + dx, y, z: box.z1 + dz })))
      const B = posOf(emptyChest)
      const A = posOf(stockChest)
      const invBefore = totals((await game.botStatus(BOT)).inventory)
      const aBefore = totals((await chestAt(A))?.items)
      const mark = events.length
      let clearResult: Record<string, unknown> = {}
      let unloaded = 0
      const restoreAndFill: Step[] = [
        // Woken by the end of clear: see what is new in the chest
        (text) => {
          const m = /Task t\w+ \(clear\) finished\. Result: (\{.*\})/.exec(text)
          assert.ok(m, `sees the result of clear when woken: ${text.slice(0, 400)}`)
          clearResult = JSON.parse(m[1]!)
          return { toolCalls: [{ name: 'list_containers', input: { radius: 32 } }] }
        },
        // Fetch everything unloaded into the empty chest; the part that overflowed into the other chest is fetched in
        // the next step
        (text) => {
          const inB = parseChest(text, B)
          unloaded = inB.reduce((n, i) => n + i.count, 0)
          assert.ok(inB.length > 0, 'after clearing, things were unloaded into the chest')
          const inA = parseChest(text, A)
          const extraA = inA.map((i) => ({ ...i, count: i.count - (aBefore.get(i.meta ? `${i.id}/${i.meta}` : i.id) ?? 0) })).filter((i) => i.count > 0)
          const fill: Step[] = [
            { toolCalls: [{ name: 'fill_area', input: { ...box, item: 'minecraft:dirt' } }] },
            { text: '' },
            (t3) => {
              assert.match(t3, /Task t\w+ \(fill\) finished\. Result: \{"removed":0,"placed":4/, `sees the result of fill when woken: ${t3.slice(0, 300)}`)
              return { text: 'Cleared and filled in again, and everything is back with me.' }
            },
          ]
          // Whether another fetch is needed is known only now, so the later steps are queued here
          if (extraA.length > 0) {
            unloaded += extraA.reduce((n, i) => n + i.count, 0)
            script({ text: '' }, { toolCalls: [{ name: 'withdraw_items', input: { container: A, items: extraA } }] }, { text: '' }, ...fill)
          } else {
            script({ text: '' }, ...fill)
          }
          return { toolCalls: [{ name: 'withdraw_items', input: { container: B, items: inB } }] }
        },
      ]
      script({ toolCalls: [{ name: 'clear_area', input: { ...box, dropoff: [B, A] } }] }, { text: '' }, ...restoreAndFill)
      try {
        await command(`Clear the four cells from (${box.x1},${y},${box.z1}) to (${box.x2},${y},${box.z2}) and unload what you dig into the chest, then take it back and fill them in with dirt.`)
        const clear = await taskEnd(mark, 'clear', 120_000)
        assert.equal(clear.state, 'done', JSON.stringify(clear.error ?? clear.result))
        for (const c of cells) assert.equal((await game.worldBlock(c)).air, true, `(${c.x},${c.y},${c.z}) is empty after clearing`)
        assert.equal(clear.result?.removed, 4)
        assert.equal(clear.result?.clearedDownTo, y)
        // It unloaded at the end: note how much is left in the inventory after unloading
        const afterClear = await game.botStatus(BOT)
        notes.push(`clear ${clear.id}: ${JSON.stringify(clear.result)}; free inventory slots when the task ended ${afterClear.freeSlots} (about ${36 - [...invBefore.keys()].length} at the start)`)
        const fill = await taskEnd(mark, 'fill', 240_000)
        assert.equal(fill.state, 'done', JSON.stringify(fill.error ?? fill.result))
        await botSaid(mark, /Cleared and filled in again/)
        for (const c of cells) assert.equal((await game.worldBlock(c)).id, 'minecraft:dirt', `(${c.x},${c.y},${c.z}) is dirt after filling`)
        notes.push(`took ${unloaded} items back out of the chest; fill ${fill.id}: ${JSON.stringify(fill.result)}`)
        void clearResult
      } finally {
        // Whether it worked or not, what is extra in the chests has to go back into the inventory
        await sleep(300)
        await game.taskCancel(BOT).catch(() => {})
        const leftB = (await chestAt(B))?.items ?? []
        if (leftB.length > 0) await directTask({ type: 'withdraw', container: B, items: leftB.map((i) => ({ id: i.id, meta: i.meta ?? 0, count: i.count })) }).catch(() => {})
        const extra = ((await chestAt(A))?.items ?? []).map((i) => ({ id: i.id, meta: i.meta ?? 0, count: i.count - (aBefore.get(i.meta ? `${i.id}/${i.meta}` : i.id) ?? 0) })).filter((i) => i.count > 0)
        if (extra.length > 0) await directTask({ type: 'withdraw', container: A, items: extra }).catch(() => {})
      }
      const invAfter = totals((await game.botStatus(BOT)).inventory)
      const changed = [...new Set([...invBefore.keys(), ...invAfter.keys()])].filter((k) => invBefore.get(k) !== invAfter.get(k)).map((k) => `${k} ${invBefore.get(k) ?? 0}→${invAfter.get(k) ?? 0}`)
      notes.push(`inventory compared with the start of this scenario: ${changed.join(', ') || 'no change'}`)
      assert.equal((await chestAt(B))?.usedSlots ?? 0, 0, 'the empty chest is empty again')
    })

    // ── 3. Teleporting home (the flattened place is a dozen blocks from home) ──
    await scenario('go_home: teleport back to the home set at the beginning', async (notes) => {
      let before = (await game.botStatus(BOT)).block!
      if (Math.hypot(before.x - homeBlock.x, before.z - homeBlock.z) < 5) {
        // Too close to home to see a teleport: have it walk some ten blocks southeast first (the grass downhill)
        const away = { x: homeBlock.x + 9, z: homeBlock.z + 7 }
        const m = events.length
        script({ toolCalls: [{ name: 'go_to', input: away }] }, { text: '' }, { text: '' })
        await command(`First walk to x=${away.x} z=${away.z}`)
        const walk = await taskEnd(m, 'goto', 60_000)
        assert.equal(walk.state, 'done', JSON.stringify(walk.error ?? walk.result))
        await idle()
        before = (await game.botStatus(BOT)).block!
        notes.push(`walked away first: goto ${walk.id} → (${before.x},${before.y},${before.z})`)
      }
      assert.ok(Math.hypot(before.x - homeBlock.x, before.z - homeBlock.z) >= 5, `it should be some way from home before teleporting; it is at ${JSON.stringify(before)}, home is at ${JSON.stringify(homeBlock)}`)
      const mark = events.length
      script(
        { toolCalls: [{ name: 'go_home', input: { name: HOME } }] },
        { text: '' },
        (text) => {
          assert.match(text, /Task t\w+ \(home\) finished\. Result: \{"dim":0,"block":\{/, `sees the result when woken: ${text.slice(0, 300)}`)
          return { text: 'Back home.' }
        },
      )
      await command(`Go back to ${HOME}`)
      const task = await taskEnd(mark, 'home', 30_000)
      assert.equal(task.state, 'done', JSON.stringify(task.error ?? task.result))
      await botSaid(mark, /Back home/)
      const after = (await game.botStatus(BOT)).block!
      const dist = Math.hypot(after.x - homeBlock.x, after.z - homeBlock.z)
      assert.ok(dist <= 1.5 && Math.abs(after.y - homeBlock.y) <= 1, `after teleporting it is at ${JSON.stringify(after)}, home is at ${JSON.stringify(homeBlock)}`)
      notes.push(`teleported from (${before.x},${before.y},${before.z}) to (${after.x},${after.y},${after.z}); task result ${JSON.stringify(task.result)}`)
    })

    // ── 4. Storing in a chest and retrieving it again ──
    await scenario('deposit / withdraw: put one kind of item in a chest, then take the same number out', async (notes) => {
      if (!emptyChest) throw new Skip('needs an empty chest nearby')
      const box = emptyChest
      status = await game.botStatus(BOT)
      const counts = new Map<string, number>()
      for (const it of status.inventory ?? []) if (!it.id.startsWith('TConstruct:') && !it.meta) counts.set(it.id, (counts.get(it.id) ?? 0) + it.count)
      const [itemId, have] = [...counts.entries()].sort((a, b) => b[1] - a[1])[0] ?? []
      assert.ok(itemId && have, 'the inventory has something to store')
      const amount = Math.min(have, 70)
      const before = (box.items ?? []).filter((i) => i.id === itemId).reduce((n, i) => n + i.count, 0)
      const at = { x: box.x, y: box.y, z: box.z }
      notes.push(`chest (${at.x},${at.y},${at.z}), item ${itemId} ×${amount} (${have} in the inventory, ${before} in the chest at first)`)

      const mark = events.length
      // The answers of three turns are queued beforehand: look at the chest and store → (woken when stored) retrieve
      // → (woken when retrieved) answer
      script(
        { toolCalls: [{ name: 'list_containers', input: { radius: 32 } }] },
        (text) => {
          assert.match(text, new RegExp(`\\(${at.x},${at.y},${at.z}\\) Chest \\[minecraft:chest\\]`), 'the result of list_containers has this chest')
          return { toolCalls: [{ name: 'deposit_items', input: { container: at, items: [{ id: itemId, count: amount }] } }] }
        },
        { text: '' },
        (text) => {
          assert.match(text, /Task t\w+ \(deposit\) finished\. Result: \{"moved":\d+/, `sees the result of deposit when woken: ${text.slice(0, 300)}`)
          return { toolCalls: [{ name: 'withdraw_items', input: { container: at, items: [{ id: itemId, count: amount }] } }] }
        },
        { text: '' },
        (text) => {
          assert.match(text, /Task t\w+ \(withdraw\) finished\. Result: \{"moved":\d+/, `sees the result of withdraw when woken: ${text.slice(0, 300)}`)
          return { text: 'Stored and taken out again, the count is unchanged.' }
        },
      )
      const sent = await rcon(`tell ${BOT} Put ${amount} of ${itemId} in the chest`)
      assert.equal(sent.code, 0, `RCON tell: ${sent.out}`)
      const deposit = await taskEnd(mark, 'deposit', 90_000)
      assert.equal(deposit.state, 'done', JSON.stringify(deposit.error ?? deposit.result))
      assert.equal(deposit.result?.moved, amount)
      const whisper = eventsSince(mark).find((e) => e.event === 'whisper')
      notes.push(`triggered by: RCON tell → whisper event from=${String(whisper?.data.from)}`)
      notes.push(`deposit ${deposit.id}: ${JSON.stringify(deposit.result)}`)
      const withdraw = await taskEnd(mark, 'withdraw', 90_000)
      assert.equal(withdraw.state, 'done', JSON.stringify(withdraw.error ?? withdraw.result))
      assert.equal(withdraw.result?.moved, amount)
      await botSaid(mark, /the count is unchanged/)
      notes.push(`withdraw ${withdraw.id}: ${JSON.stringify(withdraw.result)}`)
      const after = await game.botStatus(BOT)
      const haveAfter = (after.inventory ?? []).filter((i) => i.id === itemId).reduce((n, i) => n + i.count, 0)
      assert.equal(haveAfter, have, 'the inventory has as many of this item as at the start')
    })

    // ── 4b. haul: moving something between the two chests and back ──
    await scenario('haul_items: move one kind of item from one chest to another, then back', async (notes) => {
      if (!emptyChest || !stockChest) {
        throw new Skip('needs an empty chest and a stocked one nearby')
      }
      const A = posOf(stockChest)
      const B = posOf(emptyChest)
      // Choose the kind with the lowest count in the chest with goods (one trip is enough)
      const stock = ((await chestAt(A))?.items ?? []).filter((i) => !i.id.startsWith('questbook:')).sort((x, y) => x.count - y.count)[0]
      assert.ok(stock, 'the stocked chest has something to move')
      const filter = stock.meta ? { id: stock.id, meta: stock.meta } : { id: stock.id }
      const mark = events.length
      script(
        { toolCalls: [{ name: 'haul_items', input: { from: A, to: B, items: [filter] } }] },
        { text: '' },
        (text) => {
          assert.match(text, new RegExp(`Task t\\w+ \\(haul\\) finished\\. Result: \\{"moved":${stock.count},"trips":\\d+`), `sees the result of haul when woken: ${text.slice(0, 300)}`)
          return { toolCalls: [{ name: 'haul_items', input: { from: B, to: A, items: [filter] } }] }
        },
        { text: '' },
        (text) => {
          assert.match(text, new RegExp(`Task t\\w+ \\(haul\\) finished\\. Result: \\{"moved":${stock.count},"trips":\\d+`), `sees the result of the second haul when woken: ${text.slice(0, 300)}`)
          return { text: 'Moved it there and back again.' }
        },
      )
      await command(`Move all the ${stock.id} in the chest at (${A.x},${A.y},${A.z}) to (${B.x},${B.y},${B.z}), then move it back`)
      const first = await taskEnd(mark, 'haul', 120_000)
      assert.equal(first.state, 'done', JSON.stringify(first.error ?? first.result))
      await botSaid(mark, /Moved it there and back again/, 120_000)
      const hauls = eventsSince(mark).filter((e) => e.event === 'task.update' && (e.data.task as TaskInfo).type === 'haul' && (e.data.task as TaskInfo).state === 'done').map((e) => e.data.task as TaskInfo)
      notes.push(`${stock.id} ×${stock.count}: there ${hauls[0]?.id} ${JSON.stringify(hauls[0]?.result)}, back ${hauls[1]?.id} ${JSON.stringify(hauls[1]?.result)}`)
      // Both chests are as they were at the start; the same kind of item in the bot's own inventory wasn't touched
      const key = stock.meta ? `${stock.id}/${stock.meta}` : stock.id
      assert.equal(totals((await chestAt(A))?.items).get(key), stock.count)
      assert.equal(totals((await chestAt(B))?.items).get(key), undefined)
    })

    // ── Switch to the OpenAI-compatible provider, which all later scenarios use ──
    await brain.call('POST', '/models/use', { providerId: openai.provider.id, modelId: openai.provider.models[0].id, line: 'work' })
    say("Switched the work line's model to the OpenAI-compatible one on the panel")

    // ── 5. Waking again after a task failed ──
    await scenario('woken after a failure: fill with a block it does not carry (no_material)', async (notes) => {
      // It needs a cell that is certainly air with a solid block below: right above the place just flattened is the
      // most reliable (the ground often has a thin layer of snow, which isn't air)
      let spot = flat ? { x: flat.x1 + 2, y: flat.y + 1, z: flat.z1 + 2 } : undefined
      if (spot) {
        const [here, below] = await Promise.all([game.worldBlock(spot), game.worldBlock({ ...spot, y: spot.y - 1 })])
        if (!here.air || !below.solid) spot = undefined
      }
      spot ??= await findEmptySpot(game, BOT)
      notes.push(`the cell to fill: (${spot.x},${spot.y},${spot.z})`)
      const mark = events.length
      script(
        { toolCalls: [{ name: 'fill_area', input: { x1: spot.x, y1: spot.y, z1: spot.z, x2: spot.x, y2: spot.y, z2: spot.z, item: 'minecraft:diamond_block' } }] },
        { text: '' },
        (text) => {
          const m = /Task t\w+ \(fill\) failed: no_material — (.*?) detail=(\{.*?\})(?: Done so far|$)/m.exec(text)
          assert.ok(m, `sees the reason for the failure when woken: ${text.slice(0, 400)}`)
          const detail = JSON.parse(m[2]!)
          const what = detail.item?.id ?? detail.items?.[0]?.id ?? 'the thing'
          return { text: `Cannot place it: I have no ${what}, ${detail.missing} missing.` }
        },
      )
      await command(`Place a diamond block at (${spot.x},${spot.y},${spot.z})`)
      const task = await taskEnd(mark, 'fill', 60_000)
      assert.equal(task.state, 'failed')
      assert.equal(task.error?.code, 'no_material')
      const said = await botSaid(mark, /I have no minecraft:diamond_block, 1 missing/)
      notes.push(`fill ${task.id} failed: ${JSON.stringify(task.error)}`)
      notes.push(`it said: ${String(said.data.message)}`)
    })

    await scenario('woken after a failure: go_home to a home that does not exist (invalid)', async (notes) => {
      const mark = events.length
      script(
        { toolCalls: [{ name: 'go_home', input: { name: 'no_such_home_xyz' } }] },
        { text: '' },
        (text) => {
          assert.match(text, /Task t\w+ \(home\) failed: invalid — Unknown Home: 'no_such_home_xyz'!/, `sees the reason for the failure when woken: ${text.slice(0, 300)}`)
          return { text: 'There is no home called no_such_home_xyz.' }
        },
      )
      await command('Go back to no_such_home_xyz')
      const task = await taskEnd(mark, 'home', 30_000)
      assert.equal(task.state, 'failed')
      await botSaid(mark, /There is no home called no_such_home_xyz/)
      notes.push(`home ${task.id} failed: ${JSON.stringify(task.error)}`)
    })

    await scenario('withdraw something the chest does not have: the task counts as finished, but the result has missing', async (notes) => {
      if (!emptyChest) throw new Skip('needs an empty chest nearby')
      const box = emptyChest
      const mark = events.length
      script(
        { toolCalls: [{ name: 'withdraw_items', input: { container: { x: box.x, y: box.y, z: box.z }, items: [{ id: 'minecraft:diamond', count: 2 }] } }] },
        { text: '' },
        (text) => {
          const m = /Task t\w+ \(withdraw\) finished\. Result: (\{.*\})/.exec(text)
          assert.ok(m, `sees the result when woken: ${text.slice(0, 300)}`)
          const result = JSON.parse(m[1]!)
          assert.equal(result.moved, 0)
          return { text: `The chest has no diamonds, ${result.missing[0].count} missing.` }
        },
      )
      await command('Take 2 diamonds from the chest')
      const task = await taskEnd(mark, 'withdraw', 60_000)
      assert.equal(task.state, 'done')
      await botSaid(mark, /The chest has no diamonds, 2 missing/)
      notes.push(`withdraw ${task.id}: ${JSON.stringify(task.result)}`)
    })

    await scenario('woken after a failure: go_to a place 5000 blocks away (unreachable, too far)', async (notes) => {
      const here = (await game.botStatus(BOT)).block!
      const mark = events.length
      script(
        { toolCalls: [{ name: 'go_to', input: { x: here.x + 5000, z: here.z } }] },
        { text: '' },
        (text) => {
          const hits = text.match(/Task t\w+ \(goto\) failed: unreachable — that is 5000 blocks away and the bot walks at most \d+; teleport closer first/g) ?? []
          assert.equal(hits.length, 1, `sees one "too far" failure when woken: ${text.slice(0, 400)}`)
          return { text: 'Too far to walk; I have to teleport closer first.' }
        },
      )
      await command(`Walk to x=${here.x + 5000} z=${here.z}`)
      const task = await taskEnd(mark, 'goto', 30_000)
      assert.equal(task.state, 'failed')
      assert.equal(task.error?.code, 'unreachable')
      await botSaid(mark, /Too far to walk/)
      const copies = eventsSince(mark).filter((e) => e.event === 'task.update' && (e.data.task as TaskInfo).id === task.id && (e.data.task as TaskInfo).state === 'failed').length
      notes.push(`goto ${task.id} failed: ${task.error?.message}; the body sent ${copies} task.update for this failure`)
      if (copies > 1) findings.push(`When a task fails right at the start (goto, too far), the body sends the failed task.update ${copies} times (the first without finishedAt). The brain removes duplicates by task id, so the model saw it only once.`)
    })

    await scenario('woken after a failure: put the pickaxe in a chest and go dig stone (no_tool), then take the pickaxe back', async (notes) => {
      if (!emptyChest) {
        throw new Skip('needs an empty chest nearby')
      }
      const B = posOf(emptyChest)
      const pick = { id: 'TConstruct:pickaxe', count: 1 }
      const hasPick = async () => ((await game.botStatus(BOT)).inventory ?? []).some((i) => i.id === pick.id)
      assert.ok(await hasPick(), "the inventory has the Tinkers' pickaxe at the start")
      const stone = await findSurfaceStone(game, BOT)
      notes.push(`the stone to dig: (${stone.x},${stone.y},${stone.z})`)
      const mark = events.length
      script(
        { toolCalls: [{ name: 'deposit_items', input: { container: B, items: [pick] } }] },
        { text: '' },
        (text) => {
          assert.match(text, /Task t\w+ \(deposit\) finished\. Result: \{"moved":1/, `the pickaxe is in the chest: ${text.slice(0, 300)}`)
          return { toolCalls: [{ name: 'probe_block', input: stone }, { name: 'dig_blocks', input: { blocks: [stone] } }] }
        },
        (text) => {
          // Without a pickaxe, probe already says it can't be dug
          assert.match(text, /You cannot dig it/, `the result of probe_block without a pickaxe: ${text.slice(0, 400)}`)
          return { text: '' }
        },
        (text) => {
          const m = /Task t\w+ \(dig\) failed: no_tool — (.*?) detail=(\{.*?\})(?: Done so far|$)/m.exec(text)
          assert.ok(m, `sees no_tool when woken: ${text.slice(0, 400)}`)
          const detail = JSON.parse(m[2]!)
          assert.equal(detail.block, 'minecraft:stone')
          return {
            toolCalls: [
              { name: 'withdraw_items', input: { container: B, items: [pick] } },
            ],
          }
        },
        { text: '' },
        (text) => {
          assert.match(text, /Task t\w+ \(withdraw\) finished\. Result: \{"moved":1/, `the pickaxe is back: ${text.slice(0, 300)}`)
          return { text: 'I have the pickaxe back.' }
        },
      )
      try {
        await command(`Put the pickaxe in the chest at (${B.x},${B.y},${B.z}), then go dig the stone at (${stone.x},${stone.y},${stone.z})`)
        const dig = await taskEnd(mark, 'dig', 120_000)
        assert.equal(dig.state, 'failed', JSON.stringify(dig.result))
        assert.equal(dig.error?.code, 'no_tool')
        notes.push(`dig ${dig.id} failed: ${JSON.stringify(dig.error)}`)
        await botSaid(mark, /I have the pickaxe back/, 90_000)
        assert.equal((await game.worldBlock(stone)).id, 'minecraft:stone', 'the stone is still there')
      } finally {
        // Whether it worked or not, the pickaxe has to go back into the inventory
        await sleep(300)
        if (!(await hasPick())) {
          await game.taskCancel(BOT).catch(() => {})
          await directTask({ type: 'withdraw', container: B, items: [pick] }).catch(() => {})
        }
      }
      assert.ok(await hasPick(), 'the pickaxe is in the inventory at the end')
    })

    // ── 5b. Picking things up from the ground ──
    await scenario('collect_items: pick up things lying on the ground a few blocks away', async (notes) => {
      const here = (await game.botStatus(BOT)).block!
      const spot = { x: here.x + 4, y: here.y + 1, z: here.z + 1 }
      const before = totals((await game.botStatus(BOT)).inventory).get('minecraft:snowball') ?? 0
      // Put a dropped item a few blocks away with RCON (5 snowballs; the numeric item id in 1.7.10 is 332)
      const summoned = await rcon(`summon Item ${spot.x} ${spot.y} ${spot.z} {Item:{id:332,Count:5,Damage:0}}`)
      assert.match(summoned.out, /summoned/i, `RCON summon: ${summoned.out}`)
      await sleep(600)
      const lying = ((await game.worldEntities(spot, { radius: 6 })).entities ?? []).filter((e) => e.type === 'item')
      assert.ok(lying.length >= 1, 'there are drops on the ground')
      const expected = lying.filter((e) => e.item?.id === 'minecraft:snowball').reduce((n, e) => n + (e.item?.count ?? 0), 0)
      const mark = events.length
      script(
        { toolCalls: [{ name: 'look_around', input: { radius: 8 } }] },
        (text) => {
          assert.match(text, /\d+× dropped item minecraft:snowball/, `look_around sees the snowballs on the ground: ${text.slice(0, 400)}`)
          return { toolCalls: [{ name: 'collect_items', input: { x: spot.x, y: here.y, z: spot.z, radius: 6 } }] }
        },
        { text: '' },
        (text) => {
          assert.match(text, /Task t\w+ \(collect\) finished\. Result: \{"pickedUpStacks":\d+/, `sees the result of collect when woken: ${text.slice(0, 300)}`)
          return { text: 'Picked up what was on the ground.' }
        },
      )
      await command('Pick up the things on the ground next to you')
      const task = await taskEnd(mark, 'collect', 60_000)
      assert.equal(task.state, 'done', JSON.stringify(task.error ?? task.result))
      await botSaid(mark, /Picked up/)
      const left = ((await game.worldEntities(spot, { radius: 4 })).entities ?? []).filter((e) => e.type === 'item' && e.item?.id === 'minecraft:snowball')
      assert.equal(left.length, 0, 'the snowballs put down were picked up')
      const after = totals((await game.botStatus(BOT)).inventory).get('minecraft:snowball') ?? 0
      assert.ok(after - before >= 5, `the inventory has at least the 5 snowballs more (${before} → ${after})`)
      notes.push(`collect ${task.id}: ${JSON.stringify(task.result)}; snowballs ${before} → ${after} (${expected} on the ground at the time)`)
    })

    // ── 5c. Bringing something to someone else (another bot), then teleporting home ──
    await scenario(`give_items: walk up to ${OTHER} and throw it something, then teleport home`, async (notes) => {
      const other = await game.botStatus(OTHER).catch(() => undefined)
      if (!other?.online) {
        throw new Skip(`${OTHER} is not online`)
      }
      const before = totals((await game.botStatus(BOT)).inventory).get('minecraft:snowball') ?? 0
      assert.ok(before >= 3, 'the inventory has snowballs to give')
      const from = (await game.botStatus(BOT)).block!
      const mark = events.length
      script(
        { toolCalls: [{ name: 'get_player_position', input: { player: OTHER } }] },
        (text) => {
          assert.match(text, new RegExp(`${OTHER} is in overworld \\(dim 0\\) at \\(-?\\d+,\\d+,-?\\d+\\)`), `the result of get_player_position: ${text.slice(0, 200)}`)
          return { toolCalls: [{ name: 'give_items', input: { player: OTHER, items: [{ id: 'minecraft:snowball', count: 3 }] } }] }
        },
        { text: '' },
        (text) => {
          assert.match(text, /Task t\w+ \(give\) finished\. Result: \{"dropped":3/, `sees the result of give when woken: ${text.slice(0, 300)}`)
          return { toolCalls: [{ name: 'go_home', input: { name: HOME } }] }
        },
        { text: '' },
        (text) => {
          assert.match(text, /Task t\w+ \(home\) finished/, `teleported home: ${text.slice(0, 200)}`)
          return { text: 'Delivered, and I am back.' }
        },
      )
      await command(`Bring ${OTHER} 3 snowballs, then go home`)
      const give = await taskEnd(mark, 'give', 180_000)
      assert.equal(give.state, 'done', JSON.stringify(give.error ?? give.result))
      await botSaid(mark, /Delivered/, 60_000)
      const after = totals((await game.botStatus(BOT)).inventory).get('minecraft:snowball') ?? 0
      assert.equal(before - after, 3, 'the inventory has 3 snowballs fewer')
      const dist = Math.hypot(from.x - (other.block?.x ?? 0), from.z - (other.block?.z ?? 0))
      const seconds = ((give.finishedAt ?? 0) - (give.startedAt ?? 0)) / 1000
      notes.push(`give ${give.id}: walked about ${dist.toFixed(0)} blocks, ${seconds.toFixed(1)} s, result ${JSON.stringify(give.result)}; snowballs ${before} → ${after}`)
      const still = await game.botStatus(OTHER)
      const moved = JSON.stringify(still.block) !== JSON.stringify(other.block)
      notes.push(`${OTHER} ${moved ? `moved: ${JSON.stringify(other.block)} → ${JSON.stringify(still.block)}` : `was not moved: still at (${still.block?.x},${still.block?.y},${still.block?.z})`}, task ${still.task ? still.task.type : 'none'}`)
      if (moved) findings.push(`After give_items the position of ${OTHER} changed: ${JSON.stringify(other.block)} → ${JSON.stringify(still.block)} (${BOT} may have pushed it aside when walking up).`)
    })

    // ── 6. Cancelling a task itself: "the task was cancelled" shouldn't wake it again ──
    await scenario('cancel_task: after it cancels its own follow task, the model is not woken again for "the task was canceled"', async (notes) => {
      let mark = events.length
      script({ toolCalls: [{ name: 'follow_player', input: { player: 'Nobody_Online' } }] }, { text: '' })
      await command('Follow Nobody_Online')
      await until('the follow task to start', () => eventsSince(mark).some((e) => e.event === 'task.update' && (e.data.task as TaskInfo).type === 'follow' && (e.data.task as TaskInfo).state === 'running'), 10_000)
      await idle()
      mark = events.length
      script(
        { toolCalls: [{ name: 'cancel_task', input: {} }] },
        (text) => {
          assert.match(text, /Canceled 1 task\(s\): t\w+\./, `the result of cancel_task: ${text.slice(0, 200)}`)
          return { text: 'No longer following.' }
        },
      )
      await command('Stop following')
      await botSaid(mark, /No longer following/)
      const canceled = await taskEnd(mark, 'follow', 5000)
      assert.equal(canceled.state, 'canceled')
      notes.push(`follow ${canceled.id} was canceled; the model was not woken again after that (ensured by the check for extra calls at the end of this scenario)`)
    })

    // ── 7. Resuming after a brain restart: the task ends while the brain is away, and it is still woken after the
    // restart ──
    await scenario('the brain resumes after a restart: a task ends while the brain is down, and the replayed event wakes it after the restart', async (notes) => {
      const here = (await game.botStatus(BOT)).block!
      // Walk to a place a dozen blocks away (the grass downhill to the southeast), enough to walk for several seconds
      const target = { x: here.x + 12, z: here.z + 9 }
      const mark = events.length
      script({ toolCalls: [{ name: 'go_to', input: target }] }, { text: '' })
      await command(`Walk to x=${target.x} z=${target.z}`)
      await until('the goto task to start', () => eventsSince(mark).some((e) => e.event === 'task.update' && (e.data.task as TaskInfo).type === 'goto' && (e.data.task as TaskInfo).state === 'running'), 10_000)
      await idle()
      brain.child.kill('SIGTERM')
      assert.equal(await brain.exited, 0, 'the brain exits cleanly')
      const task = await taskEnd(mark, 'goto', 90_000)
      notes.push(`goto ${task.id} ended while the brain was down: ${task.state} ${JSON.stringify(task.result ?? task.error)}`)
      const resume = JSON.parse(fs.readFileSync(path.join(dataDir, 'bridge-state.json'), 'utf8'))
      const endSeq = events.find((e) => e.event === 'task.update' && (e.data.task as TaskInfo).id === task.id && (e.data.task as TaskInfo).state === task.state)!.seq!
      assert.ok(resume.lastSeq < endSeq, `the position the brain saved (${resume.lastSeq}) is before the event of the task's end (${endSeq})`)

      script(
        (text) => {
          assert.match(text, new RegExp(`Task ${task.id} \\(goto\\) ${task.state === 'done' ? 'finished' : 'failed'}`), `sees how the task ended when woken after the restart: ${text.slice(0, 300)}`)
          return { text: 'I am back; that walk is finished.' }
        },
      )
      const mark2 = events.length
      brain = await startBrain(dataDir, password)
      await botSaid(mark2, /I am back/, 30_000)
      assert.match(brain.output(), /resuming after seq \d+/, 'resumes from the saved position after the restart')
      notes.push(`the handshake after the restart: ${/\[bridge\] connected.*$/m.exec(brain.output())?.[0] ?? ''}`)
    })

    // ── 8. Restart of the test server (optional) ──
    if (RESTART_SERVER) {
      await scenario('the test server restarts: the bot comes online by itself, the brain reconnects by itself, and it takes instructions as before', async (notes) => {
        // Before the restart, leave a task that doesn't end by itself (following someone who isn't online waits in
        // place)
        const m0 = events.length
        script({ toolCalls: [{ name: 'follow_player', input: { player: 'Nobody_Online' } }] }, { text: '' })
        await command('Follow Nobody_Online')
        const started = await until('the follow task to start', () => eventsSince(m0).find((e) => e.event === 'task.update' && (e.data.task as TaskInfo).type === 'follow' && (e.data.task as TaskInfo).state === 'running'), 10_000)
        const followId = (started.data.task as TaskInfo).id
        await idle()

        const epochBefore = (await brain.call('GET', '/overview')).bridge.hello.serverEpoch
        const spawnLogBefore = ((await brain.call('GET', '/log')).entries as { text: string }[]).filter((e) => /so it was brought online/.test(e.text)).length
        say('    Restarting the test server (tools/testserver restart); this waits until it is fully up…')
        const t0 = Date.now()
        const res = await run(path.join(REPO_ROOT, 'tools', 'testserver'), ['restart'], 600_000)
        assert.equal(res.code, 0, `tools/testserver restart: ${res.out.slice(-300)}`)
        notes.push(`tools/testserver restart: ${res.out.split('\n').slice(-2).join(' / ')} (${((Date.now() - t0) / 1000).toFixed(0)} s in all)`)
        const ov = await until('the brain to reconnect to the restarted server', async () => {
          const o = await brain.call('GET', '/overview')
          return o.bridge.state === 'connected' && o.bridge.hello.serverEpoch !== epochBefore ? o : undefined
        }, 60_000, 500)
        notes.push(`the brain reconnected: epoch ${epochBefore} → ${ov.bridge.hello.serverEpoch}`)
        await until(`${BOT} to come online by itself`, async () => (await brain.call('GET', '/overview')).bot.status?.online === true, 30_000, 500)
        await until("the script's own connection to come back", () => observer.isConnected(), 30_000)
        await sleep(1500)
        const log = (await brain.call('GET', '/log')).entries as { kind: string; text: string }[]
        const spawnLogAfter = log.filter((e) => /so it was brought online/.test(e.text)).length
        notes.push(spawnLogAfter > spawnLogBefore ? 'it did not come back by itself: the brain found it offline and brought it online' : 'the bot came back by itself (the mod does this); the brain did not spawn it again')
        assert.ok(log.some((e) => e.kind === 'event' && /You came online/.test(e.text)), 'the brain received the event of coming online after the restart (replayed)')

        // The task that wasn't finished before the restart: the body starts it over by itself, and the brain needn't
        // (and didn't) start it again
        const tasks = await game.taskList(BOT)
        assert.equal(tasks.active?.id, followId, `the task running after the restart is still the same one: ${JSON.stringify(tasks.active)}`)
        assert.equal(tasks.active?.state, 'running')
        assert.deepEqual((await brain.call('GET', '/overview')).agent.trackedTasks, [followId], 'the brain still remembers this unfinished task')
        notes.push(`the follow ${followId} from before the restart started again by itself`)
        // The owner cancels it on the panel: the model shouldn't be woken for that (ensured by the check for "extra
        // calls" at the end of this scenario)
        const m1 = events.length
        assert.deepEqual(await brain.call('POST', '/tasks/cancel', { id: followId }), { canceled: 1 })
        const canceled = await taskEnd(m1, 'follow', 5000)
        assert.equal(canceled.state, 'canceled')
        await sleep(800)

        const mark = events.length
        script({ toolCalls: [{ name: 'get_status', input: {} }] }, (text) => {
          assert.match(text, new RegExp(`${BOT}: online in overworld`))
          return { text: 'I am still here after the server restart.' }
        })
        await command('The server has just restarted, are you all right?')
        await botSaid(mark, /I am still here after the server restart/, 30_000)
      })
    }
  } finally {
    // Wrapping up: stop the brain and the mock model, delete the temporary home, disconnect the observer; all that is
    // left in the world is that small flat place
    if (brain.child.exitCode === null) {
      brain.child.kill('SIGTERM')
      await Promise.race([brain.exited, sleep(5000)])
      if (brain.child.exitCode === null) brain.child.kill('SIGKILL')
    }
    await game.taskCancel(BOT).catch(() => {})
    await game.botCommand(BOT, `delhome ${HOME}`).catch(() => {})
    // Inventory and chests compared with the start
    try {
      const diff = (a: Map<string, number>, b: Map<string, number>) =>
        [...new Set([...a.keys(), ...b.keys()])].filter((k) => (a.get(k) ?? 0) !== (b.get(k) ?? 0)).map((k) => `${k} ${a.get(k) ?? 0}→${b.get(k) ?? 0}`)
      const end = await game.botStatus(BOT)
      fixtureChanges.push(`${BOT}'s inventory: ${diff(startInventory, totals(end.inventory)).join(', ') || 'no change'} (now at ${JSON.stringify(end.block)})`)
      for (const c of startChests) {
        const now = await chestAt(c)
        fixtureChanges.push(`chest (${c.x},${c.y},${c.z}): ${diff(totals(c.items), totals(now?.items)).join(', ') || 'no change'}`)
      }
    } catch (e) {
      fixtureChanges.push(`could not compare the inventory and the chests: ${e instanceof Error ? e.message : String(e)}`)
    }
    observer.stop()
    await llm.stop()
    await talkLlm.stop()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }

  // ── Summary ──
  console.log('\n══ Results of the live run ══')
  for (const o of outcomes) {
    if (o.skipped) console.log(`– ${o.name}: skipped, not verified (${o.skipped})`)
    else console.log(`${o.ok ? '✔' : '✖'} ${o.name} (${o.seconds.toFixed(1)} s)${o.error ? `\n    ${o.error}` : ''}`)
  }
  const apis = new Map<string, number>()
  for (const r of llm.requests) apis.set(r.api, (apis.get(r.api) ?? 0) + 1)
  console.log(`Model calls: ${llm.requests.length} (${[...apis.entries()].map(([k, v]) => `${k} ${v}`).join(', ')}), all to the mock model service on this machine`)
  console.log(
    summaryCalls > 0
      ? `${summaryCalls} of them wrote a summary because the history was too long (this script lowers the compaction threshold to 12000); the scenarios after the compaction are in the results above`
      : 'this run did not trigger history compaction',
  )
  // The mock model service checks each request by the rules of the real APIs (alternating roles, tool calls paired
  // with results); anything it rejected means that the brain sent an invalid request
  if (llm.rejected.length > 0) {
    findings.push(`${llm.rejected.length} requests had malformed messages and were rejected by the mock model service: ${llm.rejected.slice(0, 3).map((r) => `${r.api} ${r.reason}`).join(' ‖ ')}`)
  }
  console.log(`Request format: ${llm.requests.length - llm.rejected.length}/${llm.requests.length} passed the mock model service's checks, which follow the rules of the real APIs`)
  if (findings.length > 0) {
    console.log('\nWorth attention:')
    for (const f of findings) console.log(`- ${f}`)
  }
  console.log('\nCompared with the start (the dug dirt and stone and the snowballs given away and picked up show here):')
  for (const f of fixtureChanges) console.log(`- ${f}`)
  const skipped = outcomes.filter((o) => o.skipped).length
  const failed = outcomes.filter((o) => !o.ok && !o.skipped).length
  const passed = outcomes.length - skipped - failed
  console.log(`\n${passed} scenarios passed, ${failed} failed, ${skipped} skipped (skipped ones are not verified).`)
  // Having sent an invalid request counts as failed too, since a real API would refuse it. With anything skipped it
  // isn't a full pass either.
  return failed === 0 && skipped === 0 && llm.rejected.length === 0 ? 0 : 1
}

/**
 * Finds a small place (4×4) in the natural terrain southeast of the bot that is uneven and has no trees and no blocks
 * with data.
 * Many runs slowly flatten the area; when everything is flat it falls back to the first place (where flatten has
 * nothing to dig, which also passes).
 */
async function pickFlattenWindow(game: BridgeApi, bot: string): Promise<{ x1: number; z1: number; x2: number; z2: number; note: string }> {
  // The bot stands next to the chests now; 16–39 blocks southeast of it is natural terrain sloping down (on the test
  // server x -58..-35, z -67..-44)
  const me = (await game.botStatus(bot)).block!
  const region = { x1: me.x - 6, z1: me.z + 16, x2: me.x + 17, z2: me.z + 39 }
  const scan: ScanResult = await game.worldScan(region)
  const size = 4
  let best: { x1: number; z1: number; x2: number; z2: number; note: string; score: number } | undefined
  for (let zi = 0; zi + size <= scan.heights.length; zi++) {
    for (let xi = 0; xi + size <= scan.heights[0]!.length; xi++) {
      const cells: number[] = []
      for (let dz = 0; dz < size; dz++) for (let dx = 0; dx < size; dx++) cells.push(scan.heights[zi + dz]![xi + dx]!)
      const min = Math.min(...cells)
      const max = Math.max(...cells)
      const spread = max - min
      if (spread < 1 || spread > 3) continue // completely flat is pointless; large differences mostly mean trees or pits
      const x1 = scan.x1 + xi
      const z1 = scan.z1 + zi
      const dist = Math.hypot(x1 - me.x, z1 - me.z)
      // Prefer the nearest that is at least 8 blocks away: it teleports home from there later, and too close wouldn't
      // show a teleport
      const score = dist >= 8 ? dist : 1000 - dist
      if (!best || score < best.score) best = { x1, z1, x2: x1 + size - 1, z2: z1 + size - 1, note: `heights ${min}..${max}, ${dist.toFixed(0)} blocks from it`, score }
    }
  }
  if (best) return best
  return { x1: region.x2 - 3, z1: region.z2 - 3, x2: region.x2, z2: region.z2, note: 'no uneven piece is left around here, using one that is already flat' }
}

/**
 * Finds a stone exposed on the surface near the bot (it is the top block, so it can be reached without digging
 * something else first).
 */
async function findSurfaceStone(game: BridgeApi, bot: string): Promise<{ x: number; y: number; z: number }> {
  const b = (await game.botStatus(bot)).block!
  const scan = await game.worldScan({ x1: b.x - 10, z1: b.z - 10, x2: b.x + 10, z2: b.z + 10 })
  const stone = scan.palette?.indexOf('minecraft:stone') ?? -1
  let best: { x: number; y: number; z: number; d: number } | undefined
  scan.heights.forEach((row, zi) => {
    row.forEach((y, xi) => {
      if (scan.tops?.[zi]?.[xi] !== stone) return
      const x = scan.x1 + xi
      const z = scan.z1 + zi
      const d = Math.hypot(x - b.x, z - b.z)
      // Not the block below its feet, and neither too far away nor too different in height
      if (d < 2 || Math.abs(y - b.y) > 4) return
      if (!best || d < best.d) best = { x, y, z, d }
    })
  })
  if (!best) throw new Error('no stone is exposed at the surface within 10 blocks of the bot')
  const found = best as { x: number; y: number; z: number }
  return { x: found.x, y: found.y, z: found.z }
}

/**
 * Finds an air cell with a solid block below it next to the bot (for placing a block it doesn't have). Searches from
 * near to far, at the same height and one block up or down.
 */
async function findEmptySpot(game: BridgeApi, bot: string): Promise<{ x: number; y: number; z: number }> {
  const b = (await game.botStatus(bot)).block!
  const offsets: [number, number][] = []
  for (let dx = -5; dx <= 5; dx++) for (let dz = -5; dz <= 5; dz++) if (Math.max(Math.abs(dx), Math.abs(dz)) >= 2) offsets.push([dx, dz])
  offsets.sort((p, q) => Math.hypot(p[0], p[1]) - Math.hypot(q[0], q[1]))
  for (const [dx, dz] of offsets) {
    for (const dy of [0, 1, -1]) {
      const at = { x: b.x + dx, y: b.y + dy, z: b.z + dz }
      const here = await game.worldBlock(at)
      if (!here.air) continue
      const below = await game.worldBlock({ ...at, y: at.y - 1 })
      const above = await game.worldBlock({ ...at, y: at.y + 1 })
      if (below.solid && !below.tileEntity && above.air) return at
    }
  }
  throw new Error('no free cell to place a block in within 5 blocks of the bot')
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error('The live script itself failed:', e)
    process.exit(3)
  },
)
