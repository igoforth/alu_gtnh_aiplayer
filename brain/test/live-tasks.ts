// Checks three things about the body from the feedback book against the test server, through the brain's tools
// (process_items, withdraw_items, fill_area, open_screen, click_slot),
// just as the model uses them:
//   1. A compressor with item auto output on, output side facing down, an input bus below: 54 steel ingots go in, the
//      task is "done", and the result says that it ran 6 rounds and made 6 steel blocks,
//      that none was taken back, that the 6 are in the bus below, and that auto output faces down; they are fetched
//      from the bus by that result.
//   2. First 10 Steel Pipe Casings (13 of gregtech:gt.blockcasings2) are carried, then 8 Solid Steel Machine Casings
//      (0), and fill_area fills 18 cells without a meta:
//      only the 8 of 0 are placed, it stops with no_material (missing :0), and the result says which item was used;
//      that row in the world has only meta 0.
//   3. Part builder: as in the feedback book, the binding pattern goes into slot 2 and planks into slot 3, and the
//      output slot is empty; now the GUI says that slots 0 and 1 are SlotPattern
//      and accept only patterns (and are no longer called output slots), and its last line says how the slots are
//      laid out row by row. Placed again by that line: the pattern into 0, planks into 2, a wooden binding comes out
//      and is taken.
// The mock model service answers the work line by script: each step looks at the previous result before deciding
// (slot numbers are read from the result), and the talk line only relays. The brain is a really started process
// (src/main.ts)
// connected to this checkout's test server (live-brain.ts).
//
//   node test/live-tasks.ts --at x,y,z [--transcript /tmp/tasks-model.txt]
//
// --at is where the scene is set up (the block the bot stands in, with solid ground below): the script first clears
// the 11×3×7 box around it and covers the layer below its feet with stone,
// then uses rcon to set up the compressor with the input bus below it (x+2), the part builder (x-2) and the row to
// fill (z+3, x-4..x+4, two high), teleports the bot to --at,
// clears its inventory and gives it what it needs. Don't put it inside the spawn protection (where players who aren't
// op can't click blocks).
// Not part of npm test; no real model API is used.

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
const PANEL_PORT = Number(process.env.LIVE_PANEL_PORT ?? 28772)
const LLM_PORT = Number(process.env.LIVE_LLM_PORT ?? 25612)
const ARGS = process.argv.slice(2)
const arg = (name: string) => (ARGS.includes(name) ? ARGS[ARGS.indexOf(name) + 1] : undefined)
const TRANSCRIPT = arg('--transcript')
const AT = (arg('--at') ?? process.env.LIVE_AT ?? '').split(',').map(Number)

const INGOT = { id: 'gregtech:gt.metaitem.01', meta: 11305 }
const BLOCK = { id: 'gregtech:gt.blockmetal6', meta: 13 }
const CASING = 'gregtech:gt.blockcasings2'
const PATTERN = 'TConstruct:woodPattern'

