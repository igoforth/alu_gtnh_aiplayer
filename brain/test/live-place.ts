// Checks two things about placing and digging blocks against the test server, through the brain's tools
// (place_blocks, use_item, probe_block in run_program, dig_blocks),
// just as the model uses them:
//   1. Feedback entry f16: an indoor stairwell one block wide with walls on both sides, four spruce stairs rising
//      south to the second floor. place_blocks gives blockMeta 2 (rising south) for each cell,
//      all four are /2, and there are no other blocks in the stairwell. (Walking up is a matter of pathfinding,
//      feedback entry f17: the current pathfinding can't walk the half steps of stairs, which isn't tested here.)
//   2. The other half of the same entry: clicking the top side of the ground with a stair in hand, the result states
//      that the stair went into the cell above (before, it only said "the clicked block is still stone");
//      clicking the top side of open ground with a ladder, the result states that it wasn't placed and why (a ladder
//      needs a wall).
//   4. Feedback entry f24: right-clicking a water source with an empty bucket did nothing. Two water sources are set
//      into the ground, and a pit one block deep. The empty bucket is used on the first source: the body looks at the
//      water and right-clicks, and the bucket fills;
//      the full bucket is used on the bottom of the pit: the water pours in; an empty cell is used on the second
//      source and becomes a water cell.
//   5. fill_area's blockMeta: a row of five logs lying sideways (east-west, /4), with a stone at the west end to
//      place against; all five are /4.
//   3. A tool that was missing while filming: a Steel Pipe Casing (13 of gregtech:gt.blockcasings2), with an iron
//      pickaxe and a wrench without a material (level 0) carried.
//      probe_block states that it needs the wrench class at level 2 and why each tool doesn't work; dig_blocks fails
//      with no_tool, and its message says the same.
// The mock model service answers the work line by script: each step looks at the previous result before deciding, and
// the talk line only relays. The brain is a really started process (src/main.ts)
// connected to this checkout's test server (live-brain.ts).
//
//   node test/live-place.ts --at x,y,z [--transcript /tmp/place-model.txt]
//
// --at is where the scene is set up (the block the bot stands in): the script first clears the 13×6×13 box around it
// and covers the layer below its feet with stone, then sets up the stairwell (x+2..x+4,
// z-4..z+3), the second floor (y+3, z+1..z+3) and the Steel Pipe Casing (x-3, y, z+3), teleports the bot to --at,
// clears its inventory and gives it what it needs.
// Don't put it inside the spawn protection. Not part of npm test; no real model API is used.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeClient } from '../src/bridge/client.ts'
import { TESTSERVER_BRIDGE_PORT, TOKEN_FILE, lastTurnText, openRcon, say, sleep, stamp, startBrain, until } from './live-brain.ts'
import type { Step } from './live-brain.ts'
import { MockLlm, talkRelay } from './mock-llm.ts'
import type { MockReply, RecordedLlmRequest } from './mock-llm.ts'

const BOT = process.env.LIVE_BOT ?? 'Alu'
const PANEL_PORT = Number(process.env.LIVE_PANEL_PORT ?? 28775)
const LLM_PORT = Number(process.env.LIVE_LLM_PORT ?? 25622)
const ARGS = process.argv.slice(2)
const arg = (name: string) => (ARGS.includes(name) ? ARGS[ARGS.indexOf(name) + 1] : undefined)
const TRANSCRIPT = arg('--transcript')
const AT = (arg('--at') ?? process.env.LIVE_AT ?? '').split(',').map(Number)

const STAIRS = 'minecraft:spruce_stairs'
const CASING = 'gregtech:gt.blockcasings2'

