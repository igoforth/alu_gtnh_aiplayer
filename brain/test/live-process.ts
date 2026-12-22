// Replays feedback entry f5 against the test server, through the brain's process_items (just as the model uses it):
//   The Advanced Assembler II on production (mID 213) still had programmed circuit 1, item auto output on, and its
//   output side facing west onto a chest. Alu used recipe #109339
//   (1 iron rod + 2 iron rings → 1 iron minecart wheels, no circuit) for 2 wheels: the machine took the iron rods by
//   "iron rod + circuit 1 → iron bars", made 2 iron bars and pushed them into the chest to the west,
//   the 4 iron rings were taken back, and the task reported "done".
//   1. The same setup, 2 rounds by the recipe: the recipe needs no circuit, so the brain clears it to 0 before
//      putting the materials in, 2 wheels are made (pushed into the chest to the west), the task is "done",
//      and afterwards the circuit is changed back to 1.
//   2. Once more, but with circuit: 1 (the model set the circuit wrongly): the machine makes iron bars instead of
//      wheels: the task "failed", it says what was made and where it went,
//      and the materials not yet used were taken back, so only the iron rod of the round that had started is lost.
//   3. Feedback entry f20: leaving after loading (leave) in a routine, looking at the machine every second with
//      setTimeout and fetching the wheels from the chest once it isn't busy. On leaving the circuit was cleared to 0;
//      when the batch is done the body changes it back to 1 and tells her (feedback entry f3: return other people's
//      machines the way they were).
// The mock model service answers the work line by script, and the talk line only relays. The brain is a really
// started process (src/main.ts) connected to this checkout's test server (live-brain.ts).
//
//   node test/live-process.ts --at x,y,z [--transcript /tmp/process-model.txt]
//
// --at is the block the bot stands in (with solid ground below; the script lays stone): the machine is 3 blocks north
// of it (z-3) and the chest west of the machine. Not part of npm test; no real model API is used.
// Ports: LIVE_PANEL_PORT (28772 by default), LIVE_LLM_PORT and the one after it (25612/25613 by default).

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

const GT = 'gregtech:gt.metaitem.01'
const ROD = { id: GT, meta: 23032 }
const RING = { id: GT, meta: 28032 }
const WHEEL = { id: GT, meta: 32100 }
const FENCE = { id: 'gregtech:gt.blockfencemetal', meta: 0 }
/** Recipe #109339: 1 iron rod + 2 iron rings → 1 iron minecart wheels (assembler, no circuit). */
const WHEEL_RECIPE = 109339