async function main(): Promise<number> {
  if (AT.length !== 3 || AT.some((n) => !Number.isInteger(n))) throw new Error('Give --at x,y,z: where to set the scene (the block the bot stands on)')
  const [cx, cy, cz] = AT as [number, number, number]
  const compressor = { x: cx + 2, y: cy + 1, z: cz }
  const bus = { x: cx + 2, y: cy, z: cz }
  const partBuilder = { x: cx - 2, y: cy, z: cz }
  const row = { x1: cx - 4, y1: cy, z1: cz + 3, x2: cx + 4, y2: cy + 1, z2: cz + 3 }

  const observer = new BridgeClient({
    address: () => ({ host: '127.0.0.1', port: TESTSERVER_BRIDGE_PORT }),
    token: () => fs.readFileSync(TOKEN_FILE, 'utf8').trim(),
    clientName: 'live-tasks-driver',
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
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiplayer-live-tasks-'))
  fs.chmodSync(dataDir, 0o700)
  const brain = await startBrain(dataDir, undefined, PANEL_PORT)
  say(`The brain has started, panel ${brain.origin}, data directory ${dataDir}`)

  const problems: string[] = []
  let calls = 0
  if (TRANSCRIPT) fs.writeFileSync(TRANSCRIPT, `Three things of the body, live run ${new Date().toLocaleString('en-GB')}\n`)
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
    if (!m) throw new Error(`${what}: the result has no ${re}; what it saw was ${text.slice(0, 900)}`)
    return m
  }
  const call = (name: string, input: unknown): MockReply => ({ toolCalls: [{ name, input }] })
  const waiting = (note: string): MockReply => ({ text: note })
  /** Its own inventory in the GUI: which slot something is in. */
  const mySlot = (seen: string, id: string, what: string): number => Number(expect(seen.split('Your own inventory')[1] ?? '', new RegExp(`- slot (\\d+): \\d+× [^\\n]*\\[${id.replace(/[.:/]/g, (c) => `\\${c}`)}`), what)[1])
  const its = (seen: string): string => seen.split('Your own inventory')[0]!

  llm.enqueue(
    // ── 1. The compressor ──
    step(call('process_items', { machine: compressor, inputs: [{ ...INGOT, count: 54 }] })),
    step(waiting('The compressor is running.')),
    step((seen) => {
      expect(seen, /Task \w+ \(process\) finished\./, 'processing counts as finished (not failed)')
      expect(seen, /it finished 6 round\(s\) of a recipe, making 6× gregtech:gt\.blockmetal6\/13/, 'ran 6 rounds and made 6 steel blocks')
      expect(seen, /took out: nothing/, 'took none out')
      expect(seen, new RegExp(`is now in: 6× gregtech:gt\\.blockmetal6/13 [^;]*at \\(${bus.x},${bus.y},${bus.z}\\), against the down face of the machine`), 'the 6 steel blocks are in the input bus below')
      expect(seen, /AUTO-OUTPUT of items on: what it makes leaves by its down face/, 'auto-output faces down')
      return call('withdraw_items', { container: bus, items: [{ ...BLOCK, count: 6 }] })
    }),
    step(waiting('Going to take them from the bus.')),
    step((seen) => {
      expect(seen, /Task \w+ \(withdraw\) finished\. Result: \{"moved":6\}/, 'took 6 out of the bus')
      return call('fill_area', { ...row, item: CASING })
    }),
    // ── 2. Filling a row of casings without a meta ──
    step(waiting('Building the row.')),
    step((seen) => {
      expect(seen, /Task \w+ \(fill\) failed: no_material — out of gregtech:gt\.blockcasings2:0; 10 more needed/, 'accepts only meta 0 and stops when it runs out')
      expect(seen, /placed from: 8× gregtech:gt\.blockcasings2 "[^"]+"\n/, 'the result says 8 of meta 0 were placed')
      return call('open_screen', { at: partBuilder })
    }),
    // ── 3. The part builder: first as in the feedback book ──
    step((seen) => {
      expect(seen, /Screen "PartCrafterContainer" is open/, 'the part builder is open')
      expect(seen, /- slots 0–1 \[SlotPattern\] \(takes only some things; of what you carry: [^)]*\[TConstruct:woodPattern\/9\]\): empty \(2\)/, 'slots 0 and 1 take only patterns, and the carried pattern is named')
      return call('click_slot', { slot: mySlot(seen, PATTERN, 'which slot has the carried pattern') })
    }),
    step(call('click_slot', { slot: 2 })),
    step((seen) => call('click_slot', { slot: mySlot(seen, 'minecraft:planks', 'which slot has the carried planks') })),
    step(call('click_slot', { slot: 3 })),
    step((seen) => {
      const mine = its(seen)
      expect(mine, /- slots 0–1 \[SlotPattern\] \(takes only some things; of what you carry: none; it takes e\.g\. [^)]*\): empty \(2\)/, 'slots 0 and 1 still take only patterns when no pattern is carried')
      expect(mine, /- slot 2: 1× [^\n]*\[TConstruct:woodPattern\/9\]/, 'the pattern is in slot 2')
      expect(mine, /- slot 4 \[SlotOnlyTake\] \(OUTPUT: products appear here, nothing can be put in\): empty/, 'the output slots are empty')
      expect(mine, /Where the screen draws them [^\n]*: y 27: 0 \(x 40\), 2 \(x 58\), 4–5 \(x 102–120\); y 45: 1 \(x 40\), 3 \(x 58\), 6–7 \(x 102–120\)/, 'how the rows of slots are laid out')
      return call('click_slot', { slot: 2, shift: true })
    }),
    step(call('click_slot', { slot: 3, shift: true })),
    // ── Placed again by that line: the pattern into 0, planks into 2 ──
    step((seen) => call('click_slot', { slot: mySlot(seen, PATTERN, 'the pattern is carried again') })),
    step(call('click_slot', { slot: 0 })),
    step((seen) => call('click_slot', { slot: mySlot(seen, 'minecraft:planks', 'the planks are carried again') })),
    step(call('click_slot', { slot: 2 })),
    step((seen) => {
      expect(its(seen), /- slot 4 \[SlotOnlyTake\] \(OUTPUT: products appear here, nothing can be put in\): 1× [^\n]*\[TConstruct:binding\]/, 'the output slot shows a wooden binding')
      return call('click_slot', { slot: 4, shift: true })
    }),
    step((seen) => {
      mySlot(seen, 'TConstruct:binding', 'the wooden binding is carried')
      return call('click_slot', { slot: 0, shift: true })
    }),
    step(call('click_slot', { slot: 2, shift: true })),
    step(call('close_screen', {})),
    step({ text: 'Made 6 steel blocks (the compressor pushed them into the bus below and I took them out); only 8 solid steel machine casings went into the row, 10 are missing; the part builder made a wooden binding.' }),
  )
  const scripted = llm.remaining

  let code = 0
  try {
    const work = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'mock (work line script)', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-tasks', model: 'scripted-work' })
    await brain.call('POST', '/models/use', { providerId: work.provider.id, modelId: work.provider.models[0].id, line: 'work' })
    const talk = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'talk line (relays only)', baseUrl: talkLlm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-talk', model: 'talk-relay' })
    await brain.call('POST', '/models/use', { providerId: talk.provider.id, modelId: talk.provider.models[0].id, line: 'talk' })
    await until('the brain connected to the test server', async () => (await brain.call('GET', '/overview')).bridge.state === 'connected', 10_000)
    await brain.call('POST', '/bot/spawn', {})
    await until(`${BOT} is online`, async () => (await game.botStatus(BOT)).online === true, 15_000)
    await game.taskCancel(BOT)
    await game.screenClose(BOT).catch(() => undefined)

    // ── The scene: one rcon connection, one command after another (with several open at once the server drops some)
    // ──
    const rcon = await openRcon()
    const set = (x: number, y: number, z: number, block: string, meta = 0, nbt = '') => rcon.send(`setblock ${x} ${y} ${z} ${block} ${meta} replace${nbt ? ` ${nbt}` : ''}`)
    try {
      // Clear to air before placing: a setblock with the very same block "can't be placed", and the old block would
      // stay with what it stores (a machine's power, a bus's contents)
      for (let x = cx - 5; x <= cx + 5; x++) for (let z = cz - 2; z <= cz + 4; z++) for (let y = cy - 1; y <= cy + 2; y++) await set(x, y, z, y === cy - 1 ? 'minecraft:stone' : 'minecraft:air')
      for (const [p, block, meta, nbt] of [
        [bus, 'gregtech:gt.blockmachines', 0, '{mID:71s,mFacing:1s}'],
        [compressor, 'gregtech:gt.blockmachines', 0, '{mID:241s,mFacing:0s,mMainFacing:2,mItemTransfer:1b,mStoredEnergy:2048L}'],
        [partBuilder, 'TConstruct:ToolStationBlock', 1, ''],
      ] as const) {
        const placed = await set(p.x, p.y, p.z, block, meta, nbt)
        if (!/placed/i.test(placed) || /couldn't/i.test(placed)) throw new Error(`placing ${block} at (${p.x},${p.y},${p.z}): ${placed}`)
      }
      say(await rcon.send(`tp ${BOT} ${cx} ${cy} ${cz}`))
      await rcon.send(`clear ${BOT}`)
      for (const give of [`${INGOT.id} 54 ${INGOT.meta}`, `${CASING} 10 13`, `${CASING} 8 0`, `${PATTERN} 1 9`, 'minecraft:planks 8 0']) say(await rcon.send(`give ${BOT} ${give}`))
    } finally {
      rcon.close()
    }
    await sleep(1000)

    say('Telling it on the panel: press the steel ingots into steel blocks in the compressor, build the row of machine casings, then make a wooden binding in the part builder')
    await brain.call('POST', '/command', { text: 'Press the 54 steel ingots into steel blocks in the compressor next to you; then build the row of machine casings; then make a wooden binding in the part builder.' })
    await until('script used up, brain idle', async () => {
      if (problems.length > 0) return true
      if (llm.remaining !== 0) return false
      const o = await brain.call('GET', '/overview')
      return o.agent.busy === false && o.agent.pending === 0 && o.talk.busy === false && o.talk.pending === 0
    }, 300_000, 500)
    await sleep(1000)
    if (problems.length > 0) throw new Error(problems.join(' ‖ '))

    // ── A look at the world ──
    const filled = await game.worldBlocks({ x1: row.x1, y1: row.y1, z1: row.z1, x2: row.x2, y2: row.y2, z2: row.z2 })
    const kinds = (filled.palette ?? []).map((p) => `${p.id}/${p.meta}`)
    say(`Blocks in the row: ${JSON.stringify(kinds)}, runs ${JSON.stringify(filled.runs)}`)
    if (kinds.some((k) => k === `${CASING}/13`)) throw new Error('Steel pipe casings (meta 13) went into the row')
    const inv = (await game.botStatus(BOT)).inventory ?? []
    const count = (id: string, meta?: number) => inv.filter((i) => i.id === id && (meta === undefined || i.meta === meta)).reduce((n, i) => n + i.count, 0)
    say(`${BOT} carries: ${count(BLOCK.id, BLOCK.meta)} steel blocks, ${count(CASING, 13)} steel pipe casings, ${count(CASING, 0)} solid steel machine casings, ${count('TConstruct:binding')} wooden bindings, ${count(PATTERN, 9)} patterns`)
    if (count(BLOCK.id, BLOCK.meta) !== 6 || count(CASING, 13) !== 10 || count('TConstruct:binding') !== 1) throw new Error('What it carries is not as expected')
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
