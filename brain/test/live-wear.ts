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
import { BOT, LiveScript, arg, call, expect, runLive } from './live-script.ts'
import type { BridgeApi } from '../src/bridge/api.ts'
import type { BotStatus } from '../src/bridge/protocol.ts'
import { rcon, say, sleep, stamp } from './live-brain.ts'

const COPTER = 'adventurebackpack:copterPack'
const DIESEL = 'gregtech:gt.metaitem.01/30708'
const ACTION = 'keys.adventureBackpack.toggleActions'
const OPEN = 'keys.adventureBackpack.openInventory'
const LOG = arg('--log')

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
  let target = { x: 0, z: 0 }
  const prepare = async (game: BridgeApi): Promise<void> => {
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
    target = { x: b.x + way.dx * 30, z: b.z + way.dz * 30 }
    say(`${BOT} is at (${b.x},${b.y},${b.z}); flying ${way.name}, target (${target.x}, ${target.z}), highest ground on the way ${way.highest}`)
  }
  const run = await LiveScript.open({ name: 'wear', title: 'Copter pack', panelPort: 28771, llmPort: 25610 }, prepare)
  const { game } = run

  let y0 = 0
  let ground = 0
  run.script(
    call('read_manual', { name: 'wear' }),
    (seen) => (expect(seen, /# Flying \(copter pack\)/, 'read the wear manual'), call('open_screen', { item: { id: COPTER } })),
    (seen) => {
      const slot = expect(seen, new RegExp(`- slot (\\d+): 16× .*\\[${DIESEL}\\]`), 'which slot has the 16 diesel cells it carries')[1]
      expect(seen, /takes only some things; of what you carry: .*\[gregtech:gt\.metaitem\.01\/30708\]/, 'the fuel slot says it takes diesel cells')
      expect(seen, /- equip \[button\]: "Shoulder Copter Pack"/, 'the screen has an equip button')
      return call('click_slot', { slot: Number(slot), shift: true })
    },
    (seen) => {
      const slot = expect(seen.split('Your own inventory')[0]!, /- slot (\d+): 16× .*\[IC2:itemCellEmpty\]/, 'which slot the empty cells land in')[1]
      return call('click_slot', { slot: Number(slot), shift: true })
    },
    call('use_control', { key: 'equip' }),
    (seen) => (expect(seen, /on your back: .*\[adventurebackpack:copterPack\]; tank: 16000 of 16000 mB/, 'wears a fully fuelled copter pack'), call('press_key', { key: ACTION, sneak: true })),
    (seen) => (expect(seen, /wearableData\.status 0 → 1/, 'switched on'), call('press_key', { key: ACTION })),
    (seen) => (expect(seen, /wearableData\.status 1 → 2/, 'switched to hover'), call('get_status', {})),
    (seen) => {
      y0 = Number(expect(seen, /at block \(-?\d+,(\d+),-?\d+\)/, 'the height now')[1])
      return call('hold_keys', { seconds: 15, jump: true, above: 10 })
    },
    { text: 'Rising.' },
    (seen) => {
      expect(seen, /held jump for [\d.]+ s \(\d+ ticks\), let go because your height above the ground reached the one given/, 'rose to 10 blocks above the ground')
      return call('hold_keys', { seconds: 3 })
    },
    { text: 'Hovering for three seconds.' },
    (seen) => {
      expect(seen, /in the air, ([\d.]+) blocks above the ground, not moving/, 'stays still while hovering')
      return call('hold_keys', { seconds: 15, toward: target, range: 8 })
    },
    { text: 'Flying ahead.' },
    (seen) => {
      expect(seen, /let go because you came within range of the point/, 'flew close to the target')
      return call('hold_keys', { seconds: 20, sneak: true, above: 0 })
    },
    { text: 'Coming down.' },
    (seen) => {
      ground = Number(expect(seen, /now at \(-?[\d.]+, ([\d.]+), -?[\d.]+\): on the ground/, 'landed')[1])
      return call('press_key', { key: ACTION, sneak: true })
    },
    (seen) => (expect(seen, /wearableData\.status 2 → 0/, 'switched off'), { text: 'The copter pack is full of diesel and on my back; I rose to 10 blocks above the ground, hovered for 3 seconds, flew ahead a stretch, landed and switched it off.' }),
  )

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

  return run.play(
    async () => {
      await run.brain.call('POST', '/bot/spawn', {})
      await run.tell('Fill the copter pack with diesel, put it on, switch it on, rise to about ten blocks above the ground, hover for a few seconds, fly ahead a stretch, then land and switch it off.', 240_000, 1500)
      say(`✔ All done: ${run.summary()}, took off at y ${y0}, landed at y ${ground}`)
    },
    async () => {
      sampling = false
      await sampler
      if (LOG) fs.writeFileSync(LOG, `${samples.join('\n')}\n`)
      say(`${samples.length} lines of state${LOG ? `, written to ${LOG}` : ''}; the last one: ${samples.at(-1) ?? ''}`)
    },
  )
}

runLive(main)
