// Checks three things about the body from the feedback book against the test server, through the brain's tools
// (process_items, withdraw_items, fill_area, open_screen, click_slot),
// just as the model uses them:
//   1. A compressor with item auto output on, output side facing down, an input bus below: 54 steel ingots go in, the
//      task is "done", and the result says that it ran 6 rounds and made 6 steel blocks,
//      that none was taken back, that the 6 are in the bus below, and that auto output faces down; they are fetched
//      from the bus by that result.
//   2. First 10 Steel Pipe Casings (13 of gregtech:gt.blockcasings2) are carried, then 8 Solid Steel Machine Casings
//      (0), and fill_area fills 18 cells with "gregtech:gt.blockcasings2/0":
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

import { BOT, LiveScript, call, check, expect, runLive, sceneAt, setScene } from './live-script.ts'
import { say, sleep } from './live-brain.ts'

const INGOT = { id: 'gregtech:gt.metaitem.01', meta: 11305 }
const BLOCK = { id: 'gregtech:gt.blockmetal6', meta: 13 }
const CASING = 'gregtech:gt.blockcasings2'
const PATTERN = 'TConstruct:woodPattern'

async function main(): Promise<number> {
  const [cx, cy, cz] = sceneAt()
  const compressor = { x: cx + 2, y: cy + 1, z: cz }
  const bus = { x: cx + 2, y: cy, z: cz }
  const partBuilder = { x: cx - 2, y: cy, z: cz }
  const row = { x1: cx - 4, y1: cy, z1: cz + 3, x2: cx + 4, y2: cy + 1, z2: cz + 3 }

  const run = await LiveScript.open({ name: 'tasks', title: 'Three things of the body', panelPort: 28772, llmPort: 25612 })
  const { game } = run
  /** Its own inventory in the GUI: which slot something is in. */
  const mySlot = (seen: string, id: string, what: string): number => Number(expect(seen.split('Your own inventory')[1] ?? '', new RegExp(`- slot (\\d+): \\d+× [^\\n]*\\[${id.replace(/[.:/]/g, (c) => `\\${c}`)}`), what)[1])
  const its = (seen: string): string => seen.split('Your own inventory')[0]!

  run.script(
    // ── 1. The compressor ──
    call('process_items', { collect: true, machine: compressor, inputs: [{ id: `${INGOT.id}/${INGOT.meta}`, count: 54 }] }),
    { text: 'The compressor is running.' },
    (seen) => {
      expect(seen, /Task \w+ \(process\) finished\./, 'processing counts as finished (not failed)')
      expect(seen, /it finished 6 round\(s\) of a recipe, making 6× gregtech:gt\.blockmetal6\/13/, 'ran 6 rounds and made 6 steel blocks')
      expect(seen, /took out: nothing/, 'took none out')
      expect(seen, new RegExp(`is now in: 6× gregtech:gt\\.blockmetal6/13 [^;]*at \\(${bus.x},${bus.y},${bus.z}\\), against the down face of the machine`), 'the 6 steel blocks are in the input bus below')
      expect(seen, /AUTO-OUTPUT of items on: what it makes leaves by its down face/, 'auto-output faces down')
      return call('withdraw_items', { container: bus, items: [{ id: `${BLOCK.id}/${BLOCK.meta}`, count: 6 }] })
    },
    { text: 'Going to take them from the bus.' },
    (seen) => {
      expect(seen, /Task \w+ \(withdraw\) finished\. Result: \{"moved":6\}/, 'took 6 out of the bus')
      return call('fill_area', { ...row, item: `${CASING}/0` })
    },
    // ── 2. Filling a row with the casing of meta 0 ──
    { text: 'Building the row.' },
    (seen) => {
      expect(seen, /Task \w+ \(fill\) failed: no_material — out of gregtech:gt\.blockcasings2:0; 10 more needed/, 'accepts only meta 0 and stops when it runs out')
      expect(seen, /placed from: 8× gregtech:gt\.blockcasings2(?:\/0)? "[^"]+"\n/, 'the result says 8 of meta 0 were placed')
      return call('open_screen', { at: partBuilder })
    },
    // ── 3. The part builder: first as in the feedback book ──
    (seen) => {
      expect(seen, /Screen "PartCrafterContainer" is open/, 'the part builder is open')
      expect(seen, /- slots 0–1 \[SlotPattern\] \(takes only some things; of what you carry: [^)]*\[TConstruct:woodPattern\/9\]\): empty \(2\)/, 'slots 0 and 1 take only patterns, and the carried pattern is named')
      return call('click_slot', { slot: mySlot(seen, PATTERN, 'which slot has the carried pattern') })
    },
    call('click_slot', { slot: 2 }),
    (seen) => call('click_slot', { slot: mySlot(seen, 'minecraft:planks', 'which slot has the carried planks') }),
    call('click_slot', { slot: 3 }),
    (seen) => {
      const mine = its(seen)
      expect(mine, /- slots 0–1 \[SlotPattern\] \(takes only some things; of what you carry: none; it takes e\.g\. [^)]*\): empty \(2\)/, 'slots 0 and 1 still take only patterns when no pattern is carried')
      expect(mine, /- slot 2: 1× [^\n]*\[TConstruct:woodPattern\/9\]/, 'the pattern is in slot 2')
      expect(mine, /- slot 4 \[SlotOnlyTake\] \(OUTPUT: products appear here, nothing can be put in\): empty/, 'the output slots are empty')
      expect(mine, /Where the screen draws them [^\n]*: y 27: 0 \(x 40\), 2 \(x 58\), 4–5 \(x 102–120\); y 45: 1 \(x 40\), 3 \(x 58\), 6–7 \(x 102–120\)/, 'how the rows of slots are laid out')
      return call('click_slot', { slot: 2, shift: true })
    },
    call('click_slot', { slot: 3, shift: true }),
    // ── Placed again by that line: the pattern into 0, planks into 2 ──
    (seen) => call('click_slot', { slot: mySlot(seen, PATTERN, 'the pattern is carried again') }),
    call('click_slot', { slot: 0 }),
    (seen) => call('click_slot', { slot: mySlot(seen, 'minecraft:planks', 'the planks are carried again') }),
    call('click_slot', { slot: 2 }),
    (seen) => {
      expect(its(seen), /- slot 4 \[SlotOnlyTake\] \(OUTPUT: products appear here, nothing can be put in\): 1× [^\n]*\[TConstruct:binding\]/, 'the output slot shows a wooden binding')
      return call('click_slot', { slot: 4, shift: true })
    },
    (seen) => {
      mySlot(seen, 'TConstruct:binding', 'the wooden binding is carried')
      return call('click_slot', { slot: 0, shift: true })
    },
    call('click_slot', { slot: 2, shift: true }),
    call('close_screen', {}),
    { text: 'Made 6 steel blocks (the compressor pushed them into the bus below and I took them out); only 8 solid steel machine casings went into the row, 10 are missing; the part builder made a wooden binding.' },
  )
  return run.play(async () => {
    await run.spawn()
    await setScene(async (scene) => {
      // Clear to air before placing: a setblock with the very same block "can't be placed", and the old block would
      // stay with what it stores (a machine's power, a bus's contents)
      await scene.fill({ x: cx - 5, y: cy - 1, z: cz - 2 }, { x: cx + 5, y: cy + 2, z: cz + 4 }, (p) => (p.y === cy - 1 ? 'minecraft:stone' : 'minecraft:air'))
      await scene.place(bus, 'gregtech:gt.blockmachines', 0, '{mID:71s,mFacing:1s}')
      await scene.place(compressor, 'gregtech:gt.blockmachines', 0, '{mID:241s,mFacing:0s,mMainFacing:2,mItemTransfer:1b,mStoredEnergy:2048L}')
      await scene.place(partBuilder, 'TConstruct:ToolStationBlock', 1)
      await scene.equip({ x: cx, y: cy, z: cz }, [`${INGOT.id} 54 ${INGOT.meta}`, `${CASING} 10 13`, `${CASING} 8 0`, `${PATTERN} 1 9`, 'minecraft:planks 8 0'])
    })
    await sleep(1000)
    await run.tell('Press the 54 steel ingots into steel blocks in the compressor next to you; then build the row of machine casings; then make a wooden binding in the part builder.', 300_000)

    // ── A look at the world ──
    const filled = await game.worldBlocks({ x1: row.x1, y1: row.y1, z1: row.z1, x2: row.x2, y2: row.y2, z2: row.z2 })
    const kinds = (filled.palette ?? []).map((p) => `${p.id}/${p.meta}`)
    say(`Blocks in the row: ${JSON.stringify(kinds)}, runs ${JSON.stringify(filled.runs)}`)
    check(!kinds.some((k) => k === `${CASING}/13`), 'Steel pipe casings (meta 13) went into the row')
    const inv = (await game.botStatus(BOT)).inventory ?? []
    const count = (id: string, meta?: number) => inv.filter((i) => i.id === id && (meta === undefined || i.meta === meta)).reduce((n, i) => n + i.count, 0)
    say(`${BOT} carries: ${count(BLOCK.id, BLOCK.meta)} steel blocks, ${count(CASING, 13)} steel pipe casings, ${count(CASING, 0)} solid steel machine casings, ${count('TConstruct:binding')} wooden bindings, ${count(PATTERN, 9)} patterns`)
    check(count(BLOCK.id, BLOCK.meta) === 6 && count(CASING, 13) === 10 && count('TConstruct:binding') === 1, 'What it carries is not as expected')
    say(`✔ All done: ${run.summary()}`)
  })
}

runLive(main)