async function main(): Promise<number> {
  if (AT.length !== 3 || AT.some((n) => !Number.isInteger(n))) throw new Error('Give --at x,y,z: where to set the scene (the block the bot stands on)')
  const [cx, cy, cz] = AT as [number, number, number]
  /** Four stairs: rising south (+z) step by step, the top one level with the second floor. */
  const steps = [0, 1, 2, 3].map((i) => ({ x: cx + 3, y: cy + i, z: cz - 3 + i }))
  const casing = { x: cx - 3, y: cy, z: cz + 3 }
  const stairFloor = { x: cx - 1, y: cy - 1, z: cz - 3 }
  const ladderFloor = { x: cx - 3, y: cy - 1, z: cz - 3 }
  const pool = { x: cx - 5, y: cy - 1, z: cz - 5 }
  const pool2 = { x: cx - 5, y: cy - 1, z: cz - 1 }
  const pitFloor = { x: cx - 3, y: cy - 2, z: cz - 5 }
  const logRow = { x1: cx - 4, y1: cy, z1: cz + 5, x2: cx, y2: cy, z2: cz + 5 }

  const observer = new BridgeClient({
    address: () => ({ host: '127.0.0.1', port: TESTSERVER_BRIDGE_PORT }),
    token: () => fs.readFileSync(TOKEN_FILE, 'utf8').trim(),
    clientName: 'live-place-driver',
    reconnectMinMs: 500,
    reconnectMaxMs: 3000,
  })
  observer.start()
  const game = new BridgeApi(observer)
  await until(`connected to the test server's bridge (127.0.0.1:${TESTSERVER_BRIDGE_PORT})`, () => observer.isConnected(), 8000)

  // ── Mock model and brain ──
  const llm = new MockLlm()
  llm.fallback = (req) => (Array.isArray(req.body?.tools) && req.body.tools.length > 0 ? { text: '' } : { text: '(summary written by the live script)' })
  await llm.start(LLM_PORT)
  const talkLlm = new MockLlm()
  talkLlm.fallback = talkRelay()
  await talkLlm.start(LLM_PORT + 1)
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiplayer-live-place-'))
  fs.chmodSync(dataDir, 0o700)
  const brain = await startBrain(dataDir, undefined, PANEL_PORT)
  say(`The brain has started, panel ${brain.origin}, data directory ${dataDir}`)

  const problems: string[] = []
  let calls = 0
  if (TRANSCRIPT) fs.writeFileSync(TRANSCRIPT, `Placing and digging blocks, live run ${new Date().toLocaleString('en-GB')}\n`)
  const step = (s: Step) => (req: RecordedLlmRequest): MockReply => {
    const seen = lastTurnText(req)
    let reply: MockReply
    try {
      reply = typeof s === 'function' ? s(seen, req) : s
    } catch (e) {
      problems.push(e instanceof Error ? e.message : String(e))
      reply = { text: '' }
    }
    calls++
    if (TRANSCRIPT) {
      const did = [reply.text ? `text: ${reply.text}` : '', ...(reply.toolCalls ?? []).map((c) => `call ${c.name} ${JSON.stringify(c.input ?? {})}`)].filter(Boolean)
      fs.appendFileSync(TRANSCRIPT, `\n━━━ Work line, call ${calls} (${stamp()}) ━━━\n[What it saw (the last message)]\n${seen}\n[Its reply]\n${did.join('\n') || '(empty text, the turn ends)'}\n`)
    }
    return reply
  }
  const expect = (text: string, re: RegExp, what: string): RegExpExecArray => {
    const m = re.exec(text)
    if (!m) throw new Error(`${what}: the result has no ${re}; what it saw was ${text.slice(0, 1200)}`)
    return m
  }
  const call = (name: string, input: unknown): MockReply => ({ toolCalls: [{ name, input }] })
  const waiting = (note: string): MockReply => ({ text: note })
  const at = (p: { x: number; y: number; z: number }) => `\\(${p.x},${p.y},${p.z}\\)`

  llm.enqueue(
    // ── 1. Stairs: each rising south ──
    step(call('place_blocks', { blocks: steps.map((p) => ({ ...p, item: STAIRS, blockMeta: 2 })) })),
    step(waiting('Placing the stairs.')),
    step((seen) => {
      expect(seen, /Task \w+ \(place\) finished\./, 'the stair-placing task finished')
      expect(seen, /"placed":4/, 'all four steps placed')
      expect(seen, /placed from: 4× minecraft:spruce_stairs/, 'spruce stairs were placed')
      if (/skipped|cameOutDifferent/.test(seen)) throw new Error(`Some were skipped or came out facing the wrong way: ${seen.slice(0, 900)}`)
      return call('use_item', { id: STAIRS, on: stairFloor, side: 'up' })
    }),
    // ── 2. Clicking a side with a block in hand ──
    step(waiting('Clicking the floor to place one stair.')),
    step((seen) => {
      expect(seen, new RegExp(`the cell on that face, ${at({ ...stairFloor, y: stairFloor.y + 1 })}, where a block from the hand goes, was [^;]*\\[minecraft:air/0\\], now [^;]*\\[minecraft:spruce_stairs/\\d+\\]`), 'says the stair went into the cell above')
      return call('use_item', { id: 'minecraft:ladder', on: ladderFloor, side: 'up' })
    }),
    step(waiting('Clicking open ground to place a ladder.')),
    step((seen) => {
      expect(seen, new RegExp(`the cell on that face, ${at({ ...ladderFloor, y: ladderFloor.y + 1 })}, where a block from the hand goes, is still [^;]*\\[minecraft:air/0\\]; the block in your hand did not go in: the block's own rule says it cannot stand`), 'says the ladder did not go in, and why')
      return call('run_program', { code: `return (await tool('probe_block', { x: ${casing.x}, y: ${casing.y}, z: ${casing.z} })).text` })
    }),
    // ── 3. Which tool the Steel Pipe Casing needs ──
    step((seen) => {
      expect(seen, /It needs a tool of class "wrench" at level 2 or higher \(what the block itself names\)\./, 'probe says it needs a wrench of level 2')
      expect(seen, /minecraft:iron_pickaxe:0 \(a tool of class pickaxe \d+\) cannot harvest it: not a "wrench"/, 'the iron pickaxe is not a wrench')
      expect(seen, /gregtech:gt\.metatool\.01:16 cannot harvest it: as a "wrench" it is level 0, 2 needed/, 'the wrench is not of a high enough level')
      return call('dig_blocks', { blocks: [casing] })
    }),
    step(waiting('Trying to dig it.')),
    step((seen) => {
      expect(seen, /Task \w+ \(dig\) failed: no_tool — no carried tool can harvest gregtech:gt\.blockcasings2\/13: it needs tool class "wrench" of level 2 or higher; your tools: [^\n]*gregtech:gt\.metatool\.01:16 level 0, too low/, 'the no_tool message says what it needs and why what it carries will not do')
      return call('use_item', { id: 'minecraft:bucket', on: pool })
    }),
    // ── 4. Water ──
    step(waiting('Filling the empty bucket with water.')),
    step((seen) => {
      expect(seen, /you looked at the up face of the [^;]* \(a source block\) and right-clicked/, 'right-clicked while looking at the water surface')
      expect(seen, /gained: 1× minecraft:water_bucket/, 'the bucket is full')
      return call('use_item', { id: 'minecraft:water_bucket', on: pitFloor, side: 'up' })
    }),
    step(waiting('Pouring the water into the pit.')),
    step((seen) => {
      expect(seen, new RegExp(`the cell on that face, ${at({ ...pitFloor, y: pitFloor.y + 1 })}, where a block from the hand goes, was [^;]*\\[minecraft:air/0\\], now [^;]*\\[minecraft:(flowing_)?water/0\\]`), 'the water went into the pit')
      expect(seen, /gained: 1× minecraft:bucket/, 'the water bucket is an empty bucket again')
      return call('use_item', { id: 'IC2:itemCellEmpty', meta: 0, on: pool2 })
    }),
    step(waiting('Filling the empty cell with water.')),
    step((seen) => {
      expect(seen, /gained: 1× IC2:itemCellEmpty\/1/, 'it became a water cell')
      return call('fill_area', { ...logRow, item: 'minecraft:log', blockMeta: 4 })
    }),
    // ── 5. A row of logs lying sideways ──
    step(waiting('Laying a row of logs on their sides.')),
    step((seen) => {
      expect(seen, /Task \w+ \(fill\) finished\./, 'the log-laying task finished')
      expect(seen, /"placed":5/, 'all five cells placed')
      if (/skipped|cameOutDifferent/.test(seen.split('[Recent events')[0]!)) throw new Error(`Some were skipped or came out facing the wrong way: ${seen.slice(0, 900)}`)
      return { text: 'The four stairs all face south; the steel pipe casing needs a wrench of level 2 or higher and the wrench I carry is level 0; the bucket and the cell are both filled with water.' }
    }),
  )
  const scripted = llm.remaining

  let code = 0
  try {
    const work = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'mock (work line script)', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-place', model: 'scripted-work' })
    await brain.call('POST', '/models/use', { providerId: work.provider.id, modelId: work.provider.models[0].id, line: 'work' })
    const talk = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'talk line (relays only)', baseUrl: talkLlm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-talk', model: 'talk-relay' })
    await brain.call('POST', '/models/use', { providerId: talk.provider.id, modelId: talk.provider.models[0].id, line: 'talk' })
    await until('the brain connected to the test server', async () => (await brain.call('GET', '/overview')).bridge.state === 'connected', 10_000)
    await brain.call('POST', '/bot/spawn', {})
    await until(`${BOT} is online`, async () => (await game.botStatus(BOT)).online === true, 15_000)
    await game.taskCancel(BOT)
    await game.screenClose(BOT).catch(() => undefined)

    // ── The scene: one rcon connection, one command after another ──
    const rcon = await openRcon()
    const set = (x: number, y: number, z: number, block: string, meta = 0) => rcon.send(`setblock ${x} ${y} ${z} ${block} ${meta} replace`)
    try {
      for (let y = cy - 1; y <= cy + 5; y++) for (let x = cx - 6; x <= cx + 6; x++) for (let z = cz - 6; z <= cz + 6; z++) await set(x, y, z, y === cy - 1 ? 'minecraft:stone' : 'minecraft:air')
      for (const wx of [cx + 2, cx + 4]) for (let z = cz - 4; z <= cz + 3; z++) for (let y = cy; y <= cy + 4; y++) await set(wx, y, z, 'minecraft:stone')
      for (let z = cz + 1; z <= cz + 3; z++) await set(cx + 3, cy + 3, z, 'minecraft:stone')
      for (const w of [pool, pool2]) await set(w.x, w.y, w.z, 'minecraft:water')
      await set(pitFloor.x, pitFloor.y, pitFloor.z, 'minecraft:stone')
      await set(pitFloor.x, pitFloor.y + 1, pitFloor.z, 'minecraft:air')
      await set(logRow.x1 - 1, logRow.y1, logRow.z1, 'minecraft:stone')
      const placed = await set(casing.x, casing.y, casing.z, CASING, 13)
      if (!/placed/i.test(placed)) throw new Error(`placing the steel pipe casing: ${placed}`)
      say(await rcon.send(`tp ${BOT} ${cx} ${cy} ${cz}`))
      await rcon.send(`clear ${BOT}`)
      for (const give of [`${STAIRS} 8 0`, 'minecraft:ladder 2 0', 'minecraft:iron_pickaxe 1 0', 'gregtech:gt.metatool.01 1 16', 'minecraft:bucket 1 0', 'IC2:itemCellEmpty 1 0', 'minecraft:log 5 0']) say(await rcon.send(`give ${BOT} ${give}`))
    } finally {
      rcon.close()
    }
    await sleep(1000)

    say('Telling it on the panel: place four stairs rising south in the stairwell up to the first floor, then see whether that steel pipe casing can be taken down')
    await brain.call('POST', '/command', { text: 'In the stairwell to the east, place four spruce stairs rising south up to the first floor; then try placing a stair and a ladder; then see whether that steel pipe casing can be taken down; then fill the bucket and the empty cell with water; last, lay a row of logs on their sides, running east to west, on the north side.' })
    await until('script used up, brain idle', async () => {
      if (problems.length > 0) return true
      if (llm.remaining !== 0) return false
      const o = await brain.call('GET', '/overview')
      return o.agent.busy === false && o.agent.pending === 0 && o.talk.busy === false && o.talk.pending === 0
    }, 300_000, 500)
    await sleep(1000)
    if (problems.length > 0) throw new Error(problems.join(' ‖ '))

    // ── A look at the world ──
    const metas: string[] = []
    for (const p of steps) {
      const b = await game.worldBlock(p)
      metas.push(`${b.id}/${b.meta}`)
    }
    say(`The four stairs: ${metas.join(', ')}`)
    if (metas.some((m) => m !== `${STAIRS}/2`)) throw new Error('The stairs do not all rise south (/2)')
    // The stairwell has nothing but the four stairs: no scaffolding blocks
    for (let z = cz - 4; z <= cz; z++) {
      for (let y = cy; y <= cy + 3; y++) {
        const b = await game.worldBlock({ x: cx + 3, y, z })
        const stair = steps.some((p) => p.y === y && p.z === z)
        if (!stair && b.air !== true) throw new Error(`An extra block in the stairwell: (${cx + 3},${y},${z}) ${b.id}`)
      }
    }
    const status = await game.botStatus(BOT)
    say(`${BOT} is now at ${JSON.stringify(status.block)}`)
    const pit = await game.worldBlock({ ...pitFloor, y: pitFloor.y + 1 })
    say(`In the pit: ${pit.id}/${pit.meta}`)
    if (pit.id !== 'minecraft:water' && pit.id !== 'minecraft:flowing_water') throw new Error('There is no water in the pit')
    const logs: string[] = []
    for (let x = logRow.x1; x <= logRow.x2; x++) {
      const b = await game.worldBlock({ x, y: logRow.y1, z: logRow.z1 })
      logs.push(`${b.id}/${b.meta}`)
    }
    say(`The row of logs: ${logs.join(', ')}`)
    if (logs.some((l) => l !== 'minecraft:log/4')) throw new Error('The logs do not all lie east to west (/4)')
    const casingNow = await game.worldBlock(casing)
    if (casingNow.id !== CASING) throw new Error('The steel pipe casing is gone')
    say(`✔ All done: the work line called the model ${calls} times (${scripted} scripted steps)`)
  } catch (e) {
    code = 1
    say(`✖ ${e instanceof Error ? e.message : String(e)}`)
    const log = await brain.call('GET', '/log').catch(() => ({ entries: [] }))
    for (const entry of (log.entries as { kind: string; who?: string; text: string }[]).slice(-16)) say(`  | ${entry.kind} ${entry.who ?? ''} ${entry.text.slice(0, 240)}`)
  } finally {
    brain.child.kill('SIGTERM')
    await brain.exited
    await llm.stop()
    await talkLlm.stop()
    observer.stop()
  }
  return code
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error('The live script itself failed:', e)
    process.exit(3)
  },
)
