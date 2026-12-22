// Checks feedback entry f22 against the test server: fill the copter pack with diesel, put it on, switch it on, rise
// to about 10 blocks above the ground, hover for some seconds, fly forward a while, land, switch it off,
// through the brain's tools (open_screen, click_slot, use_control, press_key, hold_keys, get_status), just as the
// model uses them.
// The mock model service answers the work line by script: each step looks at the previous result before deciding
// (slot numbers, the current height and the height above ground are all read from results),
// and the talk line only relays. The brain is a really started process (src/main.ts) connected to this checkout's
// test server (live-brain.ts).
// All the while a bridge connection of its own records bot.status every 0.25 seconds: position, on the ground or not,
// height above ground, the last movement, state and fuel of what is on its back.
//
//   node test/live-wear.ts [--log /tmp/flight.log] [--transcript /tmp/flight-model.txt]
//
// Requirements: the test server is running and the bot Alu is online. Anything worn on the back is taken off first.
// rcon gives it a copter pack (with wearableData, like one made by GTNH's recipe)
// and 16 diesel cells. It flies in a direction where the ground within 40 blocks isn't more than 4 blocks higher. At
// the end the copter pack is still on its back (switched off).
// Not part of npm test; no real model API is used.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { BridgeApi } from '../src/bridge/api.ts'
import { BridgeClient } from '../src/bridge/client.ts'
import type { BotStatus } from '../src/bridge/protocol.ts'
import { TESTSERVER_BRIDGE_PORT, TOKEN_FILE, lastTurnText, rcon, say, sleep, stamp, startBrain, until } from './live-brain.ts'
import type { Step } from './live-brain.ts'
import { MockLlm, talkRelay } from './mock-llm.ts'
import type { MockReply, RecordedLlmRequest } from './mock-llm.ts'

const BOT = process.env.LIVE_BOT ?? 'Alu'
const COPTER = 'adventurebackpack:copterPack'
const DIESEL = 'gregtech:gt.metaitem.01/30708'
const ACTION = 'keys.adventureBackpack.toggleActions'
const OPEN = 'keys.adventureBackpack.openInventory'
/**
 * Several checkouts and services run on this machine at the same time: the panel and the two mock models each use a
 * fixed port (listening only on 127.0.0.1), which environment variables can change.
 */
const PANEL_PORT = Number(process.env.LIVE_PANEL_PORT ?? 28771)
const LLM_PORT = Number(process.env.LIVE_LLM_PORT ?? 25610)
const ARGS = process.argv.slice(2)
const arg = (name: string) => (ARGS.includes(name) ? ARGS[ARGS.indexOf(name) + 1] : undefined)
const LOG = arg('--log')
const TRANSCRIPT = arg('--transcript')

/**
 * The state in one line: time, position, on the ground or not, height above ground, last movement, status and tank of
 * what is on the back.
 */
function statusLine(s: BotStatus): string {
  const w = s.worn?.[0]
  const status = (w?.data as { wearableData?: { status?: number } } | undefined)?.wearableData?.status
  const tank = w?.tanks?.[0]
  const p = s.pos
  const m = s.motion
  const r = (v: number | undefined) => (typeof v === 'number' ? v.toFixed(2) : '?')
  return `pos=(${r(p?.x)}, ${r(p?.y)}, ${r(p?.z)}) onGround=${String(s.onGround)} aboveGround=${r(s.aboveGround)} moved=(${r(m?.x)}, ${r(m?.y)}, ${r(m?.z)}) worn=${w ? `${w.id} status=${String(status)} fuel=${String(tank?.amount ?? 0)}/${String(tank?.capacity ?? '?')}` : 'nothing'}`
}