async function main(): Promise<number> {
  if (AT.length !== 3 || AT.some((n) => !Number.isInteger(n))) throw new Error('Give --at x,y,z: the block the bot stands on')
  const [cx, cy, cz] = AT as [number, number, number]
  const machine = { x: cx, y: cy, z: cz - 3 }
  const chest = { x: cx - 1, y: cy, z: cz - 3 }

  const observer = new BridgeClient({
    address: () => ({ host: '127.0.0.1', port: TESTSERVER_BRIDGE_PORT }),
    token: () => fs.readFileSync(TOKEN_FILE, 'utf8').trim(),
    clientName: 'live-process-driver',
    reconnectMinMs: 500,
    reconnectMaxMs: 3000,
  })
  observer.start()
  const game = new BridgeApi(observer)
  await until(`connected to the test server's bridge (127.0.0.1:${TESTSERVER_BRIDGE_PORT})`, () => observer.isConnected(), 8000)

  const llm = new MockLlm()
  llm.fallback = (req) => (Array.isArray(req.body?.tools) && req.body.tools.length > 0 ? { text: '' } : { text: '(summary written by the live script)' })
  await llm.start(LLM_PORT)
  const talkLlm = new MockLlm()
  talkLlm.fallback = talkRelay()
  await talkLlm.start(LLM_PORT + 1)
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiplayer-live-process-'))
  fs.chmodSync(dataDir, 0o700)
  const brain = await startBrain(dataDir, undefined, PANEL_PORT)
  say(`The brain has started, panel ${brain.origin}, data directory ${dataDir}`)

  const problems: string[] = []
  const seenTexts: string[] = []
  let calls = 0
  if (TRANSCRIPT) fs.writeFileSync(TRANSCRIPT, `f5 assembling machine, live run ${new Date().toLocaleString('en-GB')}\n`)
  const step = (s: Step) => (req: RecordedLlmRequest): MockReply => {
    const seen = lastTurnText(req)
    seenTexts.push(seen)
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
  const expect = (text: string, re: RegExp, what: string): void => {
    if (!re.test(text)) throw new Error(`${what}: the result has no ${re}; what it saw was ${text.slice(0, 1500)}`)
  }
  const call = (name: string, input: unknown): MockReply => ({ toolCalls: [{ name, input }] })

  // The world is looked at after each part: in between the driving script sets the scene up again (rcon), so the work
  // line pauses between two parts
  let phase = 1
  llm.enqueue(
    step(call('process_items', { machine, recipe: WHEEL_RECIPE, rounds: 2 })),
    step({ text: 'The assembling machine is making the wheels.' }),
    step((seen) => {
      expect(seen, /Task \w+ \(process\) finished\./, 'working by the recipe: finished')
      expect(seen, /it finished 2 round\(s\) of a recipe, making 2× gregtech:gt\.metaitem\.01\/32100/, 'did 2 rounds and made 2 wheels')
      expect(seen, new RegExp(`nearby containers gained matching items: 2× gregtech:gt\\.metaitem\\.01/32100 [^;]*at \\(${chest.x},${chest.y},${chest.z}\\), against the west face`), 'the wheels are in the chest to the west')
      return { text: 'The wheels are done, in the chest to the west.' }
    }),
  )
  const firstPart = llm.remaining

  let code = 0
  try {
    const work = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'mock (work line script)', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-process', model: 'scripted-work' })
    await brain.call('POST', '/models/use', { providerId: work.provider.id, modelId: work.provider.models[0].id, line: 'work' })
    const talk = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'talk line (relays only)', baseUrl: talkLlm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-talk', model: 'talk-relay' })
    await brain.call('POST', '/models/use', { providerId: talk.provider.id, modelId: talk.provider.models[0].id, line: 'talk' })
    await until('the brain connected to the test server', async () => (await brain.call('GET', '/overview')).bridge.state === 'connected', 10_000)
    await brain.call('POST', '/bot/spawn', {}).catch(() => undefined)
    await until(`${BOT} is online`, async () => (await game.botStatus(BOT)).online === true, 15_000)

    /**
     * Sets up the scene: the same machine as on production (circuit 1, item auto output facing west), an empty chest
     * to the west, the bot carrying 5 iron rods and 4 iron rings.
     */
    const stage = async (): Promise<void> => {
      await game.taskCancel(BOT)
      await game.screenClose(BOT).catch(() => undefined)
      const rcon = await openRcon()
      const set = (x: number, y: number, z: number, block: string, meta = 0, nbt = '') => rcon.send(`setblock ${x} ${y} ${z} ${block} ${meta} replace${nbt ? ` ${nbt}` : ''}`)
      try {
        for (let x = cx - 3; x <= cx + 3; x++) for (let z = cz - 5; z <= cz + 2; z++) for (let y = cy - 1; y <= cy + 2; y++) await set(x, y, z, y === cy - 1 ? 'minecraft:stone' : 'minecraft:air')
        // The settings of that machine in production's save (only read): mID 213, output side 4 (west), front 3, item
        // auto output on, 21852 mB of molten polyethylene in the tank
        const nbt = '{mID:213s,mFacing:4s,mMainFacing:3,mItemTransfer:1b,mStoredEnergy:32768L,mFluid:{FluidName:"molten.plastic",Amount:21852}}'
        for (const [p, block, meta, data] of [
          [chest, 'minecraft:chest', 0, ''],
          [machine, 'gregtech:gt.blockmachines', 0, nbt],
        ] as const) {
          const placed = await set(p.x, p.y, p.z, block, meta, data)
          if (!/placed/i.test(placed) || /couldn't/i.test(placed)) throw new Error(`placing ${block} at (${p.x},${p.y},${p.z}): ${placed}`)
        }
        say(await rcon.send(`tp ${BOT} ${cx} ${cy} ${cz}`))
        await rcon.send(`clear ${BOT}`)
        for (const give of [`${GT} 5 ${ROD.meta}`, `${GT} 4 ${RING.meta}`]) say(await rcon.send(`give ${BOT} ${give}`))
      } finally {
        rcon.close()
      }
      await sleep(1000)
      // Circuit 1: open the machine's GUI as a player does and set the circuit control to 1 (item ids differ between
      // worlds and can't be written into NBT)
      const screen = await game.screenOpen(BOT, { x: machine.x, y: machine.y, z: machine.z })
      const control = (screen.controls ?? []).find((c) => c.kind === 'circuit')
      if (!control) throw new Error('The machine screen has no circuit control')
      await game.screenSet(BOT, { key: control.key, value: 1 })
      await game.screenClose(BOT)
      const m = (await game.worldMachines({ x: machine.x, y: machine.y, z: machine.z }, { radius: 0 })).machines?.[0]
      say(`Machine: circuit ${m?.circuit}, auto-output ${JSON.stringify(m?.autoOutput)}`)
      if (m?.circuit !== 1) throw new Error('The circuit was not set to 1')
    }
    /** What is carried, in the chest and on the machine now. */
    const look = async (): Promise<{ carried: (k: { id: string; meta: number }) => number; inChest: (k: { id: string; meta: number }) => number; circuit: number | undefined }> => {
      const inv = (await game.botStatus(BOT)).inventory ?? []
      const box = (await game.worldContainers({ x: chest.x, y: chest.y, z: chest.z }, { radius: 0 })).containers?.find((c) => c.x === chest.x && c.y === chest.y && c.z === chest.z)
      const m = (await game.worldMachines({ x: machine.x, y: machine.y, z: machine.z }, { radius: 0 })).machines?.[0]
      const sum = (list: { id: string; meta?: number; count: number }[], k: { id: string; meta: number }) => list.filter((i) => i.id === k.id && (i.meta ?? 0) === k.meta).reduce((n, i) => n + i.count, 0)
      return { carried: (k) => sum(inv, k), inChest: (k) => sum(box?.items ?? [], k), circuit: m?.circuit }
    }
    const idle = async (scriptLeft: number, what: string): Promise<void> => {
      await until(what, async () => {
        if (problems.length > 0) return true
        if (llm.remaining > scriptLeft) return false
        const o = await brain.call('GET', '/overview')
        return o.agent.busy === false && o.agent.pending === 0 && o.talk.busy === false && o.talk.pending === 0
      }, 180_000, 500)
      await sleep(1000)
      if (problems.length > 0) throw new Error(problems.join(' ‖ '))
    }

    // ── 1. By the recipe ──
    await stage()
    say('Telling it on the panel: make 2 iron minecart wheels in the assembling machine by recipe #109339')
    await brain.call('POST', '/command', { text: `Use the assembling machine at (${machine.x},${machine.y},${machine.z}) to make 2 iron minecart wheels by recipe #${WHEEL_RECIPE}.` })
    await idle(firstPart - 3, 'first part of the script used up, brain idle')
    let w = await look()
    say(`After part 1: carrying ${w.carried(ROD)} iron rods, ${w.carried(RING)} iron rings; in the chest ${w.inChest(WHEEL)} wheels, ${w.inChest(FENCE)} iron fences; machine circuit ${w.circuit}`)
    if (w.carried(ROD) !== 3 || w.carried(RING) !== 0 || w.inChest(WHEEL) !== 2 || w.inChest(FENCE) !== 0 || w.circuit !== 1) throw new Error('Part 1: the world is not as expected (should be 3 iron rods, 0 iron rings, 2 wheels, 0 iron fences, circuit back to 1)')

    // ── 2. The model sets the circuit to 1 itself: the machine makes iron bars ──
    phase = 2
    await stage()
    llm.enqueue(
      step(call('process_items', { machine, recipe: WHEEL_RECIPE, rounds: 2, circuit: 1 })),
      step({ text: 'The assembling machine is making the wheels.' }),
      step((seen) => {
        expect(seen, /Task \w+ \(process\) failed: invalid — the machine ran another recipe than the one these inputs were for: it made \(or was making\) 1x Iron Fence \[gregtech:gt\.blockfencemetal:0\], none of 2x Iron Minecart Wheels \[gregtech:gt\.metaitem\.01:32100\]/, 'it did not make wheels: failed, saying what it made and what was wanted')
        expect(seen, /it ran with programmed circuit 1 as this task set it \(set back to 1 now\)/, 'says which circuit it ran with')
        expect(seen, /inputs actually returned: 4× gregtech:gt\.metaitem\.01\/28032 [^,;]*, 1× gregtech:gt\.metaitem\.01\/23032/, 'the 4 iron rings and 1 iron rod that went into no recipe were taken back')
        expect(seen, new RegExp(`nearby containers gained matching items: 1× gregtech:gt\\.blockfencemetal [^;]*at \\(${chest.x},${chest.y},${chest.z}\\)`), 'the iron fence is in the chest to the west')
        return { text: 'The assembling machine made an iron fence, not wheels; the leftover materials were taken back.' }
      }),
    )
    await brain.call('POST', '/command', { text: 'Make 2 more wheels in that assembling machine, this time with the circuit set to 1.' })
    await idle(0, 'second part of the script used up, brain idle')
    w = await look()
    say(`After part 2: carrying ${w.carried(ROD)} iron rods, ${w.carried(RING)} iron rings; in the chest ${w.inChest(WHEEL)} wheels, ${w.inChest(FENCE)} iron fences; machine circuit ${w.circuit}`)
    if (w.carried(ROD) !== 4 || w.carried(RING) !== 4 || w.inChest(FENCE) !== 1 || w.circuit !== 1) throw new Error('Part 2: the world is not as expected (should be 4 iron rods, 4 iron rings, 1 iron fence, circuit 1)')

    // ── 3. Leaving after loading in a routine and fetching once it is done (feedback entry f20: routines had no way
    // to wait before, and setTimeout was a ReferenceError) ──
    phase = 3
    await stage()
    const routine = `
const machine = ${JSON.stringify(machine)}, chest = ${JSON.stringify(chest)}
const r = await tool("process_items", { machine, recipe: ${WHEEL_RECIPE}, rounds: 2, leave: true })
if (!r.ok) return "Did not start: " + r.text
let looks = 0, idle = false
for (let i = 0; i < 30 && !idle; i++) {
  await new Promise((resolve) => setTimeout(resolve, 1000))
  looks++
  const m = (await tool("find_machines", { at: machine, radius: 1 })).data.machines.find((x) => x.x === machine.x && x.y === machine.y && x.z === machine.z)
  idle = m !== undefined && !m.active
}
await wait(0.5)
const took = await tool("withdraw_items", { container: chest, items: [{ id: "${GT}", meta: ${WHEEL.meta}, count: 2 }] })
return looks + " looks; " + took.text`
    llm.enqueue(
      step(call('start_routine', { code: routine, name: 'wheels in the assembling machine, taken out once done' })),
      step({ text: 'The routine is running.' }),
      step((seen) => {
        expect(seen, /Routine r\d+ \("wheels in the assembling machine, taken out once done"\) finished: the program finished\. \d+ tool call\(s\), 2 task\(s\), \d+ wait\(s\) of its own \([\d.]+ s in all\)/, 'the routine finished, saying how many times it waited')
        expect(seen, /It returned: \d+ looks; t\w+ withdraw \[done\] result=\{"moved":2\}/, 'the 2 wheels were taken from the chest once done')
        // On leaving the circuit was cleared to 0; when this batch is done the body changes it back to 1 and tells
        // her (only background)
        expect(seen, new RegExp(`The drop-and-go batch for task t\\w+ is done: the programmed circuit at \\(${machine.x},${machine.y},${machine.z}\\) has been set back to the original 1 \\(this batch used 0 \\(none\\)\\)`), 'the circuit was set back')
        return { text: 'The wheels are taken out.' }
      }),
    )
    await brain.call('POST', '/command', { text: 'Make 2 wheels with a routine: drop the materials and go, wait until it is done, then take them out of the chest.' })
    await idle(0, 'third part of the script used up, brain idle')
    w = await look()
    say(`After part 3: carrying ${w.carried(ROD)} iron rods, ${w.carried(RING)} iron rings, ${w.carried(WHEEL)} wheels; in the chest ${w.inChest(WHEEL)} wheels; machine circuit ${w.circuit}`)
    if (w.carried(WHEEL) !== 2 || w.inChest(WHEEL) !== 0 || w.carried(ROD) !== 3 || w.circuit !== 1) throw new Error('Part 3: the world is not as expected (should be 2 wheels and 3 iron rods carried, no wheels in the chest, circuit back to 1)')
    say(`✔ All done: the work line called the model ${calls} times`)
  } catch (e) {
    code = 1
    say(`✖ (part ${phase}) ${e instanceof Error ? e.message : String(e)}`)
    const log = await brain.call('GET', '/log').catch(() => ({ entries: [] }))
    for (const entry of (log.entries as { kind: string; who?: string; text: string }[]).slice(-16)) say(`  | ${entry.kind} ${entry.who ?? ''} ${entry.text.slice(0, 400)}`)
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
