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
//   3. Feedback entry f20: leaving after loading (no collect) in a routine, looking at the machine every second with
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

import { BOT, LiveScript, call, check, expect, runLive, sceneAt, setScene } from './live-script.ts'
import { say, sleep } from './live-brain.ts'

const GT = 'gregtech:gt.metaitem.01'
const ROD = { id: GT, meta: 23032 }
const RING = { id: GT, meta: 28032 }
const WHEEL = { id: GT, meta: 32100 }
const FENCE = { id: 'gregtech:gt.blockfencemetal', meta: 0 }
/** Recipe #109339: 1 iron rod + 2 iron rings → 1 iron minecart wheels (assembler, no circuit). */
const WHEEL_RECIPE = 109339

async function main(): Promise<number> {
  const [cx, cy, cz] = sceneAt()
  const machine = { x: cx, y: cy, z: cz - 3 }
  const chest = { x: cx - 1, y: cy, z: cz - 3 }

  const run = await LiveScript.open({ name: 'process', title: 'f5 assembling machine', panelPort: 28772, llmPort: 25612 })
  const { game } = run

  // The world is looked at after each part: in between the driving script sets the scene up again (rcon), so the work
  // line pauses between two parts
  let part = 1
  run.script(
    call('process_items', { collect: true, machine, recipe: WHEEL_RECIPE, rounds: 2 }),
    { text: 'The assembling machine is making the wheels.' },
    (seen) => {
      expect(seen, /Task \w+ \(process\) finished\./, 'working by the recipe: finished')
      expect(seen, /it finished 2 round\(s\) of a recipe, making 2× gregtech:gt\.metaitem\.01\/32100/, 'did 2 rounds and made 2 wheels')
      expect(seen, new RegExp(`nearby containers gained matching items: 2× gregtech:gt\\.metaitem\\.01/32100 [^;]*at \\(${chest.x},${chest.y},${chest.z}\\), against the west face`), 'the wheels are in the chest to the west')
      return { text: 'The wheels are done, in the chest to the west.' }
    },
  )

  return run.play(async () => {
    await run.spawn()

    /**
     * Sets up the scene: the same machine as on production (circuit 1, item auto output facing west), an empty chest
     * to the west, the bot carrying 5 iron rods and 4 iron rings.
     */
    const stage = async (): Promise<void> => {
      await game.taskCancel(BOT)
      await game.screenClose(BOT).catch(() => undefined)
      await setScene(async (scene) => {
        await scene.fill({ x: cx - 3, y: cy - 1, z: cz - 5 }, { x: cx + 3, y: cy + 2, z: cz + 2 }, (p) => (p.y === cy - 1 ? 'minecraft:stone' : 'minecraft:air'))
        await scene.place(chest, 'minecraft:chest')
        // The settings of that machine in production's save (only read): mID 213, output side 4 (west), front 3, item
        // auto output on, 21852 mB of molten polyethylene in the tank
        await scene.place(machine, 'gregtech:gt.blockmachines', 0, '{mID:213s,mFacing:4s,mMainFacing:3,mItemTransfer:1b,mStoredEnergy:32768L,mFluid:{FluidName:"molten.plastic",Amount:21852}}')
        await scene.equip({ x: cx, y: cy, z: cz }, [`${GT} 5 ${ROD.meta}`, `${GT} 4 ${RING.meta}`])
      })
      await sleep(1000)
      // Circuit 1: open the machine's GUI as a player does and set the circuit control to 1 (item ids differ between
      // worlds and can't be written into NBT)
      const screen = await game.screenOpen(BOT, { x: machine.x, y: machine.y, z: machine.z })
      const control = (screen.controls ?? []).find((c) => c.kind === 'circuit')
      check(control !== undefined, 'The machine screen has no circuit control')
      await game.screenSet(BOT, { key: control.key, value: 1 })
      await game.screenClose(BOT)
      const m = (await game.worldMachines({ x: machine.x, y: machine.y, z: machine.z }, { radius: 0 })).machines?.[0]
      say(`Machine: circuit ${m?.circuit}, auto-output ${JSON.stringify(m?.autoOutput)}`)
      check(m?.circuit === 1, 'The circuit was not set to 1')
    }
    /** What is carried, in the chest and on the machine now. */
    const look = async (): Promise<{ carried: (k: { id: string; meta: number }) => number; inChest: (k: { id: string; meta: number }) => number; circuit: number | undefined }> => {
      const inv = (await game.botStatus(BOT)).inventory ?? []
      const box = (await game.worldContainers({ x: chest.x, y: chest.y, z: chest.z }, { radius: 0 })).containers?.find((c) => c.x === chest.x && c.y === chest.y && c.z === chest.z)
      const m = (await game.worldMachines({ x: machine.x, y: machine.y, z: machine.z }, { radius: 0 })).machines?.[0]
      const sum = (list: { id: string; meta?: number; count: number }[], k: { id: string; meta: number }) => list.filter((i) => i.id === k.id && (i.meta ?? 0) === k.meta).reduce((n, i) => n + i.count, 0)
      return { carried: (k) => sum(inv, k), inChest: (k) => sum(box?.items ?? [], k), circuit: m?.circuit }
    }

    // ── 1. By the recipe ──
    await stage()
    await run.tell(`Use the assembling machine at (${machine.x},${machine.y},${machine.z}) to make 2 iron minecart wheels by recipe #${WHEEL_RECIPE}.`, 180_000)
    let w = await look()
    say(`After part 1: carrying ${w.carried(ROD)} iron rods, ${w.carried(RING)} iron rings; in the chest ${w.inChest(WHEEL)} wheels, ${w.inChest(FENCE)} iron fences; machine circuit ${w.circuit}`)
    check(w.carried(ROD) === 3 && w.carried(RING) === 0 && w.inChest(WHEEL) === 2 && w.inChest(FENCE) === 0 && w.circuit === 1, 'Part 1: the world is not as expected (should be 3 iron rods, 0 iron rings, 2 wheels, 0 iron fences, circuit back to 1)')

    // ── 2. The model sets the circuit to 1 itself: the machine makes iron bars ──
    part = 2
    await stage()
    run.script(
      call('process_items', { collect: true, machine, recipe: WHEEL_RECIPE, rounds: 2, circuit: 1 }),
      { text: 'The assembling machine is making the wheels.' },
      (seen) => {
        expect(seen, /Task \w+ \(process\) failed: invalid — the machine ran another recipe than the one these inputs were for: it made \(or was making\) 1x Iron Fence \[gregtech:gt\.blockfencemetal:0\], none of 2x Iron Minecart Wheels \[gregtech:gt\.metaitem\.01:32100\]/, 'it did not make wheels: failed, saying what it made and what was wanted')
        expect(seen, /it ran with programmed circuit 1 as this task set it \(set back to 1 now\)/, 'says which circuit it ran with')
        expect(seen, /inputs actually returned: 4× gregtech:gt\.metaitem\.01\/28032 [^,;]*, 1× gregtech:gt\.metaitem\.01\/23032/, 'the 4 iron rings and 1 iron rod that went into no recipe were taken back')
        expect(seen, new RegExp(`nearby containers gained matching items: 1× gregtech:gt\\.blockfencemetal [^;]*at \\(${chest.x},${chest.y},${chest.z}\\)`), 'the iron fence is in the chest to the west')
        return { text: 'The assembling machine made an iron fence, not wheels; the leftover materials were taken back.' }
      },
    )
    await run.tell('Make 2 more wheels in that assembling machine, this time with the circuit set to 1.', 180_000)
    w = await look()
    say(`After part 2: carrying ${w.carried(ROD)} iron rods, ${w.carried(RING)} iron rings; in the chest ${w.inChest(WHEEL)} wheels, ${w.inChest(FENCE)} iron fences; machine circuit ${w.circuit}`)
    check(w.carried(ROD) === 4 && w.carried(RING) === 4 && w.inChest(FENCE) === 1 && w.circuit === 1, 'Part 2: the world is not as expected (should be 4 iron rods, 4 iron rings, 1 iron fence, circuit 1)')

    // ── 3. Leaving after loading in a routine and fetching once it is done (feedback entry f20: routines had no way
    // to wait before, and setTimeout was a ReferenceError) ──
    part = 3
    await stage()
    const routine = `
const machine = ${JSON.stringify(machine)}, chest = ${JSON.stringify(chest)}
const r = await tool("process_items", { machine, recipe: ${WHEEL_RECIPE}, rounds: 2 })
if (!r.ok) return "Did not start: " + r.text
let looks = 0, idle = false
for (let i = 0; i < 30 && !idle; i++) {
  await new Promise((resolve) => setTimeout(resolve, 1000))
  looks++
  const m = (await tool("find_machines", { at: machine, radius: 1 })).data.machines.find((x) => x.x === machine.x && x.y === machine.y && x.z === machine.z)
  idle = m !== undefined && !m.active
}
await wait(0.5)
const took = await tool("withdraw_items", { container: chest, items: [{ id: "${GT}/${WHEEL.meta}", count: 2 }] })
return looks + " looks; " + took.text`
    run.script(
      call('start_routine', { code: routine, name: 'wheels in the assembling machine, taken out once done' }),
      { text: 'The routine is running.' },
      (seen) => {
        expect(seen, /Routine r\d+ \("wheels in the assembling machine, taken out once done"\) finished: the program finished\. \d+ tool call\(s\), 2 task\(s\), \d+ wait\(s\) of its own \([\d.]+ s in all\)/, 'the routine finished, saying how many times it waited')
        expect(seen, /It returned: \d+ looks; t\w+ withdraw \[done\] result=\{"moved":2\}/, 'the 2 wheels were taken from the chest once done')
        // On leaving the circuit was cleared to 0; when this batch is done the body changes it back to 1 and tells
        // her (only background)
        expect(seen, new RegExp(`The batch for task t\\w+ is over: the programmed circuit at \\(${machine.x},${machine.y},${machine.z}\\) has been set back to the original 1 \\(this batch used 0 \\(none\\)\\)`), 'the circuit was set back')
        return { text: 'The wheels are taken out.' }
      },
    )
    await run.tell('Make 2 wheels with a routine: drop the materials and go, wait until it is done, then take them out of the chest.', 180_000)
    w = await look()
    say(`After part 3: carrying ${w.carried(ROD)} iron rods, ${w.carried(RING)} iron rings, ${w.carried(WHEEL)} wheels; in the chest ${w.inChest(WHEEL)} wheels; machine circuit ${w.circuit}`)
    check(w.carried(WHEEL) === 2 && w.inChest(WHEEL) === 0 && w.carried(ROD) === 3 && w.circuit === 1, 'Part 3: the world is not as expected (should be 2 wheels and 3 iron rods carried, no wheels in the chest, circuit back to 1)')
    say(`✔ All done: ${run.summary()}`)
  }, async () => say(`The run ended in part ${part}`))
}

runLive(main)
