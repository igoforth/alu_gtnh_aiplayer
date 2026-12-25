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

import { BOT, LiveScript, call, check, expect, runLive, sceneAt, setScene } from './live-script.ts'
import type { Pos } from './live-script.ts'
import { say, sleep } from './live-brain.ts'

const STAIRS = 'minecraft:spruce_stairs'
const CASING = 'gregtech:gt.blockcasings2'

async function main(): Promise<number> {
  const [cx, cy, cz] = sceneAt()
  /** Four stairs: rising south (+z) step by step, the top one level with the second floor. */
  const steps = [0, 1, 2, 3].map((i) => ({ x: cx + 3, y: cy + i, z: cz - 3 + i }))
  const casing = { x: cx - 3, y: cy, z: cz + 3 }
  const stairFloor = { x: cx - 1, y: cy - 1, z: cz - 3 }
  const ladderFloor = { x: cx - 3, y: cy - 1, z: cz - 3 }
  const pool = { x: cx - 5, y: cy - 1, z: cz - 5 }
  const pool2 = { x: cx - 5, y: cy - 1, z: cz - 1 }
  const pitFloor = { x: cx - 3, y: cy - 2, z: cz - 5 }
  const logRow = { x1: cx - 4, y1: cy, z1: cz + 5, x2: cx, y2: cy, z2: cz + 5 }

  const run = await LiveScript.open({ name: 'place', title: 'Placing and digging blocks', panelPort: 28775, llmPort: 25622 })
  const { game } = run
  const at = (p: Pos) => `\\(${p.x},${p.y},${p.z}\\)`

  run.script(
    // ── 1. Stairs: each rising south ──
    call('place_blocks', { blocks: steps.map((p) => ({ ...p, item: STAIRS, blockMeta: 2 })) }),
    { text: 'Placing the stairs.' },
    (seen) => {
      expect(seen, /Task \w+ \(place\) finished\./, 'the stair-placing task finished')
      expect(seen, /"placed":4/, 'all four steps placed')
      expect(seen, /placed from: 4× minecraft:spruce_stairs/, 'spruce stairs were placed')
      if (/skipped|cameOutDifferent/.test(seen)) throw new Error(`Some were skipped or came out facing the wrong way: ${seen.slice(0, 900)}`)
      return call('use_item', { id: STAIRS, on: stairFloor, side: 'up' })
    },
    // ── 2. Clicking a side with a block in hand ──
    { text: 'Clicking the floor to place one stair.' },
    (seen) => {
      expect(seen, new RegExp(`the cell on that face, ${at({ ...stairFloor, y: stairFloor.y + 1 })}, where a block from the hand goes, was [^;]*\\[minecraft:air/0\\], now [^;]*\\[minecraft:spruce_stairs/\\d+\\]`), 'says the stair went into the cell above')
      return call('use_item', { id: 'minecraft:ladder', on: ladderFloor, side: 'up' })
    },
    { text: 'Clicking open ground to place a ladder.' },
    (seen) => {
      expect(seen, new RegExp(`the cell on that face, ${at({ ...ladderFloor, y: ladderFloor.y + 1 })}, where a block from the hand goes, is still [^;]*\\[minecraft:air/0\\]; the block in your hand did not go in: the block's own rule says it cannot stand`), 'says the ladder did not go in, and why')
      return call('run_program', { code: `return (await tool('probe_block', { x: ${casing.x}, y: ${casing.y}, z: ${casing.z} })).text` })
    },
    // ── 3. Which tool the Steel Pipe Casing needs ──
    (seen) => {
      expect(seen, /It needs a tool of class "wrench" at level 2 or higher \(what the block itself names\)\./, 'probe says it needs a wrench of level 2')
      expect(seen, /minecraft:iron_pickaxe:0 \(a tool of class pickaxe \d+\) cannot harvest it: not a "wrench"/, 'the iron pickaxe is not a wrench')
      expect(seen, /gregtech:gt\.metatool\.01:16 cannot harvest it: as a "wrench" it is level 0, 2 needed/, 'the wrench is not of a high enough level')
      return call('dig_blocks', { blocks: [casing] })
    },
    { text: 'Trying to dig it.' },
    (seen) => {
      expect(seen, /Task \w+ \(dig\) failed: no_tool — no carried tool can harvest gregtech:gt\.blockcasings2\/13: it needs tool class "wrench" of level 2 or higher; your tools: [^\n]*gregtech:gt\.metatool\.01:16 level 0, too low/, 'the no_tool message says what it needs and why what it carries will not do')
      return call('use_item', { id: 'minecraft:bucket', on: pool })
    },
    // ── 4. Water ──
    { text: 'Filling the empty bucket with water.' },
    (seen) => {
      expect(seen, /you looked at the up face of the [^;]* \(a source block\) and right-clicked/, 'right-clicked while looking at the water surface')
      expect(seen, /gained: 1× minecraft:water_bucket/, 'the bucket is full')
      return call('use_item', { id: 'minecraft:water_bucket', on: pitFloor, side: 'up' })
    },
    { text: 'Pouring the water into the pit.' },
    (seen) => {
      expect(seen, new RegExp(`the cell on that face, ${at({ ...pitFloor, y: pitFloor.y + 1 })}, where a block from the hand goes, was [^;]*\\[minecraft:air/0\\], now [^;]*\\[minecraft:(flowing_)?water/0\\]`), 'the water went into the pit')
      expect(seen, /gained: 1× minecraft:bucket/, 'the water bucket is an empty bucket again')
      return call('use_item', { id: 'IC2:itemCellEmpty', meta: 0, on: pool2 })
    },
    { text: 'Filling the empty cell with water.' },
    (seen) => {
      expect(seen, /gained: 1× IC2:itemCellEmpty\/1/, 'it became a water cell')
      return call('fill_area', { ...logRow, item: 'minecraft:log', blockMeta: 4 })
    },
    // ── 5. A row of logs lying sideways ──
    { text: 'Laying a row of logs on their sides.' },
    (seen) => {
      expect(seen, /Task \w+ \(fill\) finished\./, 'the log-laying task finished')
      expect(seen, /"placed":5/, 'all five cells placed')
      if (/skipped|cameOutDifferent/.test(seen.split('[Recent events')[0]!)) throw new Error(`Some were skipped or came out facing the wrong way: ${seen.slice(0, 900)}`)
      return { text: 'The four stairs all face south; the steel pipe casing needs a wrench of level 2 or higher and the wrench I carry is level 0; the bucket and the cell are both filled with water.' }
    },
  )
  return run.play(async () => {
    await run.spawn()
    await setScene(async (scene) => {
      const stone = () => 'minecraft:stone'
      await scene.fill({ x: cx - 6, y: cy - 1, z: cz - 6 }, { x: cx + 6, y: cy + 5, z: cz + 6 }, (p) => (p.y === cy - 1 ? 'minecraft:stone' : 'minecraft:air'))
      for (const x of [cx + 2, cx + 4]) await scene.fill({ x, y: cy, z: cz - 4 }, { x, y: cy + 4, z: cz + 3 }, stone)
      await scene.fill({ x: cx + 3, y: cy + 3, z: cz + 1 }, { x: cx + 3, y: cy + 3, z: cz + 3 }, stone)
      for (const water of [pool, pool2]) await scene.set(water, 'minecraft:water')
      await scene.set(pitFloor, 'minecraft:stone')
      await scene.set({ ...pitFloor, y: pitFloor.y + 1 }, 'minecraft:air')
      await scene.set({ x: logRow.x1 - 1, y: logRow.y1, z: logRow.z1 }, 'minecraft:stone')
      await scene.place(casing, CASING, 13)
      await scene.equip({ x: cx, y: cy, z: cz }, [`${STAIRS} 8 0`, 'minecraft:ladder 2 0', 'minecraft:iron_pickaxe 1 0', 'gregtech:gt.metatool.01 1 16', 'minecraft:bucket 1 0', 'IC2:itemCellEmpty 1 0', 'minecraft:log 5 0'])
    })
    await sleep(1000)
    await run.tell('In the stairwell to the east, place four spruce stairs rising south up to the first floor; then try placing a stair and a ladder; then see whether that steel pipe casing can be taken down; then fill the bucket and the empty cell with water; last, lay a row of logs on their sides, running east to west, on the north side.', 300_000)

    const blockAt = async (p: Pos) => {
      const b = await game.worldBlock(p)
      return `${b.id}/${b.meta}`
    }
    // ── A look at the world ──
    const metas = []
    for (const p of steps) metas.push(await blockAt(p))
    say(`The four stairs: ${metas.join(', ')}`)
    check(metas.every((m) => m === `${STAIRS}/2`), 'The stairs do not all rise south (/2)')
    // The stairwell has nothing but the four stairs: no scaffolding blocks
    for (let z = cz - 4; z <= cz; z++) {
      for (let y = cy; y <= cy + 3; y++) {
        const b = await game.worldBlock({ x: cx + 3, y, z })
        const stair = steps.some((p) => p.y === y && p.z === z)
        check(stair || b.air === true, `An extra block in the stairwell: (${cx + 3},${y},${z}) ${b.id}`)
      }
    }
    const status = await game.botStatus(BOT)
    say(`${BOT} is now at ${JSON.stringify(status.block)}`)
    const pit = await game.worldBlock({ ...pitFloor, y: pitFloor.y + 1 })
    say(`In the pit: ${pit.id}/${pit.meta}`)
    check(pit.id === 'minecraft:water' || pit.id === 'minecraft:flowing_water', 'There is no water in the pit')
    const logs = []
    for (let x = logRow.x1; x <= logRow.x2; x++) logs.push(await blockAt({ x, y: logRow.y1, z: logRow.z1 }))
    say(`The row of logs: ${logs.join(', ')}`)
    check(logs.every((l) => l === 'minecraft:log/4'), 'The logs do not all lie east to west (/4)')
    check((await game.worldBlock(casing)).id === CASING, 'The steel pipe casing is gone')
    say(`✔ All done: ${run.summary()}`)
  })
}

runLive(main)