async function main(): Promise<number> {
  const observer = new BridgeClient({
    address: () => ({ host: '127.0.0.1', port: TESTSERVER_BRIDGE_PORT }),
    token: () => fs.readFileSync(TOKEN_FILE, 'utf8').trim(),
    clientName: 'live-wear-driver',
    reconnectMinMs: 500,
    reconnectMaxMs: 3000,
  })
  observer.start()
  const game = new BridgeApi(observer)
  await until(`connected to the test server's bridge (127.0.0.1:${TESTSERVER_BRIDGE_PORT})`, () => observer.isConnected(), 8000)
  let status = await game.botStatus(BOT)
  if (!status.online) throw new Error(`${BOT} is not online`)
  await game.taskCancel(BOT)

  // ── The fixture: nothing on the back, carrying a copter pack and 16 diesel cells ──
  if ((status.worn ?? []).length > 0) {
    say(`${BOT} wears ${status.worn![0]!.id} on its back; taking it off first`)
    await game.screenClose(BOT)
    await game.botKey(BOT, OPEN)
    await game.screenPress(BOT, { key: 'unequip' })
    await sleep(600)
  }
  await rcon(`clear ${BOT} ${COPTER}`)
  await rcon(`clear ${BOT} gregtech:gt.metaitem.01 30708`)
  await rcon(`clear ${BOT} IC2:itemCellEmpty`)
  say((await rcon(`give ${BOT} ${COPTER} 1 0 {wearableData:{fuelTank:{Empty:""}}}`)).out)
  say((await rcon(`give ${BOT} gregtech:gt.metaitem.01 16 30708`)).out)
  status = await game.botStatus(BOT)

  // ── Where to fly: one of four directions in which the ground within 40 blocks isn't more than 4 blocks above its
  // feet ──
  const b = status.block!
  const directions = [
    { name: 'west', dx: -1, dz: 0 },
    { name: 'east', dx: 1, dz: 0 },
    { name: 'north', dx: 0, dz: -1 },
    { name: 'south', dx: 0, dz: 1 },
  ]
  // A strip 40 blocks long and 3 wide per direction (the body looks at no more than 64×64 columns at a time)
  const ways = []
  for (const d of directions) {
    const far = { x: b.x + d.dx * 40 + d.dz, z: b.z + d.dz * 40 + d.dx }
    const scan = await game.worldScan({ x1: b.x + d.dx - d.dz, z1: b.z + d.dz - d.dx, x2: far.x, z2: far.z })
    ways.push({ ...d, highest: Math.max(...scan.heights.flat()) })
  }
  const way = ways.sort((p, q) => p.highest - q.highest)[0]!
  if (way.highest > b.y + 4) throw new Error(`In all four directions there is ground 4 or more blocks higher than ${BOT} within 40 blocks (the lowest is to the ${way.name}, ${way.highest})`)
  const target = { x: b.x + way.dx * 30, z: b.z + way.dz * 30 }
  say(`${BOT} is at (${b.x},${b.y},${b.z}); flying ${way.name}, target (${target.x}, ${target.z}), highest ground on the way ${way.highest}`)

  // ── Mock model and brain ──
  const llm = new MockLlm()
  llm.fallback = (req) => (Array.isArray(req.body?.tools) && req.body.tools.length > 0 ? { text: '' } : { text: '(summary written by the live script)' })
  await llm.start(LLM_PORT)
  const talkLlm = new MockLlm()
  talkLlm.fallback = talkRelay()
  await talkLlm.start(LLM_PORT + 1)
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aiplayer-live-wear-'))
  fs.chmodSync(dataDir, 0o700)
  const brain = await startBrain(dataDir, undefined, PANEL_PORT)
  say(`The brain has started, panel ${brain.origin}, data directory ${dataDir}`)

  const problems: string[] = []
  let calls = 0
  if (TRANSCRIPT) fs.writeFileSync(TRANSCRIPT, `Copter pack, live run ${new Date().toLocaleString('en-GB')}\n`)
  /**
   * A step of the work line: look at what it saw last, then answer; when that isn't as expected, note it and end the
   * turn with an empty text.
   */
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
    if (!m) throw new Error(`${what}: the result has no ${re}; what it saw was ${text.slice(0, 600)}`)
    return m
  }
  const call = (name: string, input: unknown): MockReply => ({ toolCalls: [{ name, input }] })
  const waitTask = (note: string): MockReply => ({ text: note })

  let y0 = 0
  let ground = 0
  llm.enqueue(
    step(call('read_manual', { name: 'wear' })),
    step((seen) => (expect(seen, /# Flying \(copter pack\)/, 'read the wear manual'), call('open_screen', { item: { id: COPTER } }))),
    step((seen) => {
      const slot = expect(seen, new RegExp(`- slot (\\d+): 16× .*\\[${DIESEL}\\]`), 'which slot has the 16 diesel cells it carries')[1]
      expect(seen, /takes only some things; of what you carry: .*\[gregtech:gt\.metaitem\.01\/30708\]/, 'the fuel slot says it takes diesel cells')
      expect(seen, /- equip \[button\]: "Shoulder Copter Pack"/, 'the screen has an equip button')
      return call('click_slot', { slot: Number(slot), shift: true })
    }),
    step((seen) => {
      const slot = expect(seen.split('Your own inventory')[0]!, /- slot (\d+): 16× .*\[IC2:itemCellEmpty\]/, 'which slot the empty cells land in')[1]
      return call('click_slot', { slot: Number(slot), shift: true })
    }),
    step(call('use_control', { key: 'equip' })),
    step((seen) => (expect(seen, /on your back: .*\[adventurebackpack:copterPack\]; tank: 16000 of 16000 mB/, 'wears a fully fuelled copter pack'), call('press_key', { key: ACTION, sneak: true }))),
    step((seen) => (expect(seen, /wearableData\.status 0 → 1/, 'switched on'), call('press_key', { key: ACTION }))),
    step((seen) => (expect(seen, /wearableData\.status 1 → 2/, 'switched to hover'), call('get_status', {}))),
    step((seen) => {
      y0 = Number(expect(seen, /at block \(-?\d+,(\d+),-?\d+\)/, 'the height now')[1])
      return call('hold_keys', { seconds: 15, jump: true, above: 10 })
    }),
    step(waitTask('Rising.')),
    step((seen) => {
      expect(seen, /held jump for [\d.]+ s \(\d+ ticks\), let go because your height above the ground reached the one given/, 'rose to 10 blocks above the ground')
      return call('hold_keys', { seconds: 3 })
    }),
    step(waitTask('Hovering for three seconds.')),
    step((seen) => {
      expect(seen, /in the air, ([\d.]+) blocks above the ground, not moving/, 'stays still while hovering')
      return call('hold_keys', { seconds: 15, toward: target, range: 8 })
    }),
    step(waitTask('Flying ahead.')),
    step((seen) => {
      expect(seen, /let go because you came within range of the point/, 'flew close to the target')
      return call('hold_keys', { seconds: 20, sneak: true, above: 0 })
    }),
    step(waitTask('Coming down.')),
    step((seen) => {
      ground = Number(expect(seen, /now at \(-?[\d.]+, ([\d.]+), -?[\d.]+\): on the ground/, 'landed')[1])
      return call('press_key', { key: ACTION, sneak: true })
    }),
    step((seen) => (expect(seen, /wearableData\.status 2 → 0/, 'switched off'), { text: 'The copter pack is full of diesel and on my back; I rose to 10 blocks above the ground, hovered for 3 seconds, flew ahead a stretch, landed and switched it off.' })),
  )
  const scripted = llm.remaining

  // ── Recording: the state every 0.25 seconds ──
  const samples: string[] = []
  let sampling = true
  const sampler = (async () => {
    while (sampling) {
      try {
        samples.push(`${stamp()}.${String(Date.now() % 1000).padStart(3, '0')} ${statusLine(await game.botStatus(BOT))}`)
      } catch (e) {
        samples.push(`${stamp()} (status failed: ${String(e)})`)
      }
      await sleep(250)
    }
  })()

  let code = 0
  try {
    const work = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'mock (work line script)', baseUrl: llm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-wear', model: 'scripted-work' })
    await brain.call('POST', '/models/use', { providerId: work.provider.id, modelId: work.provider.models[0].id, line: 'work' })
    const talk = await brain.call('POST', '/providers', { kind: 'anthropic-messages', label: 'talk line (relays only)', baseUrl: talkLlm.anthropicBaseUrl, apiKey: 'sk-ant-live-fake-talk', model: 'talk-relay' })
    await brain.call('POST', '/models/use', { providerId: talk.provider.id, modelId: talk.provider.models[0].id, line: 'talk' })
    await until('the brain connected to the test server', async () => (await brain.call('GET', '/overview')).bridge.state === 'connected', 10_000)
    await brain.call('POST', '/bot/spawn', {})
    say('Telling it on the panel: fill the copter pack with diesel, put it on and fly')
    await brain.call('POST', '/command', { text: 'Fill the copter pack with diesel, put it on, switch it on, rise to about ten blocks above the ground, hover for a few seconds, fly ahead a stretch, then land and switch it off.' })
    await until('script used up, brain idle', async () => {
      if (problems.length > 0) return true
      if (llm.remaining !== 0) return false
      const o = await brain.call('GET', '/overview')
      return o.agent.busy === false && o.agent.pending === 0 && o.talk.busy === false && o.talk.pending === 0
    }, 240_000, 500)
    await sleep(1500)
    if (problems.length > 0) throw new Error(problems.join(' ‖ '))
    say(`✔ All done: the work line called the model ${calls} times (${scripted} scripted steps), took off at y ${y0}, landed at y ${ground}`)
  } catch (e) {
    code = 1
    say(`✖ ${e instanceof Error ? e.message : String(e)}`)
    const log = await brain.call('GET', '/log').catch(() => ({ entries: [] }))
    for (const entry of (log.entries as { kind: string; who?: string; text: string }[]).slice(-16)) say(`  | ${entry.kind} ${entry.who ?? ''} ${entry.text.slice(0, 240)}`)
  } finally {
    sampling = false
    await sampler
    if (LOG) fs.writeFileSync(LOG, `${samples.join('\n')}\n`)
    say(`${samples.length} lines of state${LOG ? `, written to ${LOG}` : ''}; the last one: ${samples.at(-1) ?? ''}`)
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
